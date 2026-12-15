import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { repoPath } from '../../src/git/workspace.js';
import { autoOverride, createJudgeStep } from '../../src/steps/judge.js';
import type { JudgeArtifact } from '../../src/steps/judge.js';
import type { CriterionMethod, StepResult } from '../../src/types.js';
import {
  commitToOrigin,
  dataBlocks,
  DEFAULT_CRITERIA,
  factoryConfig,
  fakeProject,
  gitOut,
  hasPlaceholder,
  judged,
  makeFixture,
  newRun,
  normPath,
  originHead,
  scriptedAgents,
  withoutDataBlocks,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';
import type { ProjectConfig } from '../../src/config.js';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('judge');
});

after(async () => {
  await fx.cleanup();
});

const DESCRIPTION = 'The greeting should address the whole world. JUDGE-DESCRIPTION-MARKER-2b9c';

interface JudgeRun {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  result: StepResult;
  /** The task file as written to disk. */
  file: string;
}

/** A freshly filed task (`status: new`, no criteria, no `auto`) run through the `judge` step with one scripted answer. */
async function runJudge(answer: AgentScript, project: ProjectConfig = fakeProject()): Promise<JudgeRun> {
  const filed = await fx.tasks.create({
    title: 'Greet the whole world',
    type: 'tweak',
    project: project.name,
    source: 'slack:C0123ABCD/1734251000.001200/1734251033.004500',
    description: DESCRIPTION,
  });
  const ctx = await newRun(fx, { taskId: filed.id, project });
  const agents = scriptedAgents().queue('judge', answer);
  ctx.agents = agents;
  ctx.factory = factoryConfig(fx);
  const result = await createJudgeStep({ remote: fx.origin }).run(ctx);
  const file = (await readFile(join(fx.home, 'tasks', `${filed.id}.md`), 'utf8')).replace(/\r\n/g, '\n');
  return { ctx, agents, result, file };
}

const ONLY_HUMAN: { method: CriterionMethod; text: string }[] = [{ method: 'human', text: 'The greeting reads naturally.' }];
const ONLY_INSPECT: { method: CriterionMethod; text: string }[] = [{ method: 'inspect', text: 'The README names the new greeting.' }];
const NO_TEST_COMMAND = { build: 'node check.js FAIL_BUILD', lint: 'node check.js FAIL_LINT' };

describe('judge — auto: yes (spec §4.2, §5, §7.1)', () => {
  it('continues', async () => {
    const { result } = await runJudge(judged(true));
    assert.deepEqual(result, { kind: 'continue' });
  });

  it('writes the criteria to the task file as numbered "<n>. [<method>] <text>" lines under ## Acceptance', async () => {
    const { file } = await runJudge(judged(true));
    assert.ok(
      file.includes('## Acceptance\n1. [test] greet() returns the new greeting.\n2. [human] The greeting reads naturally.\n'),
      file,
    );
  });

  it('keeps the four sections in order: Description, Acceptance, Evidence, Log', async () => {
    const { file } = await runJudge(judged(true));
    const headings = file.split('\n').filter((line) => line.startsWith('## '));
    assert.deepEqual(headings, ['## Description', '## Acceptance', '## Evidence', '## Log']);
  });

  it('records auto: yes and status triaged in the frontmatter', async () => {
    const { ctx, file } = await runJudge(judged(true));
    assert.match(file, /^auto: yes$/m);
    assert.match(file, /^status: triaged$/m);
    const stored = await fx.tasks.read(ctx.task.id);
    assert.equal(stored.auto, true);
    assert.equal(stored.status, 'triaged');
  });

  it('appends the log line "judge: auto yes" with a timestamp', async () => {
    const { file } = await runJudge(judged(true));
    assert.match(file, /^- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z judge: auto yes$/m);
  });

  it('the stored criteria are numbered from 1 and keep their methods', async () => {
    const { ctx } = await runJudge(
      judged(true, [
        { method: 'inspect', text: 'The README names the new greeting.' },
        { method: 'test', text: 'greet() returns the new greeting.' },
        { method: 'human', text: 'The greeting reads naturally.' },
      ]),
    );
    const stored = await fx.tasks.read(ctx.task.id);
    assert.deepEqual(stored.acceptance, [
      { n: 1, method: 'inspect', text: 'The README names the new greeting.' },
      { n: 2, method: 'test', text: 'greet() returns the new greeting.' },
      { n: 3, method: 'human', text: 'The greeting reads naturally.' },
    ]);
  });

  it('refreshes ctx.task with the criteria and the decision', async () => {
    const { ctx } = await runJudge(judged(true));
    assert.equal(ctx.task.auto, true);
    assert.equal(ctx.task.acceptance.length, 2);
  });

  it('writes the judge artifact with the decision and the criteria', async () => {
    const { ctx } = await runJudge(judged(true));
    const artifact = await ctx.run.read<JudgeArtifact>('judge');
    assert.equal(artifact.auto, true);
    assert.deepEqual(artifact.criteria, DEFAULT_CRITERIA);
  });

  it('an inspect criterion alone is enough, also without a test command', async () => {
    const { result, ctx } = await runJudge(judged(true, ONLY_INSPECT), fakeProject({ commands: NO_TEST_COMMAND }));
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal((await fx.tasks.read(ctx.task.id)).auto, true);
  });
});

