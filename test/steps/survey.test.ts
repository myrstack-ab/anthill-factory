import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { revParse } from '../../src/git/workspace.js';
import { BRIEF_SECTIONS, briefBase, briefBlock, checkBrief, driftLine, DRIFT_MAX_PATHS, MAX_BRIEF_CHARS, renderBrief, REWRITTEN_LINE } from '../../src/steps/brief.js';
import { cloneAtBase } from '../../src/steps/judge.js';
import { briefRetryText, createSurveyStep } from '../../src/steps/survey.js';
import type { SurveyArtifact } from '../../src/steps/survey.js';
import type { StepResult } from '../../src/types.js';
import { writeSession } from '../../src/work/sessions.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  BRIEF_MARKER,
  commitToOrigin,
  dataBlocks,
  factoryConfig,
  logTexts,
  makeFixture,
  newRun,
  normPath,
  originHead,
  scriptedAgents,
  surveyed,
  SURVEY_BRIEF,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

// SURVEY_SPEC.md §3: `survey` maps the code a task touches into the `brief` slot before `plan`.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('survey');
});

after(async () => {
  await fx.cleanup();
});

interface SurveyRun {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  result: StepResult;
}

async function runSurvey(scripts: AgentScript[], prepare?: (ctx: TaskRunContext) => Promise<void>): Promise<SurveyRun> {
  const ctx = await newRun(fx);
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  const agents = scriptedAgents();
  // An empty queue would fall back to the fixture's default brief; a test without scripts expects no call.
  agents.queue('survey', ...scripts);
  ctx.agents = agents;
  await prepare?.(ctx);
  const result = await createSurveyStep({ remote: fx.origin, now: () => new Date('2026-12-18T09:00:00.000Z') }).run(ctx);
  return { ctx, agents, result };
}

const MADE = '2026-12-18T09:00:00.000Z';

describe('brief helpers (SURVEY_SPEC.md §3.3)', () => {
  it('the sections are Overview, Files, Interfaces, Data, Tests, Conventions, Docs and Gaps; at most 40,000 characters', () => {
    assert.deepEqual([...BRIEF_SECTIONS], ['Overview', 'Files', 'Interfaces', 'Data', 'Tests', 'Conventions', 'Docs', 'Gaps']);
    assert.equal(MAX_BRIEF_CHARS, 40_000);
  });

  it('checkBrief: a complete brief passes; empty, too long and a missing heading are problems', () => {
    assert.deepEqual(checkBrief(SURVEY_BRIEF), []);
    assert.deepEqual(checkBrief('  \n'), ['the brief is empty']);
    assert.deepEqual(checkBrief(SURVEY_BRIEF.replace('## Tests\n', '')), ['the section `## Tests` is missing']);
    assert.deepEqual(checkBrief(SURVEY_BRIEF.replace('## Tests', '### Tests')), ['the section `## Tests` is missing']);
    const long = `${SURVEY_BRIEF}\n${'x'.repeat(MAX_BRIEF_CHARS)}`;
    assert.match(checkBrief(long)[0] ?? '', /at most 40000 are allowed/);
  });

  it('renderBrief: the title, the base and the time, then the agent text from ## Overview on', () => {
    const text = renderBrief('FAC-9', 'a'.repeat(40), new Date(MADE), `# My title\n\n${SURVEY_BRIEF}\n`);
    assert.ok(text.startsWith(`# Brief — FAC-9\n- Base: ${'a'.repeat(40)}\n- Made: ${MADE}\n\n## Overview\n`));
    assert.ok(!text.includes('# My title'));
    assert.equal(briefBase(text), 'a'.repeat(40));
    assert.equal(briefBase('## Overview'), undefined);
  });

  it('driftLine: at most 50 paths, then the count of the rest', () => {
    assert.equal(driftLine(['a', 'b']), 'Files changed on the base since the brief was made: a, b');
    const many = Array.from({ length: DRIFT_MAX_PATHS + 3 }, (_, i) => `f${i}`);
    assert.match(driftLine(many), /, f49, and 3 more$/);
  });

  it('briefRetryText: the problems and the rejected brief as a data block', () => {
    const text = briefRetryText(['the section `## Gaps` is missing'], 'OLD-BRIEF');
    assert.match(text, /- the section `## Gaps` is missing/);
    assert.deepEqual(dataBlocks(text, 'rejected-brief'), ['OLD-BRIEF']);
  });
});

describe('survey step (SURVEY_SPEC.md §3.2)', () => {
  it('writes the brief slot with the header and the base sha, logs the note and writes the artifact', async () => {
    const { ctx, agents, result } = await runSurvey([surveyed(SURVEY_BRIEF, 'Mapped greet() and its test.')]);
    assert.deepEqual(result, { kind: 'continue' });
    const brief = (await ctx.work!.read('brief')) ?? '';
    assert.ok(brief.startsWith(`# Brief — ${ctx.task.id}\n- Base: ${originHead(fx)}\n- Made: ${MADE}\n\n## Overview\n`), brief);
    assert.ok(brief.includes(BRIEF_MARKER));
    assert.equal(logTexts(await fx.tasks.read(ctx.task.id)).at(-1), 'survey: Mapped greet() and its test.');
    const artifact = await ctx.run.read<SurveyArtifact>('survey');
    assert.deepEqual(artifact, { baseSha: originHead(fx), chars: brief.length, costUsd: 0, readerCalls: 0 });

    const [req] = agents.callsTo('survey');
    assert.ok(req);
    assert.equal(req.access, 'read');
    assert.equal(normPath(req.cwd ?? ''), normPath(join(fx.home, 'worktrees', `${ctx.task.id}-base`)));
    assert.deepEqual(req.readRoots, [ctx.work!.path]);
    assert.deepEqual(req.readers, { model: 'haiku' });
    assert.equal(req.model, 'haiku');
    assert.match(req.prompt, /at most 40,000 characters/);
    assert.ok(dataBlocks(req.prompt, 'task')[0]?.includes(ctx.task.id));
  });

  it('a blank note logs `survey`; the configured reader model is passed', async () => {
    const { ctx, agents } = await runSurvey([surveyed()], async (c) => {
      c.factory = { ...c.factory, models: { ...c.factory.models, reader: 'reader-model', survey: 'survey-model' } };
    });
    assert.equal(logTexts(await fx.tasks.read(ctx.task.id)).at(-1), 'survey');
    assert.deepEqual(agents.callsTo('survey')[0]?.readers, { model: 'reader-model' });
    assert.equal(agents.callsTo('survey')[0]?.model, 'survey-model');
  });

  it('continues at once when the brief slot is filled', async () => {
    const { ctx, result, agents } = await runSurvey([], async (c) => c.work!.write('brief', '# Brief — x\n'));
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(agents.callsTo('survey').length, 0);
    assert.equal(await ctx.work!.read('brief'), '# Brief — x\n');
  });

  it('continues at once, writing nothing, when the spec slot holds an attached document', async () => {
    const { ctx, result, agents } = await runSurvey([], async (c) => {
      const doc = join(fx.root, `attached-spec-${c.task.id}.md`);
      await writeFile(doc, '# A spec\n', 'utf8');
      await c.work!.attach('spec', doc);
    });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(agents.callsTo('survey').length, 0);
    assert.equal(await ctx.work!.filled('brief'), false);
  });

  it('an invalid brief is retried once with the problems and the rejected brief', async () => {
    const { ctx, agents, result } = await runSurvey([surveyed(SURVEY_BRIEF.replace('## Gaps\nNone.', '')), surveyed()]);
    assert.deepEqual(result, { kind: 'continue' });
    const calls = agents.callsTo('survey');
    assert.equal(calls.length, 2);
    assert.match(calls[1]!.prompt, /The harness rejected your brief:\n- the section `## Gaps` is missing/);
    assert.equal(dataBlocks(calls[1]!.prompt, 'rejected-brief').length, 1);
    assert.equal(await ctx.work!.filled('brief'), true);
  });

  for (const [label, bad] of [
    ['missing a heading', SURVEY_BRIEF.replace('## Docs', '## Documentation')],
    ['too long', `${SURVEY_BRIEF}\n${'y'.repeat(MAX_BRIEF_CHARS)}`],
    ['empty', '   '],
  ] as const) {
    it(`a second invalid brief (${label}) aborts and writes nothing`, async () => {
      const { ctx, agents, result } = await runSurvey([surveyed(bad), surveyed(bad)]);
      assert.equal(result.kind, 'abort');
      assert.match((result as { reason: string }).reason, /^survey wrote an invalid brief: /);
      assert.equal(agents.callsTo('survey').length, 2);
      assert.equal(await ctx.work!.filled('brief'), false);
    });
  }

  it("starts from the judge's reads: judgeNotes lists them; None. without a judge record", async () => {
    const { agents } = await runSurvey([surveyed()], async (c) => {
      await writeSession(c.work!, 'judge', {
        id: 'j',
        cwd: '/clone',
        resumable: false,
        run: 1,
        reads: ['src/greet.js'],
        searches: ['Grep greet'],
        at: MADE,
      });
    });
    const prompt = agents.callsTo('survey')[0]!.prompt;
    assert.deepEqual(dataBlocks(prompt, 'judge-reads'), ['src/greet.js\nGrep greet']);
    const without = await runSurvey([surveyed()]);
    assert.equal(dataBlocks(without.agents.callsTo('survey')[0]!.prompt, 'judge-reads').length, 0);
    assert.match(without.agents.callsTo('survey')[0]!.prompt, /## What the judge examined\n[^\n]*\n\nNone\./);
  });
});

describe('briefBlock — the brief for plan, sketch and implement (SURVEY_SPEC.md §3.5)', () => {
  it('None. when the slot is empty; the brief without a drift line at its own base', async () => {
    const ctx = await newRun(fx);
    const work = createWorkDir(fx.home, ctx.task.id);
    const clone = await cloneAtBase(ctx, fx.origin);
    assert.equal(await briefBlock(work, clone), 'None.');
    await work.write('brief', renderBrief(ctx.task.id, await revParse(clone, 'HEAD'), new Date(MADE), SURVEY_BRIEF));
    const block = await briefBlock(work, clone);
    assert.ok(block.startsWith('=====BEGIN brief '), block);
    assert.ok(dataBlocks(block, 'brief')[0]?.includes(BRIEF_MARKER));
  });

  it('names the files changed on the base since the brief was made', async () => {
    const ctx = await newRun(fx);
    const work = createWorkDir(fx.home, ctx.task.id);
    const before = await revParse(await cloneAtBase(ctx, fx.origin), 'HEAD');
    await work.write('brief', renderBrief(ctx.task.id, before, new Date(MADE), SURVEY_BRIEF));
    await commitToOrigin(fx, { write: { [`docs/drift-${ctx.task.id}.md`]: 'x\n' } }, 'drift');
    const clone = await cloneAtBase(ctx, fx.origin);
    const block = await briefBlock(work, clone);
    assert.ok(block.startsWith(`Files changed on the base since the brief was made: docs/drift-${ctx.task.id}.md\n\n=====BEGIN brief `), block);
  });

  it('says the base was rewritten when the brief base is not in the history', async () => {
    const ctx = await newRun(fx);
    const work = createWorkDir(fx.home, ctx.task.id);
    const clone = await cloneAtBase(ctx, fx.origin);
    await work.write('brief', renderBrief(ctx.task.id, '0123456789abcdef0123456789abcdef01234567', new Date(MADE), SURVEY_BRIEF));
    assert.ok((await briefBlock(work, clone)).startsWith(`${REWRITTEN_LINE}\n\n=====BEGIN brief `));
  });
});

describe('cloneAtBase — a checkout of its own per task (FAC-20)', () => {
  it('two tasks get different worktrees under worktrees/, at origin/<base>, and the shared clone does not move', async () => {
    const a = await newRun(fx);
    const b = await newRun(fx);
    const clone = join(fx.home, 'repos', 'fake');
    const [pa, pb] = await Promise.all([cloneAtBase(a, fx.origin), cloneAtBase(b, fx.origin)]);
    assert.notEqual(pa, pb);
    assert.equal(normPath(pa), normPath(join(fx.home, 'worktrees', `${a.task.id}-base`)));
    assert.equal(normPath(pb), normPath(join(fx.home, 'worktrees', `${b.task.id}-base`)));
    assert.equal(await revParse(pa, 'HEAD'), originHead(fx));
    assert.equal(await revParse(pb, 'HEAD'), originHead(fx));
    await commitToOrigin(fx, { write: { [`docs/moved-${a.task.id}.md`]: 'x\n' } }, 'move');
    const before = await revParse(clone, 'HEAD');
    const again = await cloneAtBase(a, fx.origin);
    assert.equal(again, pa);
    assert.equal(await revParse(again, 'HEAD'), originHead(fx));
    assert.equal(await revParse(clone, 'HEAD'), before);
  });
});