describe('judge — auto: no (spec §4.2, §4.3, §5)', () => {
  const REASON = 'The request does not say which greeting is meant.';

  it('stops with the reason', async () => {
    const { result } = await runJudge(judged(false, ONLY_INSPECT, REASON));
    assert.deepEqual(result, { kind: 'stop', reason: REASON });
  });

  it('records auto: no and status triaged', async () => {
    const { file } = await runJudge(judged(false, ONLY_INSPECT, REASON));
    assert.match(file, /^auto: no$/m);
    assert.match(file, /^status: triaged$/m);
  });

  it('the reason is a log line', async () => {
    const { ctx } = await runJudge(judged(false, ONLY_INSPECT, REASON));
    const stored = await fx.tasks.read(ctx.task.id);
    assert.ok(
      stored.log.some((line) => line.includes('judge: auto no') && line.includes(REASON)),
      stored.log.join('\n'),
    );
  });

  it('still writes the criteria the judge could write', async () => {
    const { file } = await runJudge(judged(false, ONLY_INSPECT, REASON));
    assert.ok(file.includes('## Acceptance\n1. [inspect] The README names the new greeting.\n'), file);
  });

  it('an empty criteria list leaves the Acceptance section empty', async () => {
    const { ctx } = await runJudge(judged(false, [], REASON));
    assert.deepEqual((await fx.tasks.read(ctx.task.id)).acceptance, []);
  });
});

describe('judge — the harness overrules an auto: yes it can check itself (spec §7.1)', () => {
  it('autoOverride: no test or inspect criterion', () => {
    assert.equal(typeof autoOverride([{ method: 'human' }], true), 'string');
    assert.equal(typeof autoOverride([], true), 'string');
  });

  it('autoOverride: a test criterion without a test command', () => {
    assert.equal(typeof autoOverride([{ method: 'test' }, { method: 'inspect' }], false), 'string');
  });

  it('autoOverride: lets a checkable set of criteria stand', () => {
    assert.equal(autoOverride([{ method: 'test' }, { method: 'human' }], true), undefined);
    assert.equal(autoOverride([{ method: 'inspect' }], true), undefined);
    assert.equal(autoOverride([{ method: 'inspect' }, { method: 'human' }], false), undefined);
  });

  it('auto with only human criteria becomes auto: no, stopped with the harness reason', async () => {
    const { result, ctx, file } = await runJudge(judged(true, ONLY_HUMAN, 'Looks routine.'));
    assert.equal(result.kind, 'stop');
    assert.ok(result.kind === 'stop' && result.reason === 'no acceptance criterion can be checked by a test or by reading the diff');
    assert.match(file, /^auto: no$/m);
    const stored = await fx.tasks.read(ctx.task.id);
    assert.equal(stored.auto, false);
    assert.ok(stored.log.some((line) => line.includes('judge: auto no') && line.includes('no acceptance criterion')), stored.log.join('\n'));
  });

  it('auto with no criteria at all becomes auto: no', async () => {
    const { result, ctx } = await runJudge(judged(true, [], 'Looks routine.'));
    assert.equal(result.kind, 'stop');
    assert.equal((await fx.tasks.read(ctx.task.id)).auto, false);
  });

  it('auto with a test criterion and no test command becomes auto: no', async () => {
    const { result, ctx, file } = await runJudge(judged(true, DEFAULT_CRITERIA, 'Looks routine.'), fakeProject({ commands: NO_TEST_COMMAND }));
    assert.equal(result.kind, 'stop');
    assert.ok(
      result.kind === 'stop' && result.reason === 'a criterion needs an automated test and the project has no test command',
    );
    assert.match(file, /^auto: no$/m);
    assert.equal((await fx.tasks.read(ctx.task.id)).auto, false);
  });

  it('the artifact keeps the agent\'s own answer next to the recorded decision', async () => {
    const { ctx } = await runJudge(judged(true, ONLY_HUMAN, 'Looks routine.'));
    const artifact = await ctx.run.read<JudgeArtifact>('judge');
    assert.equal(artifact.auto, false);
    assert.deepEqual(artifact.agent, { auto: true, reason: 'Looks routine.' });
  });

  it('an agent auto: no is never turned into auto: yes', async () => {
    const { result, ctx } = await runJudge(judged(false, DEFAULT_CRITERIA, 'Too large.'));
    assert.deepEqual(result, { kind: 'stop', reason: 'Too large.' });
    assert.equal((await fx.tasks.read(ctx.task.id)).auto, false);
  });
});

describe('judge — the agent request (spec §9)', () => {
  it('asks the judge agent with read access in the project clone, with the configured model and transcript path', async () => {
    const { agents, ctx } = await runJudge(judged(true));
    assert.equal(agents.calls.length, 1);
    const req = agents.calls[0];
    assert.ok(req);
    assert.equal(req.step, 'judge');
    assert.equal(req.access, 'read');
    assert.equal(normPath(req.cwd ?? ''), normPath(repoPath(fx.home, 'fake')));
    assert.equal(req.model, 'model-judge');
    assert.equal(normPath(req.transcriptPath), normPath(join(ctx.run.path, 'agent-judge.jsonl')));
  });

  it('the prompt is fully rendered and names the project, its commands and limits', async () => {
    const { agents } = await runJudge(judged(true));
    const req = agents.calls[0];
    assert.ok(req);
    assert.equal(hasPlaceholder(req.system), false);
    assert.equal(hasPlaceholder(req.prompt), false);
    for (const part of ['fake', 'A tiny node project used by the factory tests.', 'node run-tests.js', '**/*.test.js', '.github/**']) {
      assert.ok(req.prompt.includes(part), part);
    }
  });

  it('the task description sits inside a delimited data block and nowhere else (spec §2.6)', async () => {
    const { agents } = await runJudge(judged(true));
    const req = agents.calls[0];
    assert.ok(req);
    const blocks = dataBlocks(req.prompt, 'task');
    assert.equal(blocks.length, 1);
    assert.ok((blocks[0] ?? '').includes(DESCRIPTION));
    assert.ok(!withoutDataBlocks(req.prompt).includes('JUDGE-DESCRIPTION-MARKER-2b9c'));
    assert.ok(!req.system.includes('JUDGE-DESCRIPTION-MARKER-2b9c'));
  });

  it('the clone the judge reads is at the head of the base branch', async () => {
    await runJudge(judged(true));
    await commitToOrigin(fx, { write: { 'NOTES.md': `note ${Date.now()}\n` } }, 'Add a note');
    await runJudge(judged(true));
    assert.equal(gitOut(repoPath(fx.home, 'fake'), ['rev-parse', 'HEAD']), originHead(fx));
  });
});

describe('judge — agent abort and error (spec §2.4, §9)', () => {
  it('an agent abort is an abort step result carrying the agent\'s reason', async () => {
    const { result } = await runJudge({ kind: 'abort', reason: 'the working directory is not the project' });
    assert.equal(result.kind, 'abort');
    assert.ok(result.kind === 'abort' && result.reason.includes('the working directory is not the project'));
  });

  it('an agent error is an abort step result that keeps the error message', async () => {
    const { result } = await runJudge({ kind: 'error', message: 'agent output failed validation twice: JUDGE-ERR' });
    assert.equal(result.kind, 'abort');
    assert.ok(result.kind === 'abort' && `${result.reason}\n${result.detail ?? ''}`.includes('JUDGE-ERR'));
  });

  it('neither writes a decision to the task', async () => {
    for (const answer of [{ kind: 'abort', reason: 'no' } as const, { kind: 'error', message: 'no' } as const]) {
      const { ctx, file } = await runJudge(answer);
      assert.doesNotMatch(file, /^auto:/m);
      const stored = await fx.tasks.read(ctx.task.id);
      assert.equal(stored.status, 'new');
      assert.deepEqual(stored.acceptance, []);
      assert.equal(await ctx.run.has('judge'), false);
    }
  });
});
