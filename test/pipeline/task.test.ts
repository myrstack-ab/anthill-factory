import type { SubmitOutcome, TaskJob } from '../../src/dispatch/dispatcher.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createSdkAgentRunner, type SdkAgentRunnerOptions } from '../../src/agents/runner.js';
import type { Channel } from '../../src/channel/channel.js';
import type { ProjectConfig } from '../../src/config.js';
import { repoPath, worktreePath } from '../../src/git/workspace.js';
import { createRunMetrics, metricsSummary, type MetricsSnapshot } from '../../src/metrics.js';
import { createTaskPipeline, exitLogLine, inFlow, taskEndingMessage, taskSteps } from '../../src/pipeline/task.js';
import type { TaskRunResult } from '../../src/pipeline/task.js';
import { createThreadPipeline } from '../../src/pipeline/thread.js';
import type { ThreadRunResult } from '../../src/pipeline/thread.js';
import { flakyBaselineLine, PROOF_NOT_APPLICABLE } from '../../src/report.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { TimelineEntry } from '../../src/runs/rundir.js';
import type { GatesArtifact } from '../../src/steps/gates.js';
import { createBus } from '../../src/bus.js';
import type { BusEvents, FactoryBus, JobFailedEvent } from '../../src/bus.js';
import type { ImplementArtifact } from '../../src/steps/implement.js';
import type { JudgeArtifact } from '../../src/steps/judge.js';
import { createPrepareStep } from '../../src/steps/prepare.js';
import type { BaselineArtifact } from '../../src/steps/prepare.js';
import type { ProveArtifact } from '../../src/steps/prove.js';
import { reportStep } from '../../src/steps/report.js';
import { writeSignOffClick } from '../../src/steps/sign-off.js';
import { FLOWS, flowLimits } from '../../src/types.js';
import type { FlowName, RunContext, RunEnding, Step, StepResult, Task } from '../../src/types.js';
import { isStopped, writeStopMarker } from '../../src/runs/stop.js';
import { createWorkDir, readSuspended, writeSuspended } from '../../src/work/workdir.js';
import {
  countingCommand,
  appendThread,
  dataBlocks,
  DEFAULT_CRITERIA,
  DEFAULT_DESCRIPTION,
  DEFAULT_TITLE,
  defaultThread,
  executions,
  extracted,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  hasPlaceholder,
  implementing,
  judged,
  logTexts,
  longReason,
  makeFixture,
  normPath,
  okResult,
  PASSING_REVIEW,
  pipelineDeps,
  planned,
  postTexts,
  request,
  recordingChannel,
  tsPlus,
  reviewed,
  scriptedAgents,
  SUMMARY_MARKER,
  THREAD,
  TS1,
  VACUOUS_TEST,
  withoutDataBlocks,
  WORLD_SOURCE,
  WORLD_TEST,
  writeThread,
} from '../fixture.js';
import type { AgentScript, AnyAgentRequest, Fixture, ScriptedAgents } from '../fixture.js';

// Every pipeline here is built from `pipelineDeps`, whose factory config has
// `dryRun: true`: `open-pr` never pushes and never calls `gh`. The agent
// runner is always the scripted fake; no test calls a model, Slack or GitHub.

const fixtures: Fixture[] = [];

after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

async function fixture(label: string): Promise<Fixture> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  return fx;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected an element at index ${index} (length ${items.length})`);
  return item;
}

interface Flow {
  fx: Fixture;
  agents: ScriptedAgents;
  /** The thread run. */
  result: ThreadRunResult;
  /** The run of the one task the thread filed, `FAC-1`. */
  run: TaskRunResult;
  /** The task as stored after the run. */
  task: Task;
  /** The task file as stored after the run. */
  file: string;
  /** The timeline of the task run. */
  timeline: TimelineEntry[];
}

interface FlowOptions {
  /** The project config, or a function building it from the fixture (for a command that needs a path in it). */
  project?: ProjectConfig | ((fx: Fixture) => ProjectConfig);
  /** Changes the live step array of the task pipeline before the run. */
  steps?: (steps: Step[]) => void;
  /** The factory commit the runs record. */
  factoryCommit?: () => Promise<string | null>;
  /** The message bus the pipelines publish failures on (FAC-47). */
  bus?: FactoryBus;
  /** The dispatcher hand-off for blockers filed from an escalation (FAC-69). */
  dispatch?: (job: TaskJob) => SubmitOutcome;
}

/**
 * Both pipelines end to end over a fresh fixture: a one-message thread, an
 * `extract` answer with one request, then whatever `script` queues for the
 * task pipeline's agents.
 */
async function drive(label: string, script: (agents: ScriptedAgents) => void, options: FlowOptions = {}): Promise<Flow> {
  const fx = await fixture(label);
  await writeThread(fx, defaultThread());
  const agents = scriptedAgents().queue('extract', extracted(request(TS1)));
  script(agents);
  const project = typeof options.project === 'function' ? options.project(fx) : options.project;
  const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents, project), ...(options.factoryCommit !== undefined ? { factoryCommit: options.factoryCommit } : {}), ...(options.bus !== undefined ? { bus: options.bus } : {}), ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}) });
  options.steps?.(pipeline.taskPipeline.steps);
  const result = await pipeline.run(THREAD);
  assert.deepEqual(result.filed, ['FAC-1'], `the thread files one task (ending: ${JSON.stringify(result.ending)})`);
  const run = at(result.tasks, 0);
  assert.ok(run.runDir !== undefined, 'the task run has a run directory');
  return {
    fx,
    agents,
    result,
    run,
    task: await fx.tasks.read('FAC-1'),
    file: (await readFile(join(fx.home, 'tasks', 'FAC-1.md'), 'utf8')).replace(/\r\n/g, '\n'),
    timeline: await (await openRunDir(run.runDir)).timeline(),
  };
}

function rewindsOf(timeline: TimelineEntry[]): { from: string; to: string; findings: string }[] {
  const rewinds: { from: string; to: string; findings: string }[] = [];
  for (const entry of timeline) {
    if (entry.result.kind === 'rewind') rewinds.push({ from: entry.step, to: entry.result.to, findings: entry.result.findings });
  }
  return rewinds;
}

async function report(flow: Flow): Promise<string> {
  return readFile(join(flow.run.runDir ?? '', 'report.md'), 'utf8');
}

function worktreeOf(fx: Fixture, n = 1): string {
  return worktreePath(fx.home, 'FAC-1', n);
}

/** Wraps an implement script so the test learns where the agent was sent and whether that directory existed. */
function observed(script: AgentScript, seen: { cwd: string; existed: boolean }[]): AgentScript {
  return async (req: AnyAgentRequest) => {
    seen.push({ cwd: req.cwd ?? '', existed: req.cwd !== undefined && existsSync(req.cwd) });
    return typeof script === 'function' ? script(req) : script;
  };
}

/** The last thread post about the task, after the "filed" note, up to the metrics it must end in (spec §4.4). */
function lastPost(fx: Fixture): string {
  const posts = postTexts(fx);
  const match = /^([\s\S]*)\nRun metrics: [^\n]+\nSteps: [^\n]+$/.exec(at(posts, posts.length - 1));
  assert.ok(match, `the post ends in the metrics: ${at(posts, posts.length - 1)}`);
  return match[1] ?? '';
}

describe('task pipeline — its steps (spec §4.2)', () => {
  it('is the ordered array (investigate last) judge, survey, plan, plan-sign-off, sketch, sketch-sign-off, prepare, implement, gates, prove, review, open-pr, report, the revision steps', () => {
    assert.deepEqual(
      taskSteps().map((step) => step.name),
      ['judge', 'survey', 'ideation', 'intent-sign-off', 'plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare', 'implement', 'classify', 'configure', 'config-check', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report', 'pr-checkout', 'revise', 'revision-checks', 'push-revision', 'investigate'],
    );
  });
});

/** The `judge` answer that picks a flow (FACTORY_SPEC §4.2). */
function judgedFlow(name: FlowName): AgentScript {
  return okResult({
    auto: true,
    reason: 'A routine change.',
    criteria: DEFAULT_CRITERIA,
    plan: { sketch: 'none', reason: 'Routine.' },
    flow: { name, reason: `FLOW-${name}` },
  });
}

describe('flows (FACTORY_SPEC §4.2)', () => {
  const names = (flow: FlowName): string => FLOWS[flow].join(' ');

  it('one-shot and solution are ordered lists of step names', () => {
    assert.equal(names('one-shot'), 'judge prepare implement classify gates prove proof-report review open-pr report');
    assert.equal(
      names('solution'),
      'judge survey ideation intent-sign-off plan plan-sign-off sketch sketch-sign-off prepare implement classify gates prove proof-report review open-pr report',
    );
    const all = taskSteps().map((step) => step.name);
    assert.deepEqual([...FLOWS.solution], all.filter((name) => name !== 'investigate' && name !== 'configure' && name !== 'config-check' && !(FLOWS.revision.includes(name) && name !== 'judge')));
    assert.equal(names('config-change'), 'judge survey prepare configure config-check gates review open-pr report');
    assert.equal(names('revision'), 'judge pr-checkout revise revision-checks push-revision');
    assert.equal(names('investigate'), 'judge investigate');
    assert.deepEqual(all.filter((name) => FLOWS['one-shot'].includes(name)), [...FLOWS['one-shot']]);
  });

  it('config-change: the configurer and the config check run in that flow only', () => {
    assert.ok(taskSteps().map((step) => step.name).includes('configure'));
    assert.ok(taskSteps().map((step) => step.name).includes('config-check'));
    for (const step of ['configure', 'config-check']) {
      assert.equal(inFlow('config-change', step), true);
      for (const flow of ['one-shot', 'solution', 'investigate', 'revision'] as const) assert.equal(inFlow(flow, step), false, `${flow} ${step}`);
    }
    assert.equal(inFlow('config-change', 'implement'), false);
    assert.equal(inFlow('config-change', 'prove'), false);
  });

  it('inFlow: investigate runs only judge and investigate', () => {
    for (const step of ['prepare', 'implement', 'gates', 'review', 'open-pr']) assert.equal(inFlow('investigate', step), false, step);
    assert.equal(inFlow('investigate', 'judge'), true);
    assert.equal(inFlow('investigate', 'investigate'), true);
    assert.equal(inFlow('one-shot', 'survey'), false);
    assert.equal(inFlow('investigate', 'survey'), false);
    assert.equal(inFlow('solution', 'survey'), true);
    assert.equal(inFlow('one-shot', 'investigate'), false);
    assert.equal(inFlow('solution', 'investigate'), false);
  });

  it('an investigation answers in the thread and ends done with no branch or pull request', async () => {
    const flow = await drive('flow-investigate', (agents) => {
      agents
        .queue('judge', okResult({
          auto: true, reason: 'A question.', criteria: [],
          plan: { sketch: 'none', reason: 'No change.' }, flow: { name: 'investigate', reason: 'Only information.' },
        }))
        .queue('investigate', okResult({ answer: 'It says hello.', sources: ['greet.js:2'] }));
    });
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(flow.timeline.map((entry) => entry.step), ['judge', 'investigate']);
    assert.deepEqual(flow.agents.order(), ['extract', 'judge', 'investigate']);
    assert.equal(flow.task.status, 'done');
    assert.equal(flow.task.log.at(-1)?.endsWith('run 1: question answered'), true, flow.task.log.join('\n'));
    assert.equal(postTexts(flow.fx).filter((t) => t.includes('It says hello.')).length, 1);
    assert.equal(gitOut(flow.fx.origin, ['branch', '--list', 'factory/*']), '');
    const clone = join(flow.fx.home, 'repos', 'fake');
    assert.equal(gitOut(clone, ['branch', '--list', 'factory/*']), '');
    assert.equal(existsSync(join(flow.fx.home, 'worktrees', 'FAC-1')), false);
    assert.equal(existsSync(join(flow.run.runDir ?? '', 'pr.json')), false);
  });

  it('every run records the factory commit it ran at', async () => {
    const flow = await drive(
      'flow-factory-commit',
      (agents) => {
        agents.queue('judge', judgedFlow('investigate')).queue('investigate', okResult({ answer: 'a', sources: [] }));
      },
      { factoryCommit: async () => 'a'.repeat(40) },
    );
    assert.deepEqual(JSON.parse(await readFile(join(flow.run.runDir ?? '', 'factory.json'), 'utf8')), { commit: 'a'.repeat(40) });
    const threadRun = join(flow.fx.home, 'runs', 'threads', THREAD.threadTs, 'factory.json');
    assert.deepEqual(JSON.parse(await readFile(threadRun, 'utf8')), { commit: 'a'.repeat(40) });
  });

  it('a waiting task switched to investigate runs the step and ends done', async () => {
    const fx = await fixture('flow-switch-investigate');
    const task = await fx.tasks.create({ title: 'Q', type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: 'What?' });
    await fx.tasks.update(task.id, { status: 'waiting', flow: 'investigate', auto: true });
    const work = createWorkDir(fx.home, task.id);
    await writeSuspended(work, { step: 'plan-sign-off', waitingFor: 'a person' });
    const agents = scriptedAgents().queue('investigate', okResult({ answer: 'Answer.', sources: [] }));
    const run = await createTaskPipeline(pipelineDeps(fx, agents)).run(task.id, THREAD);
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(run.status, 'done');
    assert.deepEqual((await (await openRunDir(run.runDir ?? '')).timeline()).map((e) => e.step), ['investigate']);
  });

  it('inFlow: a step in no flow runs in every flow', () => {
    assert.equal(inFlow('one-shot', 'plan'), false);
    assert.equal(inFlow('solution', 'plan'), true);
    assert.equal(inFlow('one-shot', 'boom'), true);
  });

  it('flowLimits: no flow keeps the project; one-shot raises to 20 files and 400 lines; solution raises to 50 and 5000; a higher project value stays', () => {
    const project = { files: 10, lines: 400 };
    assert.deepEqual(flowLimits(undefined, project), project);
    assert.deepEqual(flowLimits('one-shot', project), { files: 20, lines: 400 });
    assert.deepEqual(flowLimits('one-shot', { files: 30, lines: 100 }), { files: 30, lines: 400 });
    assert.deepEqual(flowLimits('solution', project), { files: 50, lines: 5000 });
    assert.deepEqual(flowLimits('solution', { files: 80, lines: 100 }), { files: 80, lines: 5000 });
    assert.deepEqual(flowLimits('solution', flowLimits('solution', project)), flowLimits('solution', project));
  });

  it('a one-shot task runs the eight one-shot steps and asks no plan agent', async () => {
    const flow = await drive('flow-one-shot', (agents) => {
      agents.queue('judge', judgedFlow('one-shot')).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    });
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(flow.timeline.map((entry) => entry.step), [...FLOWS['one-shot']]);
    assert.deepEqual(flow.agents.order(), ['extract', 'judge', 'implement', 'review']);
    assert.equal(flow.task.flow, 'one-shot');
  });

  it('a solution task runs all twelve steps; optional steps continue at once', async () => {
    const flow = await drive('flow-solution', (agents) => {
      agents
        .queue('judge', judgedFlow('solution')).queue('plan', planned({ needed: false }))
        .queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    });
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(flow.timeline.map((entry) => entry.step), [...FLOWS.solution]);
    assert.ok(flow.timeline.every((entry) => entry.result.kind === 'continue'));
    assert.equal(flow.task.flow, 'solution');
  });

  it('a waiting task switched to one-shot resumes past the sign-off and clears suspended.json', async () => {
    const fx = await fixture('flow-switch');
    const task = await fx.tasks.create({ title: 'T', type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: 'd' });
    await fx.tasks.update(task.id, { status: 'waiting', flow: 'one-shot', auto: true });
    const work = createWorkDir(fx.home, task.id);
    await writeSuspended(work, { step: 'plan-sign-off', waitingFor: 'a person' });
    const agents = scriptedAgents().queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const run = await createTaskPipeline(pipelineDeps(fx, agents)).run(task.id, THREAD);
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(await readSuspended(work), undefined);
    const timeline = await (await openRunDir(run.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((entry) => entry.step), ['prepare', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report']);
  });

  describe('size limits follow the flow', () => {
    const sixFiles = implementing({ write: { ...GOOD_CHANGE.write, 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' } });
    const files = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, 'x\n']));
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 0, stepTimeoutMinutes: 1 } });

    it('one-shot raises it to 20 files: 15 files pass the size gate', async () => {
      const flow = await drive('flow-size-one-shot-ok', (agents) => agents.queue('judge', judgedFlow('one-shot')).queue('implement', implementing({ write: { ...GOOD_CHANGE.write, ...files(14) } })).queue('review', reviewed()), { project });
      assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    });

    it('one-shot fails the size gate above 20 files', async () => {
      const flow = await drive('flow-size-one-shot', (agents) => agents.queue('judge', judgedFlow('one-shot')).queue('implement', implementing({ write: { ...GOOD_CHANGE.write, ...files(25) } })), { project });
      assert.equal(flow.run.ending.kind, 'aborted');
      assert.equal(flow.run.ending.step, 'gates');
      const gates = await (await openRunDir(flow.run.runDir ?? '')).read<GatesArtifact>('gates');
      assert.match(JSON.stringify(gates), /\(limit 20\)/);
    });

    it('solution raises it to 50 files and 5000 lines in the gate and in the implement prompt', async () => {
      const flow = await drive(
        'flow-size-solution',
        (agents) => agents.queue('judge', judgedFlow('solution')).queue('plan', planned()).queue('implement', sixFiles).queue('review', reviewed()),
        { project },
      );
      assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
      const gates = await (await openRunDir(flow.run.runDir ?? '')).read<GatesArtifact>('gates');
      assert.match(JSON.stringify(gates), /\(limit 50\)/);
      assert.match(JSON.stringify(gates), /\(limit 5000\)/);
      const prompt = flow.agents.callsTo('implement')[0]?.prompt ?? '';
      assert.ok(prompt.includes('50 files') && prompt.includes('5000 lines'), prompt);
    });
  });
});

describe('ending: completed, in dry-run (spec §4.2, §4.3, §7.5, §8 dry-run)', () => {
  let flow: Flow;
  const seen: { cwd: string; existed: boolean }[] = [];

  before(async () => {
    flow = await drive('task-completed', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue('implement', observed(implementing(GOOD_CHANGE), seen))
        .queue('review', reviewed());
    });
  });

  it('the thread pipeline completes and the task pipeline completes at report', () => {
    assert.equal(flow.result.ending.kind, 'completed');
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'report');
    assert.equal(flow.result.harnessError, false);
    assert.deepEqual(flow.run.exitErrors, []);
  });

  it('runs every step once, in order', () => {
    assert.deepEqual(
      flow.timeline.map((entry) => entry.step),
      ['judge', 'survey', 'ideation', 'intent-sign-off', 'plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report'],
    );
    assert.ok(flow.timeline.every((entry) => entry.result.kind === 'continue'));
  });

  it('asks the agents in order: extract, judge, plan, implement, review', () => {
    assert.deepEqual(flow.agents.order(), ['extract', 'judge', 'plan', 'implement', 'review']);
  });

  it('writes the verification report into the run directory', async () => {
    assert.equal(normPath(flow.run.runDir ?? ''), normPath(join(flow.fx.home, 'runs', 'FAC-1', '1')));
    const text = await report(flow);
    for (const part of ['FAC-1', DEFAULT_TITLE, 'greet() returns the new greeting.', 'The greeting reads naturally.', 'tests/world.test.js']) {
      assert.ok(text.includes(part), part);
    }
    assert.match(text, /^\s*- \[ \].*Run the program and read the greeting aloud\./m);
    assert.ok(text.includes('node run-tests.js'));
    assert.match(text, /rewinds[^\n]*\b0\b/i);
    assert.doesNotMatch(text, /flaky/i, 'no baseline command was flaky');
    assert.doesNotMatch(text, /not applicable/i, 'the proof applied and ran');
  });

  it('sets the Evidence of the task to the report path, without a pull request URL', () => {
    assert.ok(flow.task.evidence.includes('runs/FAC-1/1/report.md'), flow.task.evidence);
    assert.doesNotMatch(flow.task.evidence, /https?:\/\//);
    assert.match(flow.file, /## Evidence\n[^\n]*runs\/FAC-1\/1\/report\.md/);
  });

  it('posts the filed task, then a note with the task id saying it was a dry run and where the report is', () => {
    const posts = postTexts(flow.fx);
    assert.equal(posts.length, 2, posts.join('\n---\n'));
    assert.ok(at(posts, 0).includes('FAC-1') && at(posts, 0).includes(DEFAULT_TITLE));
    const note = at(posts, 1);
    assert.ok(note.includes('FAC-1'), note);
    assert.match(note, /dry run/i);
    assert.ok(normPath(note).includes(normPath(join(flow.fx.home, 'runs', 'FAC-1', '1', 'report.md'))), note);
    assert.doesNotMatch(note, /https?:\/\//);
    assert.ok(flow.fx.channel.posts.every((post) => post.thread.channel === THREAD.channel && post.thread.threadTs === THREAD.threadTs));
  });

  it('leaves the task triaged with auto: yes: no pull request is open, so it is not in validation', () => {
    assert.equal(flow.run.status, 'triaged');
    assert.equal(flow.task.status, 'triaged');
    assert.equal(flow.task.auto, true);
    assert.match(flow.file, /^auto: yes$/m);
  });

  it('logs the filing, the judgement and the dry-run completion of run 1', () => {
    const log = flow.task.log;
    const index = (needle: RegExp): number => log.findIndex((line) => needle.test(line));
    assert.ok(index(/filed by extract/) >= 0, log.join('\n'));
    assert.ok(index(/judge: auto yes/) > index(/filed by extract/), log.join('\n'));
    assert.ok(index(/plan: round 1/) > index(/judge: auto yes/), log.join('\n'));
    assert.ok(index(/run 1.*dry run/i) > index(/plan: round 1/), log.join('\n'));
  });

  it('logs each of them once: five entries, the last one the exit routine\'s (spec §4.3)', () => {
    assert.deepEqual(logTexts(flow.task), ['filed by extract', 'judge: auto yes', 'survey', 'plan: round 1', 'run 1: dry run completed, no pull request']);
  });

  it('writes the criteria from the judge into the task file', () => {
    assert.ok(flow.file.includes('## Acceptance\n1. [test] greet() returns the new greeting.\n2. [human] The greeting reads naturally.\n'), flow.file);
  });

  it('gave the implementer the run\'s worktree, and removed it at exit', () => {
    assert.equal(seen.length, 1);
    assert.equal(normPath(at(seen, 0).cwd), normPath(worktreeOf(flow.fx)));
    assert.equal(at(seen, 0).existed, true);
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
    assert.equal(existsSync(worktreePath(flow.fx.home, flow.task.id, 'base')), false, 'the read-only -base worktree is removed when the run ends');
    assert.equal(existsSync(`${worktreeOf(flow.fx)}-prove`), false);
  });

  it('keeps the branch with the committed change in the clone and pushes nothing', () => {
    const repo = repoPath(flow.fx.home, 'fake');
    const branches = gitOut(repo, ['branch', '--list', 'factory/FAC-1-*', '--format=%(refname:short)']);
    assert.equal(branches, 'factory/FAC-1-greet-the-whole-world');
    assert.equal(gitOut(repo, ['log', '-1', '--format=%s', 'factory/FAC-1-greet-the-whole-world']), `FAC-1: ${DEFAULT_TITLE}`);
    assert.equal(gitOut(flow.fx.origin, ['branch', '--list', 'factory/*']), '');
  });

  it('the run directory holds the step artifacts, the ending and the timeline (spec §6)', async () => {
    const dir = flow.run.runDir ?? '';
    for (const name of ['judge', 'plan', 'baseline', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'pr', 'ending', 'run']) {
      assert.ok(existsSync(join(dir, `${name}.json`)), `${name}.json`);
    }
    const run = await openRunDir(dir);
    assert.deepEqual(await run.read('ending'), flow.run.ending);
    assert.deepEqual(await run.read('pr'), { url: null, dryRun: true });
    const gates = await run.read<GatesArtifact>('gates');
    assert.ok(gates.length > 0 && gates.every((gate) => gate.passed));
    const prove = await run.read<ProveArtifact>('prove');
    assert.equal(prove.ran, true);
    assert.notEqual(prove.redExitCode, 0);
  });

  it('each agent request carries the access, working directory, model and transcript path of its step (spec §9)', () => {
    const dir = flow.run.runDir ?? '';
    const expected = [
      { step: 'judge', access: 'read', cwd: worktreePath(flow.fx.home, flow.task.id, 'base'), model: 'model-judge' },
      // `models.plan` is not configured: the default (FACTORY_SPEC §8).
      { step: 'plan', access: 'files', cwd: worktreePath(flow.fx.home, flow.task.id, 'base'), model: 'opus' },
      { step: 'implement', access: 'write', cwd: worktreeOf(flow.fx), model: 'model-implement' },
      { step: 'review', access: 'read', cwd: worktreeOf(flow.fx), model: 'model-review' },
    ];
    for (const want of expected) {
      const req = at(flow.agents.callsTo(want.step), 0);
      assert.equal(req.access, want.access, want.step);
      assert.equal(normPath(req.cwd ?? ''), normPath(want.cwd), want.step);
      assert.equal(req.model, want.model, want.step);
      assert.equal(normPath(req.transcriptPath), normPath(join(dir, `agent-${want.step}.jsonl`)), want.step);
    }
  });

  it('every prompt is fully rendered, with the task text inside a delimited data block only (spec §2.6, §9)', () => {
    for (const step of ['judge', 'plan', 'implement', 'review']) {
      const req = at(flow.agents.callsTo(step), 0);
      assert.equal(hasPlaceholder(req.system), false, step);
      assert.equal(hasPlaceholder(req.prompt), false, step);
      const blocks = dataBlocks(req.prompt, 'task');
      assert.equal(blocks.length, 1, step);
      assert.ok(at(blocks, 0).includes(DEFAULT_DESCRIPTION), step);
      assert.ok(!withoutDataBlocks(req.prompt).includes('DESCRIPTION-MARKER-5d1e'), step);
      assert.ok(!req.system.includes('DESCRIPTION-MARKER-5d1e'), step);
    }
  });

  it('the implementer gets the acceptance criteria and, on the first attempt, no findings', () => {
    const req = at(flow.agents.callsTo('implement'), 0);
    assert.deepEqual(dataBlocks(req.prompt, 'criteria'), ['1. [test] greet() returns the new greeting.\n2. [human] The greeting reads naturally.']);
    assert.deepEqual(dataBlocks(req.prompt, 'findings'), []);
  });

  it('the reviewer gets the task, the criteria, the diff from the base commit, and the gates and prove artifacts (spec §7.4)', () => {
    const req = at(flow.agents.callsTo('review'), 0);
    assert.deepEqual(dataBlocks(req.prompt, 'criteria'), ['1. [test] greet() returns the new greeting.\n2. [human] The greeting reads naturally.']);
    const diff = at(dataBlocks(req.prompt, 'diff'), 0);
    assert.ok(diff.includes("+  return 'hello, world';"), diff);
    assert.ok(diff.includes('tests/world.test.js'), diff);
    const gates = at(dataBlocks(req.prompt, 'gates'), 0);
    for (const gate of ['change-exists', 'size', 'protected', 'tests-kept', 'tests-added', 'build', 'lint', 'test']) {
      assert.ok(gates.includes(`"${gate}"`), gate);
    }
    const prove = at(dataBlocks(req.prompt, 'prove'), 0);
    assert.ok(prove.includes('redExitCode'), prove);
  });

  it('the reviewer\'s request does not contain the implementer\'s summary (spec §2.3, §7.4)', async () => {
    const implement = await (await openRunDir(flow.run.runDir ?? '')).read<ImplementArtifact>('implement');
    assert.ok(implement.summary.includes(SUMMARY_MARKER), 'the implementer did return the summary');
    const req = at(flow.agents.callsTo('review'), 0);
    assert.ok(!req.prompt.includes(SUMMARY_MARKER));
    assert.ok(!req.system.includes(SUMMARY_MARKER));
    assert.ok(!req.prompt.includes('Changed the greeting.'));
  });
});

describe('ending: pull request opened (spec §4.3)', () => {
  it('sets the task to validation and posts the task id with the link', async () => {
    const fx = await fixture('task-pr-opened');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    const url = 'https://github.com/owner/fake/pull/34';
    // Stands in for `open-pr` after a real push: only the artifact `report` reads.
    const opened: Step = {
      name: 'open-pr',
      async run(ctx: RunContext) {
        await ctx.run.write('pr', { url });
        return { kind: 'continue' };
      },
    };
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [opened, reportStep]).run(task.id, THREAD);
    assert.equal(result.ending.kind, 'completed');
    assert.equal(result.ending.step, 'report');
    assert.equal(result.status, 'validation');
    assert.equal(fx.channel.statuses.at(-1)?.status, 'verifying');
    const stored = await fx.tasks.read(task.id);
    assert.equal(stored.status, 'validation');
    assert.equal(fx.channel.posts.length, 1);
    const note = at(postTexts(fx), 0);
    assert.ok(note.includes(task.id), note);
    assert.ok(note.includes(url), note);
    assert.deepEqual(logTexts(stored), [`run 1: pull request opened — ${url}`]);
  });
});

describe('ending: filed, not autonomous (spec §4.3, §5)', () => {
  const REASON = 'The request does not say which greeting is meant. REASON-MARKER-c4d7';
  let flow: Flow;

  before(async () => {
    flow = await drive('task-auto-no', (agents) => {
      agents.queue('judge', judged(false, [{ method: 'inspect', text: 'The greeting names the world.' }], REASON));
    });
  });

  it('the task pipeline stops at judge with the reason', () => {
    assert.equal(flow.run.ending.kind, 'stopped');
    assert.equal(flow.run.ending.step, 'judge');
    assert.equal(flow.run.ending.reason, REASON);
    assert.equal(flow.result.harnessError, false);
  });

  it('the task is triaged with auto: no', () => {
    assert.equal(flow.run.status, 'triaged');
    assert.equal(flow.task.status, 'triaged');
    assert.equal(flow.task.auto, false);
    assert.match(flow.file, /^status: triaged$/m);
    assert.match(flow.file, /^auto: no$/m);
  });

  it('posts the task id and the reason to the thread', () => {
    const posts = postTexts(flow.fx);
    assert.equal(posts.length, 2, posts.join('\n---\n'));
    const note = at(posts, 1);
    assert.ok(note.includes('FAC-1'), note);
    assert.ok(note.includes(REASON), note);
  });

  it('the reason is a log line of the task: the one judge wrote', () => {
    assert.ok(logTexts(flow.task).includes(`judge: auto no — ${REASON}`), flow.task.log.join('\n'));
    assert.match(flow.file, /## Log\n(- [^\n]*\n)*- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z judge: auto no — [^\n]*REASON-MARKER-c4d7/);
  });

  it('the exit routine logs "run 1: stopped at judge" without repeating the reason (spec §4.3: each fact is logged once)', () => {
    assert.deepEqual(logTexts(flow.task), ['filed by extract', `judge: auto no — ${REASON}`, 'run 1: stopped at judge']);
    assert.equal(flow.task.log.filter((line) => line.includes(REASON)).length, 1, flow.task.log.join('\n'));
  });

  it('nothing is implemented: no further agent call, no worktree, no branch, no report', () => {
    assert.deepEqual(flow.agents.order(), ['extract', 'judge']);
    assert.deepEqual(
      flow.timeline.map((entry) => entry.step),
      ['judge'],
    );
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
    assert.equal(gitOut(repoPath(flow.fx.home, 'fake'), ['branch', '--list', 'factory/*']), '');
    assert.equal(existsSync(join(flow.run.runDir ?? '', 'report.md')), false);
    assert.equal(flow.task.evidence, '');
  });

  it('the criteria the judge wrote are kept on the task', () => {
    assert.deepEqual(flow.task.acceptance, [{ n: 1, method: 'inspect', text: 'The greeting names the world.' }]);
  });
});

describe('ending: aborted — an agent gives up or fails (spec §2.4, §4.3, §9)', () => {
  type Failure = { kind: 'abort'; reason: string } | { kind: 'error'; message: string };
  const failures: { label: string; failure: Failure; marker: string }[] = [
    { label: 'abort', failure: { kind: 'abort', reason: 'cannot do this within the rules GIVE-UP-MARKER' }, marker: 'GIVE-UP-MARKER' },
    { label: 'error', failure: { kind: 'error', message: 'agent output failed validation twice: ERROR-MARKER' }, marker: 'ERROR-MARKER' },
  ];

  for (const step of ['judge', 'implement', 'review'] as const) {
    for (const { label, failure, marker } of failures) {
      it(`an agent ${label} in ${step}: run aborted at ${step}, task blocked, step and reason posted, worktree removed`, async () => {
        const seen: { cwd: string; existed: boolean }[] = [];
        const flow = await drive(`task-${label}-${step}`, (agents) => {
          if (step === 'judge') {
            agents.queue('judge', failure);
          } else if (step === 'implement') {
            agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', observed(failure, seen));
          } else {
            agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', observed(implementing(GOOD_CHANGE), seen)).queue('review', failure);
          }
        });

        // The ending.
        assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
        assert.equal(flow.run.ending.step, step);
        assert.ok(`${flow.run.ending.reason}\n${flow.run.ending.detail ?? ''}`.includes(marker), JSON.stringify(flow.run.ending));
        assert.deepEqual(await (await openRunDir(flow.run.runDir ?? '')).read('ending'), flow.run.ending);
        assert.equal(at(flow.timeline, flow.timeline.length - 1).step, step);
        assert.equal(at(flow.timeline, flow.timeline.length - 1).result.kind, 'abort');

        // The task.
        assert.equal(flow.run.status, 'blocked');
        assert.equal(flow.task.status, 'blocked');
        assert.match(flow.file, /^status: blocked$/m);
        const logged = logTexts(flow.task);
        assert.equal(
          at(logged, logged.length - 1),
          `run 1: aborted at ${step} — ${flow.run.ending.reason}`,
          `the reason for blocked is the exit routine's log line:\n${flow.task.log.join('\n')}`,
        );
        assert.equal(
          flow.task.log.filter((line) => line.includes(flow.run.ending.reason)).length,
          1,
          `the reason is logged once:\n${flow.task.log.join('\n')}`,
        );

        // The thread.
        const note = lastPost(flow.fx);
        assert.ok(note.includes('FAC-1'), note);
        assert.ok(note.includes(step), note);
        assert.ok(note.includes(flow.run.ending.reason), note);
        if (label === 'abort') assert.ok(note.includes(marker), `the agent's reason is posted: ${note}`);

        // The worktree.
        if (step !== 'judge') {
          assert.equal(at(seen, 0).existed, true, 'the worktree existed while the run was in progress');
          assert.equal(normPath(at(seen, 0).cwd), normPath(worktreeOf(flow.fx)));
        }
        assert.equal(existsSync(worktreeOf(flow.fx)), false);

        // Nothing after the failing step ran.
        const laterSteps = { judge: ['implement', 'review'], implement: ['review'], review: [] }[step];
        for (const later of laterSteps) assert.equal(flow.agents.callsTo(later).length, 0, later);
        assert.equal(existsSync(join(flow.run.runDir ?? '', 'report.md')), false);
        assert.equal(flow.task.evidence, '');
      });
    }
  }

  it('a red baseline aborts at prepare before any implementer is asked (spec §7.2)', async () => {
    const project = fakeProject({ commands: { build: 'node noisy.js 3 1', test: 'node run-tests.js' } });
    const flow = await drive('task-baseline', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()), { project });
    assert.equal(flow.run.ending.kind, 'aborted');
    assert.equal(flow.run.ending.step, 'prepare');
    assert.ok(flow.run.ending.reason.startsWith('baseline failed: '), flow.run.ending.reason);
    assert.equal(flow.task.status, 'blocked');
    assert.deepEqual(flow.agents.order(), ['extract', 'judge', 'plan']);
    const note = lastPost(flow.fx);
    assert.ok(note.includes('FAC-1') && note.includes('prepare') && note.includes('baseline failed'), note);
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
  });
});

describe('rewind from gates (spec §4.1, §7.2, §7.5)', () => {
  let flow: Flow;

  before(async () => {
    flow = await drive('task-rewind-gates', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue(
          'implement',
          // First attempt: the right change plus a file that makes the build command fail.
          implementing({ write: { ...GOOD_CHANGE.write, FAIL_BUILD: 'x\n' } }, 'First attempt.'),
          // Second attempt: fixes it.
          implementing({ remove: ['FAIL_BUILD'] }, 'Second attempt.'),
        )
        .queue('review', reviewed());
    });
  });

  it('the run completes after one rewind from gates to implement', () => {
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(
      flow.timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      [
        'judge:continue',
        'survey:continue',
        'ideation:continue',
        'intent-sign-off:continue',
        'plan:continue',
        'plan-sign-off:continue',
        'sketch:continue',
        'sketch-sign-off:continue',
        'prepare:continue',
        'implement:continue',
        'classify:continue',
        'gates:rewind',
        'implement:continue',
        'classify:continue',
        'gates:continue',
        'prove:continue',
        'proof-report:continue',
        'review:continue',
        'open-pr:continue',
        'report:continue',
      ],
    );
    const rewinds = rewindsOf(flow.timeline);
    assert.equal(rewinds.length, 1);
    assert.equal(at(rewinds, 0).from, 'gates');
    assert.equal(at(rewinds, 0).to, 'implement');
  });

  it('the findings name the failed gate and carry the command output', () => {
    const findings = at(rewindsOf(flow.timeline), 0).findings;
    assert.ok(findings.includes('build'), findings);
    assert.ok(findings.includes('FAIL_BUILD present'), findings);
  });

  it('the implementer is asked twice and the second request carries the findings, the first none', () => {
    const calls = flow.agents.callsTo('implement');
    assert.equal(calls.length, 2);
    assert.deepEqual(dataBlocks(at(calls, 0).prompt, 'findings'), []);
    assert.ok(!at(calls, 0).prompt.includes('FAIL_BUILD present'));
    const blocks = dataBlocks(at(calls, 1).prompt, 'findings');
    assert.equal(blocks.length, 1);
    assert.equal(at(blocks, 0), at(rewindsOf(flow.timeline), 0).findings);
    assert.ok(withoutDataBlocks(at(calls, 1).prompt).includes('`gates`'), 'the prompt says which step rejected the attempt');
  });

  it('the second attempt works in the same worktree', () => {
    const calls = flow.agents.callsTo('implement');
    assert.equal(normPath(at(calls, 1).cwd ?? ''), normPath(at(calls, 0).cwd ?? ''));
  });

  it('the reviewer is asked once, about the fixed change', () => {
    const calls = flow.agents.callsTo('review');
    assert.equal(calls.length, 1);
    const diff = at(dataBlocks(at(calls, 0).prompt, 'diff'), 0);
    assert.ok(diff.includes("+  return 'hello, world';"));
    assert.ok(!diff.includes('FAIL_BUILD'), diff);
  });

  it('the rewind count and the first line of its findings show in the report', async () => {
    const text = await report(flow);
    assert.match(text, /rewinds[^\n]*\b1\b/i);
    const firstLine = at(at(rewindsOf(flow.timeline), 0).findings.split('\n'), 0);
    assert.ok(text.includes(firstLine), `${firstLine}\n---\n${text}`);
    assert.ok(text.includes('gates'));
  });

  it('the task ends like any completed dry run', () => {
    assert.equal(flow.task.status, 'triaged');
    assert.ok(flow.task.evidence.includes('runs/FAC-1/1/report.md'));
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
  });
});

describe('rewind from review (spec §4.1, §7.4, §7.5)', () => {
  let flow: Flow;
  const NOT_MET = 'tests/world.test.js asserts nothing about the greeting NOT-MET-MARKER';

  before(async () => {
    flow = await drive('task-rewind-review', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue(
          'implement',
          implementing(GOOD_CHANGE, 'First attempt.'),
          implementing({ write: { 'tests/world.test.js': `${WORLD_TEST}// checks the exact greeting\n` } }, 'Second attempt.'),
        )
        .queue(
          'review',
          reviewed({ criteria: [{ n: 1, verdict: 'not-met', evidence: NOT_MET }, at(PASSING_REVIEW.criteria, 1)] }),
          reviewed(),
        );
    });
  });

  it('the run completes after one rewind from review to implement', () => {
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(
      flow.timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      [
        'judge:continue',
        'survey:continue',
        'ideation:continue',
        'intent-sign-off:continue',
        'plan:continue',
        'plan-sign-off:continue',
        'sketch:continue',
        'sketch-sign-off:continue',
        'prepare:continue',
        'implement:continue',
        'classify:continue',
        'gates:continue',
        'prove:continue',
        'proof-report:continue',
        'review:rewind',
        'implement:continue',
        'classify:continue',
        'gates:continue',
        'prove:continue',
        'proof-report:continue',
        'review:continue',
        'open-pr:continue',
        'report:continue',
      ],
    );
    assert.equal(at(rewindsOf(flow.timeline), 0).to, 'implement');
  });

  it('the findings carry the failing criterion with the reviewer\'s evidence', () => {
    const findings = at(rewindsOf(flow.timeline), 0).findings;
    assert.ok(findings.includes('greet() returns the new greeting.'), findings);
    assert.ok(findings.includes('not-met'), findings);
    assert.ok(findings.includes(NOT_MET), findings);
    assert.ok(!findings.includes('The greeting reads naturally.'), 'the human criterion is not a finding');
  });

  it('the implementer receives those findings on the second attempt', () => {
    const calls = flow.agents.callsTo('implement');
    assert.equal(calls.length, 2);
    assert.deepEqual(dataBlocks(at(calls, 0).prompt, 'findings'), []);
    const block = at(dataBlocks(at(calls, 1).prompt, 'findings'), 0);
    assert.ok(block.includes(NOT_MET), block);
    assert.ok(withoutDataBlocks(at(calls, 1).prompt).includes('`review`'));
  });

  it('neither review request contains an implementer summary', () => {
    const calls = flow.agents.callsTo('review');
    assert.equal(calls.length, 2);
    for (const req of calls) {
      assert.ok(!req.prompt.includes('First attempt.'));
      assert.ok(!req.prompt.includes('Second attempt.'));
    }
    assert.ok(at(dataBlocks(at(calls, 1).prompt, 'diff'), 0).includes('checks the exact greeting'), 'the second review sees the new diff');
  });

  it('the rewind count shows in the report, with the verdicts of the passing review', async () => {
    const text = await report(flow);
    assert.match(text, /rewinds[^\n]*\b1\b/i);
    const findings = at(rewindsOf(flow.timeline), 0).findings.split('\n');
    assert.ok(findings.length > 1, 'the findings have more than one line');
    assert.ok(text.includes(at(findings, 0)), 'the first line of the findings is quoted');
    assert.ok(!text.includes('NOT-MET-MARKER'), 'later lines of the findings are not quoted, and the verdicts are those of the passing review');
    assert.ok(text.includes('tests/world.test.js'));
  });
});

describe('rewinds past limits.rewinds abort (spec §4.1)', () => {
  it('a review that keeps failing: the rewind beyond the limit aborts at review with the findings', async () => {
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 1, stepTimeoutMinutes: 1 } });
    const failing = reviewed({ criteria: [{ n: 1, verdict: 'not-met', evidence: 'STILL-NOT-MET' }, at(PASSING_REVIEW.criteria, 1)] });
    const flow = await drive(
      'task-rewind-limit',
      (agents) => {
        agents
          .queue('judge', judged(true)).queue('plan', planned())
          .queue('implement', implementing(GOOD_CHANGE), implementing({}))
          .queue('review', failing, failing);
      },
      { project },
    );

    assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'review');
    assert.match(flow.run.ending.reason, /rewind limit/i);
    assert.ok((flow.run.ending.detail ?? '').includes('STILL-NOT-MET'), 'the abort carries the findings');
    assert.equal(flow.agents.callsTo('implement').length, 2, 'one attempt plus limits.rewinds retries');
    assert.equal(flow.agents.callsTo('review').length, 2);
    assert.equal(rewindsOf(flow.timeline).length, 1);

    assert.equal(flow.task.status, 'blocked');
    const note = lastPost(flow.fx);
    assert.ok(note.includes('FAC-1') && note.includes('review'), note);
    assert.match(note, /rewind limit/i);
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
    assert.equal(existsSync(join(flow.run.runDir ?? '', 'report.md')), false);
    assert.equal(flow.task.evidence, '');
  });

  it('with limits.rewinds 0 the first failed gate aborts at gates', async () => {
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 0, stepTimeoutMinutes: 1 } });
    const flow = await drive(
      'task-rewind-zero',
      (agents) => {
        agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing({ write: { ...GOOD_CHANGE.write, FAIL_BUILD: 'x\n' } }));
      },
      { project },
    );
    assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'gates');
    assert.match(flow.run.ending.reason, /rewind limit/i);
    assert.ok((flow.run.ending.detail ?? '').includes('FAIL_BUILD present'));
    assert.equal(flow.agents.callsTo('implement').length, 1);
    assert.equal(flow.agents.callsTo('review').length, 0);
    assert.equal(flow.task.status, 'blocked');
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
  });
});

describe('red/green in the pipeline (spec §7.3)', () => {
  let flow: Flow;

  before(async () => {
    flow = await drive('task-red-green', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue(
          'implement',
          // The change, with a new test that passes without it.
          implementing({ write: { 'src/greet.js': WORLD_SOURCE, 'tests/world.test.js': VACUOUS_TEST } }, 'First attempt.'),
          // The same change, with a test that needs it.
          implementing({ write: { 'tests/world.test.js': WORLD_TEST } }, 'Second attempt.'),
        )
        .queue('review', reviewed());
    });
  });

  it('a new test that passes without the change passes the gates and is rewound by prove', () => {
    assert.deepEqual(
      flow.timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      [
        'judge:continue',
        'survey:continue',
        'ideation:continue',
        'intent-sign-off:continue',
        'plan:continue',
        'plan-sign-off:continue',
        'sketch:continue',
        'sketch-sign-off:continue',
        'prepare:continue',
        'implement:continue',
        'classify:continue',
        'gates:continue',
        'prove:rewind',
        'implement:continue',
        'classify:continue',
        'gates:continue',
        'prove:continue',
        'proof-report:continue',
        'review:continue',
        'open-pr:continue',
        'report:continue',
      ],
    );
    const rewind = at(rewindsOf(flow.timeline), 0);
    assert.equal(rewind.to, 'implement');
    assert.equal(rewind.findings, 'the new tests pass without the change');
  });

  it('the implementer receives the finding', () => {
    const calls = flow.agents.callsTo('implement');
    assert.equal(calls.length, 2);
    assert.deepEqual(dataBlocks(at(calls, 1).prompt, 'findings'), ['the new tests pass without the change']);
    assert.ok(withoutDataBlocks(at(calls, 1).prompt).includes('`prove`'));
  });

  it('the reviewer is only asked once the proof holds', async () => {
    assert.equal(flow.agents.callsTo('review').length, 1);
    const prove = await (await openRunDir(flow.run.runDir ?? '')).read<ProveArtifact>('prove');
    assert.equal(prove.ran, true);
    assert.notEqual(prove.redExitCode, 0);
    assert.notEqual(prove.redExitCode, null);
  });

  it('the run completes and the report counts the rewind', async () => {
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    const text = await report(flow);
    assert.match(text, /rewinds[^\n]*\b1\b/i);
    assert.ok(text.includes('the new tests pass without the change'));
  });
});

describe('the review rule in the pipeline (spec §7.4)', () => {
  it('a human criterion that is not met and a non-blocking scope finding do not block', async () => {
    const flow = await drive('task-review-human', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue('implement', implementing(GOOD_CHANGE))
        .queue(
          'review',
          reviewed({
            criteria: [at(PASSING_REVIEW.criteria, 0), { n: 2, verdict: 'not-met', evidence: 'src/greet.js', manualSteps: 'Read it aloud.' }],
            scopeFindings: [{ text: 'A harmless extra blank line. NON-BLOCKING-MARKER', blocking: false }],
          }),
        );
    });
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.equal(rewindsOf(flow.timeline).length, 0);
    assert.equal(flow.agents.callsTo('implement').length, 1);
    assert.equal(flow.agents.callsTo('review').length, 1);
  });

  it('a blocking scope finding blocks: rewind to implement with the finding, though every criterion is met', async () => {
    const flow = await drive('task-review-scope', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        .queue('implement', implementing(GOOD_CHANGE), implementing({}))
        .queue('review', reviewed({ scopeFindings: [{ text: 'README.md:1 rewritten without need. BLOCKING-MARKER', blocking: true }] }), reviewed());
    });
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    const rewinds = rewindsOf(flow.timeline);
    assert.equal(rewinds.length, 1);
    assert.equal(at(rewinds, 0).from, 'review');
    assert.equal(at(rewinds, 0).to, 'implement');
    assert.ok(at(rewinds, 0).findings.includes('BLOCKING-MARKER'));
    assert.ok(!at(rewinds, 0).findings.includes('greet() returns the new greeting.'), 'a met criterion is not a finding');
    const second = at(flow.agents.callsTo('implement'), 1);
    assert.ok(at(dataBlocks(second.prompt, 'findings'), 0).includes('BLOCKING-MARKER'));
  });

  it('an inspect criterion the reviewer cannot tell blocks', async () => {
    const criteria = [
      { method: 'inspect' as const, text: 'The greeting names the world.' },
      { method: 'human' as const, text: 'The greeting reads naturally.' },
    ];
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 0, stepTimeoutMinutes: 1 } });
    const flow = await drive(
      'task-review-inspect',
      (agents) => {
        agents
          .queue('judge', judged(true, criteria)).queue('plan', planned())
          .queue('implement', implementing({ write: { 'src/greet.js': WORLD_SOURCE } }))
          .queue(
            'review',
            okResult({
              criteria: [
                { n: 1, verdict: 'cannot-tell', evidence: 'CANNOT-TELL-MARKER' },
                { n: 2, verdict: 'cannot-tell', evidence: '', manualSteps: 'Read it aloud.' },
              ],
              scopeFindings: [],
              summary: 'Unsure.',
            }),
          );
      },
      { project },
    );
    // With no rewind budget the review's rewind is the abort that carries its findings.
    assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'review');
    assert.ok((flow.run.ending.detail ?? '').includes('CANNOT-TELL-MARKER'));
    assert.ok(!(flow.run.ending.detail ?? '').includes('The greeting reads naturally.'));
  });
});

describe('the exit routine runs when a step throws (spec §4.1, §4.3)', () => {
  it('a step that throws after prepare: aborted with "harness error in <step>", task blocked, posted, logged, worktree removed', async () => {
    const seen: { path: string; existed: boolean }[] = [];
    const boom: Step = {
      name: 'boom',
      async run(ctx: RunContext) {
        const path = ctx.workspace?.path ?? '';
        seen.push({ path, existed: path !== '' && existsSync(path) });
        throw new Error('kaboom THROW-MARKER');
      },
    };
    const flow = await drive('task-throw', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()), {
      steps: (steps) => {
        // Right after prepare: the worktree exists.
        steps.splice(steps.findIndex((step) => step.name === 'prepare') + 1, 0, boom);
      },
    });

    assert.equal(flow.run.ending.kind, 'aborted');
    assert.equal(flow.run.ending.step, 'boom');
    assert.equal(flow.run.ending.reason, 'harness error in boom');
    assert.ok((flow.run.ending.detail ?? '').includes('kaboom THROW-MARKER'));
    assert.equal(flow.run.harnessError, true);
    assert.equal(flow.result.harnessError, true);

    assert.equal(flow.run.status, 'blocked');
    assert.equal(flow.task.status, 'blocked');
    const logged = logTexts(flow.task);
    assert.equal(at(logged, logged.length - 1), 'run 1: aborted at boom — harness error in boom', flow.task.log.join('\n'));
    assert.equal(flow.task.log.filter((line) => line.includes('harness error in boom')).length, 1, flow.task.log.join('\n'));
    const note = lastPost(flow.fx);
    assert.ok(note.includes('FAC-1') && note.includes('boom') && note.includes('harness error in boom'), note);
    // The detail of a harness error is the stack trace: its last lines follow the reason as a code block (spec §4.3).
    assert.equal(at(note.split('\n'), 0), 'FAC-1: aborted at boom — harness error in boom');
    assert.equal(at(note.split('\n'), 1), '```');
    assert.ok(note.endsWith('\n```'), note);
    assert.ok(note.includes('kaboom THROW-MARKER'), note);
    assert.deepEqual(await (await openRunDir(flow.run.runDir ?? '')).read('ending'), flow.run.ending);

    assert.equal(at(seen, 0).existed, true, 'prepare had created the worktree');
    assert.equal(normPath(at(seen, 0).path), normPath(worktreeOf(flow.fx)));
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
    assert.deepEqual(flow.agents.order(), ['extract', 'judge', 'plan'], 'no step after the throwing one ran');
  });

  it('an agent runner that throws inside implement is a harness error in implement, with the same exit', async () => {
    const flow = await drive('task-throw-agent', (agents) => {
      agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', () => {
        throw new Error('runner exploded');
      });
    });
    assert.equal(flow.run.ending.kind, 'aborted');
    assert.equal(flow.run.ending.step, 'implement');
    assert.equal(flow.run.ending.reason, 'harness error in implement');
    assert.equal(flow.task.status, 'blocked');
    assert.ok(lastPost(flow.fx).includes('FAC-1') && lastPost(flow.fx).includes('implement'));
    assert.equal(existsSync(worktreeOf(flow.fx)), false);
  });

  it('the exit routine still sets the status, logs and removes the worktree when posting to the thread fails', async () => {
    const fx = await fixture('task-exit-post-fails');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const deaf: Channel = {
      readThread: (thread) => fx.channel.readThread(thread),
      async post() {
        throw new Error('slack is down');
      },
      async postFiles() {
        throw new Error('slack is down');
      },
    };
    const boom: Step = {
      name: 'boom',
      async run() {
        throw new Error('kaboom');
      },
    };
    const deps = { ...pipelineDeps(fx, scriptedAgents()), channel: deaf };
    const result = await createTaskPipeline(deps, [createPrepareStep({ remote: fx.origin }), boom]).run(task.id, THREAD);

    assert.equal(result.ending.step, 'boom');
    assert.equal(result.harnessError, true);
    assert.ok(result.exitErrors.some((line) => line.includes('slack is down')), result.exitErrors.join('\n'));
    const stored = await fx.tasks.read(task.id);
    assert.equal(stored.status, 'blocked');
    assert.ok(stored.log.some((line) => line.includes('harness error in boom')));
    assert.equal(existsSync(worktreePath(fx.home, task.id, 1)), false);
  });

  it('run() does not throw for a task that does not exist: the ending is an aborted harness error', async () => {
    const fx = await fixture('task-unknown');
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents())).run('FAC-99', THREAD);
    assert.equal(result.taskId, 'FAC-99');
    assert.equal(result.ending.kind, 'aborted');
    assert.match(result.ending.reason, /^harness error/);
    assert.equal(result.harnessError, true);
  });
});

describe('ending: suspended (spec §4.1, §10; ROUTE_SPEC §7)', () => {
  it('shows :wrench: at the start and :question: at the exit, and :wrench: again on resume (FAC-36)', async () => {
    const fx = await fixture('task-suspend-reactions');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const signOff: Step = {
      name: 'sign-off',
      async run() {
        return { kind: 'suspend', waitingFor: 'approval' };
      },
    };
    const pipeline = createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [signOff, createPrepareStep({ remote: fx.origin })]);
    await pipeline.run(task.id, THREAD);
    assert.deepEqual(fx.channel.statuses.map((s) => s.status), ['working', 'waiting']);
    await pipeline.run(task.id, THREAD);
    assert.deepEqual(fx.channel.statuses.map((s) => s.status), ['working', 'waiting', 'working', 'waiting']);
  });

  it('a run stopped after the Remove button ends discarded and leaves no stop marker (FAC-54)', async () => {
    const fx = await fixture('task-removed-mid-run');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const removeClicked: Step = {
      name: 'judge',
      async run() {
        await writeStopMarker(fx.home, task.id, { requestedBy: 'U2', request: 'Remove button', at: '2026-01-01T00:00:00Z' });
        await fx.tasks.update(task.id, { status: 'discarded' });
        return { kind: 'continue' };
      },
    };
    const never: Step = {
      name: 'plan',
      async run() {
        throw new Error('must not run');
      },
    };
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [removeClicked, never]).run(task.id, THREAD);
    assert.equal(result.ending.kind, 'stopped');
    assert.equal(result.status, 'discarded');
    assert.equal((await fx.tasks.read(task.id)).status, 'discarded');
    assert.equal(isStopped(fx.home, task.id), false);
  });

  it('a step that throws leaves :bug:; a failing reaction call lands in exitErrors and changes no status (FAC-36)', async () => {
    const fx = await fixture('task-failed-reactions');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const boom: Step = {
      name: 'boom',
      async run() {
        throw new Error('kaboom');
      },
    };
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [boom]).run(task.id, THREAD);
    assert.equal(fx.channel.statuses.at(-1)?.status, 'failed');
    assert.equal(result.status, 'blocked');

    const second = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(second.id, DEFAULT_CRITERIA);
    const deaf: Channel = {
      ...fx.channel,
      async setStatus() {
        throw new Error('reactions are down');
      },
    };
    const again = await createTaskPipeline({ ...pipelineDeps(fx, scriptedAgents()), channel: deaf }, [boom]).run(second.id, THREAD);
    assert.ok(again.exitErrors.some((line) => line.includes('reactions are down')));
    assert.equal(again.status, 'blocked');
  });

  it('sets the task waiting and posts nothing: the step already posted what the run waits for', async () => {
    const fx = await fixture('task-suspend');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const signOff: Step = {
      name: 'sign-off',
      async run() {
        return { kind: 'suspend', waitingFor: 'approval of the plan WAITING-MARKER' };
      },
    };
    // A run suspends only before prepare (ROUTE_SPEC §7).
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [signOff, createPrepareStep({ remote: fx.origin })]).run(task.id, THREAD);

    assert.equal(result.ending.kind, 'suspended');
    assert.equal(result.ending.step, 'sign-off');
    assert.equal(result.status, 'waiting');
    assert.equal(result.harnessError, false, result.exitErrors.join('\n'));
    assert.equal((await fx.tasks.read(task.id)).status, 'waiting');
    assert.equal(fx.channel.posts.length, 0, postTexts(fx).join('\n---\n'));
  });

  it('logs "run 1: suspended at <step> — <what it waits for>", once', async () => {
    const fx = await fixture('task-suspend-log');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    const signOff: Step = {
      name: 'sign-off',
      async run() {
        return { kind: 'suspend', waitingFor: 'approval of the plan WAITING-MARKER' };
      },
    };
    await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [signOff]).run(task.id, THREAD);
    assert.deepEqual(logTexts(await fx.tasks.read(task.id)), ['run 1: suspended at sign-off — approval of the plan WAITING-MARKER']);
  });
});

describe('run directories of one task (spec §6)', () => {
  it('a second run of the same task gets runs/<ID>/2 and its own log line', async () => {
    const fx = await fixture('task-second-run');
    await writeThread(fx, defaultThread());
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    const agents = scriptedAgents().queue('judge', judged(false, [], 'Too vague.'), judged(false, [], 'Still too vague.'));
    const pipeline = createTaskPipeline(pipelineDeps(fx, agents));
    const first = await pipeline.run(task.id, THREAD);
    const second = await pipeline.run(task.id, THREAD);

    assert.equal(normPath(first.runDir ?? ''), normPath(join(fx.home, 'runs', task.id, '1')));
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', task.id, '2')));
    assert.deepEqual(await (await openRunDir(first.runDir ?? '')).read('ending'), first.ending);
    assert.deepEqual(await (await openRunDir(second.runDir ?? '')).read('ending'), second.ending);
    assert.equal(second.ending.reason, 'Still too vague.');
    assert.equal(normPath(at(agents.callsTo('judge'), 1).transcriptPath), normPath(join(fx.home, 'runs', task.id, '2', 'agent-judge.jsonl')));
    // Each run logs its own verdict (judge) and its own ending (exit routine), each once.
    assert.deepEqual(logTexts(await fx.tasks.read(task.id)), [
      'judge: auto no — Too vague.',
      'run 1: stopped at judge',
      'judge: auto no — Still too vague.',
      'run 2: stopped at judge',
    ]);
  });

  it('a second run that ends for the same reason logs that reason again, once per run (spec §4.3)', async () => {
    const fx = await fixture('task-second-run-same-reason');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    const boom: Step = {
      name: 'boom',
      async run() {
        return { kind: 'abort', reason: 'the same reason SAME-REASON-MARKER' };
      },
    };
    const pipeline = createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [boom]);
    await pipeline.run(task.id, THREAD);
    await pipeline.run(task.id, THREAD);
    assert.deepEqual(logTexts(await fx.tasks.read(task.id)), [
      'run 1: aborted at boom — the same reason SAME-REASON-MARKER',
      'run 2: aborted at boom — the same reason SAME-REASON-MARKER',
    ]);
  });
});

describe('reasons are never shortened (spec §4.3)', () => {
  /**
   * Asserts the reason reached the thread whole, on the first line of the task note, and is in
   * exactly one log entry of the task; returns that entry without its timestamp. `detail` says
   * whether the ending carries a detail: its last lines then follow the reason as a code block,
   * otherwise the note is that one line.
   */
  function wholeAndLoggedOnce(flow: Flow, reason: string, marker: string, detail: 'no detail' | 'detail' = 'no detail'): string {
    assert.ok(reason.length > 600, `the reason has ${reason.length} characters`);
    const note = lastPost(flow.fx);
    assert.ok(note.includes('FAC-1'), note);
    assert.ok(note.includes(reason), `the thread message carries the whole reason:\n${note}`);
    assert.ok(note.includes(`${marker}-START`) && note.includes(`${marker}-END`), note);
    assert.ok(!note.includes('…'), note);
    const [head = '', ...below] = note.split('\n');
    assert.ok(head.includes(reason), `the reason is whole on the first line of the note:\n${note}`);
    if (flow.run.ending.kind === 'stopped' && flow.run.ending.step === 'judge') {
      assert.equal(below.length, 1, 'a refusal has one more line: how to go on');
      assert.match(below[0] ?? '', /Mention me here .* "force FAC-1"/);
    } else if (detail === 'no detail') {
      assert.deepEqual(below, [], 'the task note is one line');
    } else {
      assert.equal(below[0], '```', note);
      assert.equal(below[below.length - 1], '```', note);
      assert.ok(below.length >= 3, 'the code block holds at least one line of the detail');
    }

    const lines = flow.task.log.filter((line) => line.includes(reason));
    assert.equal(lines.length, 1, `the whole reason is in exactly one log entry:\n${flow.task.log.join('\n')}`);
    assert.equal(flow.task.log.filter((line) => line.includes(`${marker}-START`)).length, 1, flow.task.log.join('\n'));
    assert.equal(flow.task.log.filter((line) => line.includes(`${marker}-END`)).length, 1, flow.task.log.join('\n'));
    assert.ok(!flow.task.log.join('\n').includes('…'), flow.task.log.join('\n'));
    assert.ok(flow.file.includes(reason), 'the task file holds the whole reason');
    return at(lines, 0).replace(/^\S+ /, '');
  }

  it('judge, auto no: a long reason arrives whole in the thread message and the log, logged by judge only', async () => {
    const reason = longReason('JUDGE-NO');
    const flow = await drive('task-long-judge', (agents) => {
      agents.queue('judge', judged(false, [{ method: 'inspect', text: 'The greeting names the world.' }], reason));
    });
    assert.equal(flow.run.ending.kind, 'stopped');
    assert.equal(flow.run.ending.step, 'judge');
    assert.equal(flow.run.ending.reason, reason);
    assert.equal(flow.task.status, 'triaged');
    assert.equal(flow.task.auto, false);

    assert.equal(wholeAndLoggedOnce(flow, reason, 'JUDGE-NO'), `judge: auto no — ${reason}`);
    assert.deepEqual(logTexts(flow.task), ['filed by extract', `judge: auto no — ${reason}`, 'run 1: stopped at judge']);

    const artifact = await (await openRunDir(flow.run.runDir ?? '')).read<JudgeArtifact>('judge');
    assert.equal(artifact.reason, reason);
    assert.equal(artifact.agent.reason, reason);
  });

  it('judge, auto no: a reason of several paragraphs keeps every sentence, in one log entry', async () => {
    const sentences = longReason('JUDGE-PARAGRAPHS').split('. ').map((sentence, index, all) => (index < all.length - 1 ? `${sentence}.` : sentence));
    assert.equal(sentences.length, 10);
    const flow = await drive('task-long-judge-paragraphs', (agents) => {
      agents.queue('judge', judged(false, [], sentences.join('\n\n')));
    });
    const note = lastPost(flow.fx);
    for (const sentence of sentences) assert.ok(note.includes(sentence), `${sentence}\n---\n${note}`);
    const lines = flow.task.log.filter((line) => line.includes('JUDGE-PARAGRAPHS-START'));
    assert.equal(lines.length, 1, flow.task.log.join('\n'));
    for (const sentence of sentences) assert.ok(at(lines, 0).includes(sentence), `${sentence}\n---\n${at(lines, 0)}`);
    // The task file still parses into the same number of log entries: the reason did not break the Log section.
    assert.equal(flow.task.log.length, 3, flow.task.log.join('\n'));
  });

  for (const step of ['judge', 'implement'] as const) {
    it(`an agent that gives up in ${step}: its long reason arrives whole in the thread message and the log, logged by the exit routine only`, async () => {
      const reason = longReason('GIVE-UP');
      const flow = await drive(`task-long-give-up-${step}`, (agents) => {
        if (step === 'judge') agents.queue('judge', { kind: 'abort', reason });
        else agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason });
      });
      assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
      assert.equal(flow.run.ending.step, step);
      assert.ok(flow.run.ending.reason.includes(reason), flow.run.ending.reason);
      assert.equal(flow.task.status, 'blocked');

      const entry = wholeAndLoggedOnce(flow, reason, 'GIVE-UP');
      assert.equal(entry, `run 1: aborted at ${step} — ${flow.run.ending.reason}`);
      const logged = logTexts(flow.task);
      assert.equal(at(logged, logged.length - 1), entry, 'it is the last entry: the exit routine wrote it');
      assert.ok(lastPost(flow.fx).includes(step), lastPost(flow.fx));
    });
  }

  it('a gate abort (red baseline, spec §7.2): a long reason arrives whole in the thread message and the log, logged by the exit routine only', async () => {
    // The reason of a red baseline is `baseline failed: <command>`; the command carries the long text as arguments it ignores.
    const text = longReason('BASELINE');
    const command = `node noisy.js 3 1 ${text}`;
    const project = fakeProject({ commands: { build: command, test: 'node run-tests.js' } });
    const flow = await drive('task-long-baseline', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()), { project });
    assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'prepare');
    assert.equal(flow.run.ending.reason, `baseline failed: ${command}`);
    assert.equal(flow.task.status, 'blocked');

    const entry = wholeAndLoggedOnce(flow, flow.run.ending.reason, 'BASELINE', 'detail');
    assert.equal(entry, `run 1: aborted at prepare — baseline failed: ${command}`);
    assert.deepEqual(logTexts(flow.task), ['filed by extract', 'judge: auto yes', 'survey', 'plan: round 1', entry]);
    assert.ok(lastPost(flow.fx).includes('prepare'), lastPost(flow.fx));
  });

  it('a step that aborts with a long reason: the same holds for any step of the array', async () => {
    const reason = longReason('ANY-STEP');
    const gate: Step = {
      name: 'license-gate',
      async run() {
        return { kind: 'abort', reason, detail: 'detail that is not the reason DETAIL-MARKER' };
      },
    };
    const flow = await drive('task-long-any-step', () => undefined, {
      steps: (steps) => {
        steps.splice(0, steps.length, gate);
      },
    });
    assert.equal(flow.run.ending.reason, reason);
    assert.equal(wholeAndLoggedOnce(flow, reason, 'ANY-STEP', 'detail'), `run 1: aborted at license-gate — ${reason}`);
    assert.equal(
      lastPost(flow.fx),
      `FAC-1: aborted at license-gate — ${reason}\n\`\`\`\ndetail that is not the reason DETAIL-MARKER\n\`\`\``,
      'the detail follows the reason as a code block',
    );
    assert.ok(!flow.task.log.join('\n').includes('DETAIL-MARKER'), 'the detail is not logged');
  });
});

describe('an abort with a detail: its last 20 lines in the thread message (spec §4.3)', () => {
  const FENCE = '```';

  /** `count` lines `<prefix>-<i>`, joined by newlines. */
  function numbered(count: number, prefix: string, from = 1): string[] {
    return Array.from({ length: count }, (_, index) => `${prefix}-${from + index}`);
  }

  describe('a red baseline with 30 lines of output, through both pipelines', () => {
    const COMMAND = 'node noisy.js 30 1';
    let flow: Flow;

    before(async () => {
      const project = fakeProject({ commands: { build: COMMAND, test: 'node run-tests.js' } });
      flow = await drive('task-abort-detail', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()), { project });
    });

    it('the run aborts at prepare with `baseline failed: <command>`', () => {
      assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
      assert.equal(flow.run.ending.step, 'prepare');
      assert.equal(flow.run.ending.reason, `baseline failed: ${COMMAND}`);
      assert.equal(flow.task.status, 'blocked');
    });

    it('the thread message is the task id, the step and the reason, then the last 20 lines of the detail as a code block', () => {
      assert.equal(
        lastPost(flow.fx),
        [`FAC-1: aborted at prepare — baseline failed: ${COMMAND}`, FENCE, ...numbered(20, 'out', 11), FENCE].join('\n'),
      );
    });

    it('lines of the detail before the last 20 are not in the thread message', () => {
      const note = lastPost(flow.fx).split('\n');
      assert.ok(!note.includes('out-10'), note.join('\n'));
      assert.ok(!note.includes('out-1'), note.join('\n'));
      assert.equal(note.length, 23, 'the reason line, the fence, 20 lines, the fence');
    });

    it('the full detail is in the ending artifact of the run directory', async () => {
      const ending = await (await openRunDir(flow.run.runDir ?? '')).read<RunEnding>('ending');
      assert.deepEqual(ending, flow.run.ending);
      const detail = (ending.detail ?? '').split(/\r?\n/);
      for (const line of numbered(30, 'out')) assert.ok(detail.includes(line), line);
      assert.ok(detail.length > 20, `the detail has ${detail.length} lines`);
      assert.ok(!(ending.detail ?? '').includes(FENCE), 'the artifact holds the detail itself, not the code block');
    });

    it('the log line carries the reason and nothing of the detail', () => {
      const logged = logTexts(flow.task);
      assert.equal(at(logged, logged.length - 1), `run 1: aborted at prepare — baseline failed: ${COMMAND}`);
      assert.ok(!flow.task.log.join('\n').includes('out-30'), flow.task.log.join('\n'));
      assert.ok(!flow.file.includes(FENCE), 'no code block in the task file');
    });
  });

  it('a spent rewind budget: the findings follow the reason as a code block', async () => {
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 0, stepTimeoutMinutes: 1 } });
    const flow = await drive(
      'task-abort-findings',
      (agents) => {
        agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing({ write: { ...GOOD_CHANGE.write, FAIL_BUILD: 'x\n' } }));
      },
      { project },
    );
    assert.equal(flow.run.ending.kind, 'aborted', JSON.stringify(flow.run.ending));
    assert.equal(flow.run.ending.step, 'gates');
    const note = lastPost(flow.fx).split('\n');
    assert.match(at(note, 0), /^FAC-1: aborted at gates — .*rewind limit/i);
    assert.equal(at(note, 1), FENCE);
    assert.equal(at(note, note.length - 1), FENCE);
    assert.ok(note.slice(2, -1).some((line) => line.includes('FAIL_BUILD present')), note.join('\n'));
    assert.ok((flow.run.ending.detail ?? '').includes('FAIL_BUILD present'));
  });

  it('an abort without a detail posts the one line', async () => {
    const flow = await drive('task-abort-no-detail', (agents) => {
      agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason: 'cannot find the greeting' });
    });
    assert.equal(flow.run.ending.detail, undefined);
    assert.equal(lastPost(flow.fx), `FAC-1: aborted at implement — ${flow.run.ending.reason}`);
  });

  describe('taskEndingMessage', () => {
    const aborted = (detail?: string): RunEnding => ({
      kind: 'aborted',
      step: 'gates',
      reason: 'rewind limit reached',
      ...(detail !== undefined ? { detail } : {}),
    });
    const HEAD = 'FAC-7: aborted at gates — rewind limit reached';

    it('a detail of up to 20 lines is in the code block whole', () => {
      const detail = numbered(20, 'line');
      assert.equal(taskEndingMessage('FAC-7', aborted(detail.join('\n'))), [HEAD, FENCE, ...detail, FENCE].join('\n'));
      assert.equal(taskEndingMessage('FAC-7', aborted('one line')), [HEAD, FENCE, 'one line', FENCE].join('\n'));
    });

    it('a longer detail keeps its last 20 lines, in order', () => {
      const detail = numbered(25, 'line');
      assert.equal(taskEndingMessage('FAC-7', aborted(detail.join('\n'))), [HEAD, FENCE, ...numbered(20, 'line', 6), FENCE].join('\n'));
    });

    it('a detail with Windows line endings and a trailing newline gives the same block', () => {
      const detail = numbered(25, 'line');
      assert.equal(taskEndingMessage('FAC-7', aborted(`${detail.join('\r\n')}\r\n`)), [HEAD, FENCE, ...numbered(20, 'line', 6), FENCE].join('\n'));
    });

    it('without a detail, or with a blank one, the message is the one line', () => {
      assert.equal(taskEndingMessage('FAC-7', aborted()), HEAD);
      assert.equal(taskEndingMessage('FAC-7', aborted('')), HEAD);
      assert.equal(taskEndingMessage('FAC-7', aborted(' \n\n  ')), HEAD);
    });

    it('a long reason stays whole above the block', () => {
      const reason = longReason('ABORT-DETAIL');
      const message = taskEndingMessage('FAC-7', { kind: 'aborted', step: 'review', reason, detail: 'criterion 1 not met' }) ?? '';
      assert.equal(message, [`FAC-7: aborted at review — ${reason}`, FENCE, 'criterion 1 not met', FENCE].join('\n'));
    });

    it('a code fence inside the detail cannot close the block: the message has the opening and the closing fence only', () => {
      const message = taskEndingMessage('FAC-7', aborted(['before', '```js', 'const a = 1;', '```', 'after AFTER-MARKER'].join('\n'))) ?? '';
      assert.equal(message.split(FENCE).length - 1, 2, message);
      const lines = message.split('\n');
      assert.equal(at(lines, 1), FENCE);
      assert.equal(at(lines, lines.length - 1), FENCE);
      assert.ok(message.includes('const a = 1;') && message.includes('after AFTER-MARKER'), message);
    });

    it('a refusal of the judge says how to go on; the other endings that are not aborts are one line; a completed run has no message', () => {
      assert.equal(taskEndingMessage('FAC-7', { kind: 'stopped', step: 'judge', reason: 'Too vague.' }), 'FAC-7: filed, not implemented automatically — Too vague.\nMention me here with an answer to have it judged again, or with "force FAC-7" to build it anyway.');
      assert.equal(taskEndingMessage('FAC-7', { kind: 'stopped', step: 'gate', reason: 'Not now.' }), 'FAC-7: filed, not implemented automatically — Not now.');
      assert.ok(!(taskEndingMessage('FAC-7', { kind: 'suspended', step: 'sign-off', reason: 'approval' }) ?? '').includes('\n'));
      assert.equal(taskEndingMessage('FAC-7', { kind: 'completed', step: 'report', reason: 'completed' }), undefined);
    });
  });
});

describe('a flaky baseline command in a full dry-run pipeline (spec §7.2, §7.5)', () => {
  let flow: Flow;
  let counter = '';
  let flaky = '';

  before(async () => {
    // The label is part of the counter file's path, which the gate table shows: it must not hold the word the note is found by.
    flow = await drive(
      'task-baseline-retry',
      (agents) => {
        agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
      },
      {
        project: (fx) => {
          // The counter lives in the fixture root, the parent of the temp repo: outside the clone and every worktree.
          counter = join(fx.root, 'lint-count');
          flaky = countingCommand(counter, 1);
          return fakeProject({ commands: { build: 'node check.js FAIL_BUILD', lint: flaky, test: 'node run-tests.js' } });
        },
      },
    );
  });

  it('the run completes: a command that fails once at the base commit and then passes does not abort it', () => {
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(
      flow.timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      ['judge:continue', 'survey:continue', 'ideation:continue', 'intent-sign-off:continue', 'plan:continue', 'plan-sign-off:continue', 'sketch:continue', 'sketch-sign-off:continue', 'prepare:continue', 'implement:continue', 'classify:continue', 'gates:continue', 'prove:continue', 'proof-report:continue', 'review:continue', 'open-pr:continue', 'report:continue'],
    );
    assert.equal(flow.result.harnessError, false, flow.run.exitErrors.join('\n'));
  });

  it('the command ran twice in the baseline and once as a gate', () => {
    assert.equal(executions(counter), 3);
  });

  it('the baseline artifact records flaky: true for that command only', async () => {
    const baseline = await (await openRunDir(flow.run.runDir ?? '')).read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, true);
    assert.deepEqual(
      baseline.commands.map((command) => `${command.name}:${command.exitCode}:${command.flaky === true ? 'flaky' : 'steady'}`),
      ['build:0:steady', 'lint:0:flaky', 'test:0:steady'],
    );
  });

  it('report.md says the command failed at the base commit and passed when run once more', async () => {
    const text = await report(flow);
    const flakyLines = text.split(/\r?\n/).filter((line) => /flaky/i.test(line));
    assert.deepEqual(flakyLines, [flakyBaselineLine({ name: 'lint', command: flaky })]);
    assert.ok(at(flakyLines, 0).includes(flaky), at(flakyLines, 0));
    assert.ok(text.indexOf(at(flakyLines, 0)) > text.indexOf('## Gates'));
  });

  it('the task ends like any completed dry run, with the report as evidence', () => {
    assert.equal(flow.task.status, 'triaged');
    assert.ok(flow.task.evidence.includes('runs/FAC-1/1/report.md'), flow.task.evidence);
    assert.deepEqual(logTexts(flow.task), ['filed by extract', 'judge: auto yes', 'survey', 'plan: round 1', 'run 1: dry run completed, no pull request']);
  });
});

describe('a change made only of test files in the pipeline (spec §7.3, §7.5)', () => {
  let flow: Flow;

  before(async () => {
    flow = await drive('task-test-only', (agents) => {
      agents
        .queue('judge', judged(true)).queue('plan', planned())
        // A new test that passes at the base commit: with a production change beside it, `prove` would rewind.
        .queue('implement', implementing({ write: { 'tests/coverage.test.js': VACUOUS_TEST } }))
        .queue('review', reviewed({ criteria: [{ n: 1, verdict: 'met', evidence: 'tests/coverage.test.js' }, at(PASSING_REVIEW.criteria, 1)] }));
    });
  });

  it('the run completes without a rewind: prove continues at once', () => {
    assert.equal(flow.run.ending.kind, 'completed', JSON.stringify(flow.run.ending));
    assert.deepEqual(
      flow.timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      ['judge:continue', 'survey:continue', 'ideation:continue', 'intent-sign-off:continue', 'plan:continue', 'plan-sign-off:continue', 'sketch:continue', 'sketch-sign-off:continue', 'prepare:continue', 'implement:continue', 'classify:continue', 'gates:continue', 'prove:continue', 'proof-report:continue', 'review:continue', 'open-pr:continue', 'report:continue'],
    );
    assert.equal(flow.agents.callsTo('implement').length, 1);
  });

  it('the prove artifact records ran: false with reason `test-only change`', async () => {
    const prove = await (await openRunDir(flow.run.runDir ?? '')).read<ProveArtifact>('prove');
    assert.equal(prove.ran, false);
    assert.equal(prove.reason, 'test-only change');
    assert.equal(prove.redExitCode, null);
    assert.equal(existsSync(`${worktreeOf(flow.fx)}-prove`), false);
  });

  it('the review is the check on those tests: the reviewer is asked and sees why there is no proof', () => {
    const calls = flow.agents.callsTo('review');
    assert.equal(calls.length, 1);
    assert.ok(at(dataBlocks(at(calls, 0).prompt, 'prove'), 0).includes('test-only change'));
    assert.ok(at(dataBlocks(at(calls, 0).prompt, 'diff'), 0).includes('tests/coverage.test.js'));
  });

  it('report.md says the proof was not applicable', async () => {
    const text = await report(flow);
    const section = text.slice(text.indexOf('## Red/green proof'), text.indexOf('## Review'));
    assert.match(section, /not applicable/i);
    assert.ok(section.includes(PROOF_NOT_APPLICABLE), section);
    assert.doesNotMatch(section, /\bHolds\b/);
  });
});

describe('each fact is logged once (spec §4.3)', () => {
  it('a judge verdict the harness overrules: judge logs the overrule reason, the exit routine only the ending', async () => {
    // auto: yes with nothing a test or the diff can check cannot stand (spec §7.1).
    const flow = await drive('task-overrule', (agents) => {
      agents.queue('judge', judged(true, [{ method: 'human', text: 'The greeting reads naturally.' }], 'Looks routine. AGENT-REASON-MARKER'));
    });
    assert.equal(flow.run.ending.kind, 'stopped');
    assert.equal(flow.run.ending.step, 'judge');
    const reason = flow.run.ending.reason;
    assert.ok(reason.length > 0 && !reason.includes('AGENT-REASON-MARKER'), reason);
    assert.deepEqual(logTexts(flow.task), ['filed by extract', `judge: auto no — ${reason}`, 'run 1: stopped at judge']);
    assert.ok(lastPost(flow.fx).includes(reason), lastPost(flow.fx));
  });
});

describe('exitLogLine — the exit routine\'s log line (spec §4.3)', () => {
  const REASON = 'the request is too vague EXIT-LINE-MARKER';

  for (const kind of ['stopped', 'aborted', 'suspended'] as const) {
    it(`${kind}: "run <n>: ${kind} at <step>" followed by the reason when no step logged it`, () => {
      assert.equal(exitLogLine('run 3', { kind, step: 'gates', reason: REASON }, false), `run 3: ${kind} at gates — ${REASON}`);
    });

    it(`${kind}: no reason when a step already logged it`, () => {
      assert.equal(exitLogLine('run 3', { kind, step: 'gates', reason: REASON }, true), `run 3: ${kind} at gates`);
    });
  }

  it('the reason is never shortened', () => {
    const reason = longReason('EXIT-LINE');
    assert.equal(exitLogLine('run 1', { kind: 'aborted', step: 'implement', reason }, false), `run 1: aborted at implement — ${reason}`);
  });

  it('the detail of an abort is not part of the line', () => {
    const line = exitLogLine('run 1', { kind: 'aborted', step: 'gates', reason: REASON, detail: 'sixty lines of output DETAIL-MARKER' }, false);
    assert.equal(line, `run 1: aborted at gates — ${REASON}`);
  });

  it('completed with a pull request: the link', () => {
    const url = 'https://github.com/owner/fake/pull/34';
    assert.equal(exitLogLine('run 2', { kind: 'completed', step: 'report', reason: 'completed' }, false, { url }), `run 2: pull request opened — ${url}`);
  });

  it('completed in dry-run: no pull request', () => {
    assert.equal(
      exitLogLine('run 2', { kind: 'completed', step: 'report', reason: 'completed' }, false, { url: null, dryRun: true }),
      'run 2: dry run completed, no pull request',
    );
  });
});

describe('run metrics (spec §4.4)', () => {
  /** Runs one task through `steps` (default the real ones); returns the result, the last post and `metrics.json` when it is a file. */
  async function runSteps(label: string, steps?: Step[], agents: RunContext['agents'] = scriptedAgents()) {
    const fx = await fixture(label);
    await writeThread(fx, defaultThread());
    const { id } = await fx.tasks.create({ title: 'T', type: 'tweak', project: 'fake', source: `slack:C1/${TS1}/${TS1}`, description: 'D', status: 'new' });
    const result = await createTaskPipeline(pipelineDeps(fx, agents), steps).run(id, THREAD);
    const text = await readFile(join(result.runDir ?? '', 'metrics.json'), 'utf8').catch(() => 'null');
    return { result, post: postTexts(fx).at(-1) ?? '', file: JSON.parse(text) as MetricsSnapshot & { type: string; ending: string } };
  }

  /** A fake SDK `query`: each call streams the next list of messages; an Error in it is thrown. */
  function fakeQuery(...streams: unknown[][]): NonNullable<SdkAgentRunnerOptions['query']> {
    return (async function* () {
      for (const message of streams.shift() ?? []) {
        if (message instanceof Error) throw message;
        yield message;
      }
    }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
  }
  const says = (id: string, cached: number, output: number) => ({
    type: 'assistant', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: output } },
  });
  const ends = (structured_output: unknown) => ({
    type: 'result', subtype: 'success', structured_output, total_cost_usd: 0.25,
    modelUsage: { m: { inputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 0, outputTokens: 12 } },
  });

  it('computes per-step values and totals, and words them for the thread', () => {
    let now = 0;
    const metrics = createRunMetrics(() => now);
    const usage = {
      attempt: 1, startTokens: 100, endTokens: 900, tokensIn: 1500, uncachedIn: 500, cacheReadIn: 900, cacheWriteIn: 100, tokensOut: 50, costUsd: 0.5,
      toolCalls: 4, readCalls: 2, resumed: false, readerCalls: 3, readerCostUsd: 0.125,
    };
    const run = (step: string, ms: number): void => {
      metrics.startStep(step);
      now += ms;
      metrics.endStep(step);
    };
    run('implement', 60_000);
    metrics.recordAgent('implement', usage);
    run('gates', 5_000);
    metrics.recordRewind('implement');
    run('implement', 30_000);
    metrics.recordAgent('implement', { ...usage, startTokens: 200, endTokens: 950, costUsd: 0.25 });
    const { steps, totals } = metrics.snapshot();
    const { agentRuns: _runs, ...implement } = at(steps, 0);
    assert.deepEqual(implement, {
      step: 'implement', startedAt: '1970-01-01T00:00:00.000Z', endedAt: '1970-01-01T00:01:35.000Z', durationMs: 90_000, executions: 2,
      retries: 1, startTokens: 100, endTokens: 950, tokensIn: 3000, uncachedIn: 1000, cacheReadIn: 1800, cacheWriteIn: 200, tokensOut: 100, costUsd: 0.75,
      toolCalls: 8, readCalls: 4, readerCalls: 6, readerCostUsd: 0.25,
    });
    assert.deepEqual([totals.durationMs, totals.retries, totals.tokensIn, totals.tokensOut, totals.costUsd], [95_000, 1, 3000, 100, 0.75]);
    const text = '\nRun metrics: 1m 35s, 3,100 tokens (3,000 in, 100 out), approx. $0.75, 1 retry\nSteps: implement 1m 30s (1 retry), gates 5s';
    assert.equal(metricsSummary(metrics), text);
  });

  it('stopped: start and end tokens come from the SDK stream, an invalid output counts as a retry', async () => {
    // The judge schema requires the route (`plan`, FACTORY_SPEC §4.5).
    const valid = ends({ auto: false, reason: 'Too vague.', criteria: [], plan: { sketch: 'none', reason: 'Routine.' }, flow: { name: 'one-shot', reason: 'Simple.' } });
    const query = fakeQuery([says('a', 90, 1), says('b', 190, 5), ends({ nonsense: 1 })], [says('c', 140, 2), says('d', 290, 7), valid]);
    const { result, post, file } = await runSteps('metrics-sdk', undefined, createSdkAgentRunner({ stepTimeoutMs: 60_000, query }));
    assert.equal(result.ending.kind, 'stopped', JSON.stringify(result.ending));
    assert.deepEqual([file.ending, file.type, file.steps.length], ['stopped', 'tweak', 1]);
    const judge = at(file.steps, 0);
    assert.deepEqual([judge.step, judge.retries, judge.startTokens, judge.endTokens], ['judge', 1, 100, 307]);
    assert.deepEqual(judge.agentRuns.map((run) => [run.startTokens, run.endTokens]), [[100, 205], [150, 307]]);
    assert.deepEqual([file.totals.tokensIn, file.totals.tokensOut, file.totals.costUsd], [640, 24, 0.5]);
    assert.match(post, /Run metrics: \d+s, 664 tokens \(640 in, 24 out\), approx\. \$0\.50, 1 retry\nSteps: judge \d+s \(1 retry\)$/);
  });

  it('aborted: an agent run that crashes keeps its tokens, and the cost is a lower bound', async () => {
    const query = fakeQuery([says('a', 90, 1), says('a', 90, 4), new Error('crash')]);
    const { file, post } = await runSteps('metrics-crash', undefined, createSdkAgentRunner({ stepTimeoutMs: 60_000, query }));
    assert.equal(file.ending, 'aborted');
    assert.deepEqual([file.totals.tokensIn, file.totals.tokensOut, file.totals.costComplete], [100, 4, false]);
    assert.match(post, /at least \$0\.00/);
  });

  it('a rewind counts as a retry of the step it goes back to', async () => {
    const results: StepResult[] = [{ kind: 'continue' }, { kind: 'rewind', to: 'implement', findings: 'x' }, { kind: 'continue' }, { kind: 'abort', reason: 'no' }];
    const run = async (): Promise<StepResult> => at(results.splice(0, 1), 0);
    const { file } = await runSteps('metrics-rewind', [{ name: 'implement', run }, { name: 'gates', run }]);
    assert.deepEqual(file.steps.map((s) => [s.step, s.executions, s.retries]), [['implement', 2, 1], ['gates', 2, 0]]);
  });

  it('completed: report posts the metrics; a metrics file that cannot be written does not fail the run', async () => {
    const block: Step = {
      name: 'open-pr',
      async run(ctx) {
        await ctx.run.write('pr', { url: null, dryRun: true });
        await mkdir(join(ctx.run.path, 'metrics.json')); // a directory in the file's place
        return { kind: 'continue' };
      },
    };
    const { result, post, file } = await runSteps('metrics-blocked', [block, reportStep]);
    assert.deepEqual([result.ending.kind, result.harnessError, file], ['completed', false, null]);
    assert.match(post, /dry run[^\n]*\nRun metrics: \d+s, 0 tokens [^\n]*\nSteps: open-pr \d+s$/);
  });
});

describe('waiting, resume and discard in the task pipeline (ROUTE_SPEC §3, §7)', () => {
  const SOURCE = `slack:C0123ABCD/${TS1}/${TS1}`;

  /** A step that records its name in `calls` and returns the next of `results` (the last one repeats). */
  function scripted(name: string, calls: string[], ...results: StepResult[]): Step {
    let n = 0;
    return {
      name,
      async run() {
        calls.push(name);
        const result = results[Math.min(n, results.length - 1)] ?? { kind: 'continue' };
        n += 1;
        return result;
      },
    };
  }

  async function newTask(fx: Fixture, status: Task['status'] = 'new'): Promise<Task> {
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: SOURCE, description: DEFAULT_DESCRIPTION, status });
    return fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
  }

  async function timelineSteps(runDir: string | undefined): Promise<string[]> {
    return (await (await openRunDir(runDir ?? '')).timeline()).map((entry) => entry.step);
  }

  it('the run context carries the task\'s work directory <home>/work/<ID>', async () => {
    const fx = await fixture('task-work-ctx');
    const task = await newTask(fx);
    const seen: (string | undefined)[] = [];
    const look: Step = {
      name: 'look',
      async run(ctx) {
        seen.push(ctx.work?.path);
        return { kind: 'continue' };
      },
    };
    await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [look]).run(task.id, THREAD);
    assert.deepEqual(seen.map((path) => normPath(path ?? '')), [normPath(join(fx.home, 'work', task.id))]);
  });

  it('a suspend writes <home>/work/<ID>/suspended.json; the task is waiting and logs the suspend', async () => {
    const fx = await fixture('task-suspend-file');
    const task = await newTask(fx);
    const calls: string[] = [];
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [
      scripted('judge', calls),
      scripted('sign-off', calls, { kind: 'suspend', waitingFor: 'approval SUSPEND-MARKER', postedAt: '1734251100.000100', round: 1 }),
      scripted('prepare', calls),
    ]).run(task.id, THREAD);

    assert.equal(result.status, 'waiting');
    assert.deepEqual(calls, ['judge', 'sign-off']);
    assert.deepEqual(JSON.parse(await readFile(join(fx.home, 'work', task.id, 'suspended.json'), 'utf8')), {
      step: 'sign-off',
      waitingFor: 'approval SUSPEND-MARKER',
      postedAt: '1734251100.000100',
      round: 1,
    });
    assert.deepEqual(logTexts(await fx.tasks.read(task.id)), ['run 1: suspended at sign-off — approval SUSPEND-MARKER']);
    assert.deepEqual(fx.channel.posts, []);
  });

  it('a suspend after prepare aborts the run "suspend after prepare": the task is blocked, nothing is suspended', async () => {
    const fx = await fixture('task-suspend-after-prepare');
    const task = await newTask(fx);
    const signOff = scripted('sign-off', [], { kind: 'suspend', waitingFor: 'approval LATE-MARKER' });
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [createPrepareStep({ remote: fx.origin }), signOff]).run(task.id, THREAD);

    assert.equal(result.ending.kind, 'aborted');
    assert.equal(result.ending.step, 'sign-off');
    assert.equal(result.ending.reason, 'suspend after prepare');
    assert.equal(result.status, 'blocked');
    assert.equal((await fx.tasks.read(task.id)).status, 'blocked');
    assert.equal(existsSync(join(fx.home, 'work', task.id, 'suspended.json')), false);
    assert.equal(existsSync(worktreePath(fx.home, task.id, 1)), false, 'the exit routine removed the worktree');
    assert.ok(lastPost(fx).startsWith(`${task.id}: aborted at sign-off — suspend after prepare`), lastPost(fx));
  });

  it('a waiting task runs again starting at the suspended step; the steps before it do not run', async () => {
    const fx = await fixture('task-resume');
    const task = await newTask(fx);
    const calls: string[] = [];
    const pipeline = createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [
      scripted('judge', calls),
      scripted('sign-off', calls, { kind: 'suspend', waitingFor: 'approval' }, { kind: 'continue' }),
      scripted('prepare', calls),
      scripted('report', calls),
    ]);

    const first = await pipeline.run(task.id, THREAD);
    assert.equal(first.status, 'waiting');
    const second = await pipeline.run(task.id, THREAD);

    assert.equal(second.ending.kind, 'completed', JSON.stringify(second.ending));
    assert.deepEqual(calls, ['judge', 'sign-off', 'sign-off', 'prepare', 'report']);
    assert.deepEqual(await timelineSteps(second.runDir), ['sign-off', 'prepare', 'report']);
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', task.id, '2')));
    assert.equal(existsSync(join(fx.home, 'work', task.id, 'suspended.json')), false, 'the resumed step did not suspend again');
    assert.notEqual((await fx.tasks.read(task.id)).status, 'waiting');
  });

  it('a waiting task resumes at the step named in its suspended.json', async () => {
    const fx = await fixture('task-resume-file');
    const task = await newTask(fx, 'waiting');
    await writeSuspended(createWorkDir(fx.home, task.id), { step: 'sketch', waitingFor: 'a pick' });
    const calls: string[] = [];
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [
      scripted('judge', calls),
      scripted('sketch', calls),
      scripted('sign-off', calls),
    ]).run(task.id, THREAD);
    assert.equal(result.ending.kind, 'completed');
    assert.deepEqual(calls, ['sketch', 'sign-off']);
    assert.equal(await readSuspended(createWorkDir(fx.home, task.id)), undefined);
  });

  it('a waiting task without suspended.json runs from the first step', async () => {
    const fx = await fixture('task-waiting-no-file');
    const task = await newTask(fx, 'waiting');
    const calls: string[] = [];
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [
      scripted('judge', calls),
      scripted('sign-off', calls),
      scripted('prepare', calls),
    ]).run(task.id, THREAD);
    assert.equal(result.ending.kind, 'completed');
    assert.deepEqual(calls, ['judge', 'sign-off', 'prepare']);
  });

  it('a task that is not waiting runs from the first step, whatever its work directory holds', async () => {
    const fx = await fixture('task-blocked-stale-file');
    const task = await newTask(fx, 'blocked');
    await writeSuspended(createWorkDir(fx.home, task.id), { step: 'sign-off', waitingFor: 'approval' });
    const calls: string[] = [];
    await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [scripted('judge', calls), scripted('sign-off', calls)]).run(task.id, THREAD);
    assert.deepEqual(calls, ['judge', 'sign-off']);
  });

  it('a stop with status discarded sets the task discarded and posts "<ID>: discarded — <reason>"', async () => {
    const fx = await fixture('task-discarded');
    const task = await newTask(fx);
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [
      scripted('sign-off', [], { kind: 'stop', reason: 'the requester\nrejected every option DISCARD-MARKER', status: 'discarded' }),
    ]).run(task.id, THREAD);

    assert.deepEqual(result.ending, { kind: 'stopped', step: 'sign-off', reason: 'the requester\nrejected every option DISCARD-MARKER', status: 'discarded' });
    assert.equal(result.status, 'discarded');
    assert.equal(result.harnessError, false, result.exitErrors.join('\n'));
    assert.equal((await fx.tasks.read(task.id)).status, 'discarded');
    assert.equal(lastPost(fx), `${task.id}: discarded — the requester rejected every option DISCARD-MARKER`);
    assert.deepEqual(logTexts(await fx.tasks.read(task.id)), ['run 1: stopped at sign-off — the requester rejected every option DISCARD-MARKER']);
  });

  it('a stop without a status still sets the task triaged', async () => {
    const fx = await fixture('task-stop-triaged');
    const task = await newTask(fx);
    const result = await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [scripted('sign-off', [], { kind: 'stop', reason: 'not now' })]).run(task.id, THREAD);
    assert.equal(result.status, 'triaged');
    assert.equal(lastPost(fx), `${task.id}: filed, not implemented automatically — not now`);
  });

  it('taskEndingMessage: a suspended run has no message; a discarding stop reads "<ID>: discarded — <reason>"', () => {
    assert.equal(taskEndingMessage('FAC-7', { kind: 'suspended', step: 'sign-off', reason: 'approval' }), undefined);
    assert.equal(
      taskEndingMessage('FAC-7', { kind: 'stopped', step: 'sign-off', reason: 'rejected', status: 'discarded' }),
      'FAC-7: discarded — rejected',
    );
  });
});

describe('unsupervised mode (FACTORY_SPEC §4.5)', () => {
  const signedOffRoute = (): AgentScript => {
    const base = okResult({
      auto: true,
      reason: 'A routine change.',
      criteria: DEFAULT_CRITERIA,
      plan: { sketch: 'options', reason: 'Visible.' },
      flow: { name: 'solution', reason: 'x' },
    });
    return base;
  };

  async function unsupervisedRun(script: (agents: ScriptedAgents) => void, options: { fields?: { unsupervised?: boolean }; run?: { unsupervised?: boolean } } = {}) {
    const fx = await fixture('unsupervised');
    await writeThread(fx, defaultThread());
    const task = await fx.tasks.create({ title: 'T', type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: 'd' });
    if (options.fields !== undefined) await fx.tasks.update(task.id, options.fields);
    const agents = scriptedAgents();
    script(agents);
    const deps = pipelineDeps(fx, agents);
    const channel = recordingChannel(fx.channel);
    const sent = channel.sent;
    const run = await createTaskPipeline({ ...deps, channel }).run(task.id, THREAD, options.run ?? {});
    return { fx, task, run, sent, work: createWorkDir(fx.home, task.id), stored: await fx.tasks.read(task.id) };
  }

  it('skips both sign-offs and runs to the pull request with no wait', async () => {
    const r = await unsupervisedRun(
      (agents) =>
        agents.queue('judge', signedOffRoute()).queue('plan', planned({ needed: true })).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed()),
      { fields: { unsupervised: true } },
    );
    assert.equal(r.run.ending.kind, 'completed', JSON.stringify(r.run.ending));
    assert.equal(r.stored.sketch, 'none');
    assert.equal(r.stored.signoff, true);
    assert.equal(await readSuspended(r.work), undefined);
    assert.equal(r.sent.length, 1, 'only the final report is posted');
    assert.match(r.sent[0]!.text, /dry run/);
    const timeline = await (await openRunDir(r.run.runDir ?? '')).timeline();
    assert.ok(timeline.every((e) => e.result.kind === 'continue'));
  });

  it('TaskRunOptions.unsupervised sets the field before judge and logs it', async () => {
    const r = await unsupervisedRun(
      (agents) =>
        agents.queue('judge', signedOffRoute()).queue('plan', planned({ needed: true })).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed()),
      { run: { unsupervised: true } },
    );
    assert.equal(r.run.ending.kind, 'completed', JSON.stringify(r.run.ending));
    assert.equal(r.stored.unsupervised, true);
    assert.ok(r.stored.log.some((l) => l.includes('run: unsupervised mode set by the caller')));
  });

  it('without it, a due plan sign-off suspends the run', async () => {
    const r = await unsupervisedRun((agents) => agents.queue('judge', signedOffRoute()).queue('plan', planned({ needed: true })));
    assert.equal(r.run.ending.kind, 'suspended', JSON.stringify(r.run.ending));
  });

  it('a judge auto: false stops at judge with the reason', async () => {
    const r = await unsupervisedRun((agents) => agents.queue('judge', judged(false, DEFAULT_CRITERIA, 'REASON-DANGER')), { fields: { unsupervised: true } });
    assert.equal(r.run.ending.kind, 'stopped');
    assert.equal(r.run.ending.step, 'judge');
    assert.match(r.run.ending.reason, /REASON-DANGER/);
  });

  it('a plan stop ends the run and the thread message carries the reason and the mention hint', async () => {
    const base = planned({ needed: true });
    const stopping: AgentScript = async (req) => {
      const out = (await (base as unknown as (r: AnyAgentRequest) => Promise<{ output: object }>)(req));
      return { ...out, output: { ...out.output, stop: { reason: 'Which greeting is meant?' } } } as never;
    };
    const r = await unsupervisedRun((agents) => agents.queue('judge', signedOffRoute()).queue('plan', stopping), { fields: { unsupervised: true } });
    assert.equal(r.run.ending.kind, 'stopped');
    assert.equal(r.run.ending.step, 'plan');
    const message = taskEndingMessage('FAC-1', r.run.ending) ?? '';
    assert.match(message, /^FAC-1: filed, not implemented automatically — Which greeting is meant\?/);
    assert.match(message, /Mention me here with an answer/);
    assert.equal(r.stored.auto, false);
  });
});

describe('intent and ideation in the flows (FAC-39)', () => {
  const route = (flow: 'one-shot' | 'solution', ideation: boolean, intent = 'INTENT-FROM-JUDGE'): AgentScript =>
    okResult({
      auto: true,
      reason: 'A routine change.',
      criteria: DEFAULT_CRITERIA,
      plan: { sketch: 'none', reason: 'No UI.' },
      flow: { name: flow, reason: 'x' },
      ideation: { needed: ideation, reason: 'because' },
      intent,
    });

  async function start(script: (agents: ScriptedAgents) => void) {
    const fx = await fixture('intent-flow');
    await writeThread(fx, defaultThread());
    const task = await fx.tasks.create({ title: 'T', type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: 'DESCRIPTION-ONLY-MARKER' });
    const agents = scriptedAgents();
    script(agents);
    const channel = recordingChannel(fx.channel);
    const pipeline = createTaskPipeline({ ...pipelineDeps(fx, agents), channel });
    return { fx, task, agents, channel, pipeline, work: createWorkDir(fx.home, task.id) };
  }

  it('one-shot lists neither ideation nor intent-sign-off', () => {
    assert.ok(!FLOWS['one-shot'].includes('ideation'));
    assert.ok(!FLOWS['one-shot'].includes('intent-sign-off'));
    assert.deepEqual(FLOWS.solution.slice(0, 5), ['judge', 'survey', 'ideation', 'intent-sign-off', 'plan']);
  });

  it('a one-shot run never calls ideation and has the request intent from judge', async () => {
    const r = await start((agents) => agents.queue('judge', route('one-shot', false, 'ONE-SHOT-PARAPHRASE')).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed()));
    const run = await r.pipeline.run(r.task.id, THREAD, {});
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(r.agents.callsTo('ideation').length, 0);
    assert.match((await r.work.read('intent')) ?? '', /Source: request\n\nONE-SHOT-PARAPHRASE/);
    const report = await readFile(join(r.fx.home, 'runs', r.task.id, '1', 'report.md'), 'utf8');
    assert.match(report, /## Intent\n\nONE-SHOT-PARAPHRASE/);
  });

  it('a solution run with ideation no makes no ideation call and plan gets the intent', async () => {
    const r = await start((agents) =>
      agents.queue('judge', route('solution', false)).queue('plan', planned({ needed: false })).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed()),
    );
    const run = await r.pipeline.run(r.task.id, THREAD, {});
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(r.agents.callsTo('ideation').length, 0);
    const taskBlock = dataBlocks(r.agents.callsTo('plan')[0]!.prompt, 'task')[0] ?? '';
    assert.ok(taskBlock.includes('Intent:\nINTENT-FROM-JUDGE'), taskBlock);
    assert.ok(!taskBlock.includes('DESCRIPTION-ONLY-MARKER'), taskBlock);
  });

  it('a solution run with ideation yes asks, then waits for the intent sign-off; plan runs only after approval', async () => {
    const r = await start((agents) =>
      agents
        .queue('judge', route('solution', true))
        .queue('ideation', okResult({ next: 'ask', message: '1. Who?', note: 'asked' }), okResult({ next: 'intent', message: 'INTERVIEWED-INTENT', note: 'done' }))
        .queue('plan', planned({ needed: true })),
    );
    const first = await r.pipeline.run(r.task.id, THREAD, {});
    assert.equal(first.ending.kind, 'suspended', JSON.stringify(first.ending));
    assert.equal(first.ending.step, 'ideation');
    assert.equal(r.agents.callsTo('plan').length, 0);
    const asked = (await readSuspended(r.work))!;
    await appendThread(r.fx, { ts: tsPlus(asked.postedAt!, 5), user: 'U1', text: 'New signups.' });

    const second = await r.pipeline.run(r.task.id, THREAD, {});
    assert.equal(second.ending.kind, 'suspended', JSON.stringify(second.ending));
    assert.equal(second.ending.step, 'intent-sign-off');
    assert.equal(r.agents.callsTo('plan').length, 0);
    assert.match((await r.work.read('intent')) ?? '', /Source: ideation\n\nINTERVIEWED-INTENT/);

    // The sign-off: a Go click record lets the flow continue to the plan, which gets the interviewed intent.
    const signoff = (await readSuspended(r.work))!;
    await writeSignOffClick(r.work, { step: 'intent-sign-off', postedAt: signoff.postedAt!, decision: 'approve', by: 'U1', at: '2026-12-19T10:00:00Z' });
    const third = await r.pipeline.run(r.task.id, THREAD, {});
    assert.equal(third.ending.kind, 'suspended', JSON.stringify(third.ending));
    assert.equal(third.ending.step, 'plan-sign-off');
    assert.equal(r.agents.callsTo('plan').length, 1);
    assert.ok((dataBlocks(r.agents.callsTo('plan')[0]!.prompt, 'task')[0] ?? '').includes('Intent:\nINTERVIEWED-INTENT'));
  });
});

describe('failure events on the bus (FAC-47)', () => {
  function watched(): { bus: FactoryBus; events: JobFailedEvent[] } {
    const bus = createBus<BusEvents>({ log: () => {} });
    const events: JobFailedEvent[] = [];
    bus.subscribe('job.failed', (e) => void events.push(e));
    return { bus, events };
  }

  it('a failed check ends aborted: one event with cause aborted', async () => {
    const { bus, events } = watched();
    const flow = await drive(
      'bus-aborted',
      (agents) => agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'error', message: 'agent output failed validation twice: x' }),
      { bus },
    );
    assert.equal(events.length, 1);
    const e = at(events, 0);
    assert.equal(e.taskId, 'FAC-1');
    assert.equal(e.project, 'fake');
    assert.equal(e.thread.channel, THREAD.channel);
    assert.equal(e.ending.kind, 'aborted');
    assert.equal(e.cause, 'aborted');
    assert.equal(e.runDir, flow.run.runDir);
    assert.equal(e.status, 'blocked');
  });

  it('a throwing step is an exception', async () => {
    const { bus, events } = watched();
    await drive('bus-exception', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()), {
      bus,
      steps: (steps) => {
        steps.splice(steps.findIndex((step) => step.name === 'prepare') + 1, 0, {
          name: 'boom',
          async run() {
            throw new Error('kaboom');
          },
        });
      },
    });
    assert.deepEqual(events.map((e) => [e.cause, e.harnessError, e.ending.step]), [['exception', true, 'boom']]);
  });

  it('an agent that gives up is an agent-abort', async () => {
    const { bus, events } = watched();
    await drive('bus-agent-abort', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason: 'cannot do this' }), { bus });
    assert.deepEqual(events.map((e) => [e.cause, e.ending.step]), [['agent-abort', 'implement']]);
  });

  it('a refusal by the judge is stopped', async () => {
    const { bus, events } = watched();
    await drive('bus-stopped', (agents) => agents.queue('judge', judged(false, [{ method: 'inspect', text: 'x' }], 'Too vague.')), { bus });
    assert.equal(events.length, 1);
    assert.equal(at(events, 0).cause, 'stopped');
    assert.equal(at(events, 0).ending.kind, 'stopped');
  });

  it('a completed run and a suspended run publish nothing', async () => {
    const { bus, events } = watched();
    await drive('bus-completed', (agents) => agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed()), { bus });
    const fx = await fixture('bus-suspended');
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: `slack:C0123ABCD/${TS1}/${TS1}`, description: DEFAULT_DESCRIPTION });
    await fx.tasks.setAcceptance(task.id, DEFAULT_CRITERIA);
    const wait: Step = { name: 'sign-off', run: async () => ({ kind: 'suspend', waitingFor: 'approval' }) };
    const result = await createTaskPipeline({ ...pipelineDeps(fx, scriptedAgents()), bus }, [wait, createPrepareStep({ remote: fx.origin })]).run(task.id, THREAD);
    assert.equal(result.ending.kind, 'suspended');
    assert.deepEqual(events, []);
  });

  it('a subscriber that throws does not change the run', async () => {
    const bus = createBus<BusEvents>({ log: () => {} });
    bus.subscribe('job.failed', () => {
      throw new Error('subscriber broke');
    });
    const flow = await drive('bus-throwing-subscriber', (agents) => agents.queue('judge', { kind: 'abort', reason: 'no' }), { bus });
    assert.equal(flow.run.ending.kind, 'aborted');
  });
});

describe('escalation — how a worker escalation ends a run (FAC-57)', () => {
  /** A worker script that escalates `times` times, like the SDK runner: an `end` answer ends the call as `escalated`. */
  function escalating(times: number, after: AgentScript): AgentScript {
    return async (req: AnyAgentRequest) => {
      assert.ok(req.escalate, 'a worker request carries escalate');
      for (let i = 0; i < times; i++) {
        const answer = await req.escalate(`stuck ${i + 1}`);
        if (answer.kind === 'end') return { kind: 'escalated', result: answer.result };
      }
      return typeof after === 'function' ? after(req) : after;
    };
  }
  const controllerCall = (outcome: string, reply: string, calls: { tool: string; args: Record<string, unknown> }[] = []): AgentScript =>
    async (req: AnyAgentRequest) => {
      for (const call of calls) await req.tools!.find((t) => t.name === call.tool)!.handler(call.args, {});
      return okResult({ outcome, reply });
    };
  const watch = () => {
    const bus = createBus<BusEvents>({ log: () => {} });
    const events: JobFailedEvent[] = [];
    bus.subscribe('job.failed', (e) => void events.push(e));
    return { bus, events };
  };

  it('a controller abort ends the run aborted, blocks the task and publishes job.failed', async () => {
    const { bus, events } = watch();
    const flow = await drive('esc-abort', (agents) => agents.queue('judge', escalating(1, judged(true))).queue('escalation', controllerCall('abort', 'Not worth doing.')), { bus });
    assert.equal(flow.run.ending.kind, 'aborted');
    assert.equal(flow.run.ending.step, 'judge');
    assert.match(flow.run.ending.reason, /^controller aborted judge: Not worth doing\./);
    assert.equal(flow.task.status, 'blocked');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.cause, 'aborted');
    assert.equal(flow.agents.callsTo('escalation').length, 1);
  });

  it('the third escalation in a step cancels the run as an error without another controller turn', async () => {
    const { bus, events } = watch();
    const flow = await drive(
      'esc-limit',
      (agents) => agents.queue('judge', escalating(5, judged(true))).queue('escalation', controllerCall('continue', 'one'), controllerCall('continue', 'two')),
      { bus },
    );
    assert.equal(flow.run.ending.kind, 'aborted');
    assert.equal(flow.run.ending.reason, 'escalation limit reached (3) at judge');
    assert.equal(flow.task.status, 'blocked');
    assert.equal(flow.agents.callsTo('escalation').length, 2);
    assert.equal(events.length, 1);
  });

  it('PipelineDeps.dispatch starts a blocker the controller files with start: true (FAC-69)', async () => {
    const jobs: string[] = [];
    const flow = await drive(
      'esc-blocker-start',
      (agents) =>
        agents
          .queue('judge', escalating(1, judged(true)))
          .queue('escalation', controllerCall('blocked', 'Needs auth.', [{ tool: 'file_blocker', args: { title: 'Add auth', type: 'feature', description: 'd', start: true, reason: 'routine' } }])),
      { dispatch: (job) => (jobs.push(job.taskId), 'queued') },
    );
    assert.deepEqual(jobs, ['FAC-2']);
    assert.equal((await flow.fx.tasks.read('FAC-2')).auto, true);
    assert.equal(flow.task.status, 'blocked');
  });

  it('a question leaves the task waiting, posts no ending message and publishes no failure', async () => {
    const { bus, events } = watch();
    const flow = await drive('esc-ask', (agents) => agents.queue('judge', escalating(1, judged(true))).queue('escalation', controllerCall('ask', 'Which API do you want?')), { bus });
    assert.equal(flow.run.ending.kind, 'stopped');
    assert.equal(flow.run.ending.status, 'waiting');
    assert.equal(flow.task.status, 'waiting');
    assert.equal(flow.run.status, 'waiting');
    assert.ok(postTexts(flow.fx).some((t) => t.includes('Which API do you want?')));
    assert.ok(!postTexts(flow.fx).some((t) => t.includes('FAC-1: stopped')));
    assert.equal(events.length, 0);
    assert.equal(existsSync(join(flow.fx.home, 'work', 'FAC-1', 'escalation.json')), true);
  });

  it('a relaunch halts the run and starts the next one at the requested step, with the second run as the result', async () => {
    const flow = await drive('esc-relaunch', (agents) =>
      agents
        .queue('judge', escalating(1, judged(true)), judged(false))
        .queue('escalation', controllerCall('relaunch', 'Try again with guidance.', [{ tool: 'resume_task', args: { key: 'FAC-1', step: 'judge', guidance: 'Be careful.' } }])),
    );
    assert.equal(flow.agents.callsTo('judge').length, 2);
    assert.match(flow.run.runDir ?? '', /FAC-1[\\/]2$/);
    assert.equal(flow.run.ending.kind, 'stopped');
    const first = await openRunDir((flow.run.runDir ?? '').replace(/2$/, '1')).then((run) => run.read<RunEnding>('ending'));
    assert.equal(first.kind, 'stopped');
    assert.equal(first.reason, 'halted by the controller to relaunch from judge');
    assert.ok(postTexts(flow.fx).some((t) => t.includes('FAC-1: halted at judge — halted by the controller to relaunch from judge. Relaunching from judge.')));
    assert.ok((flow.task.log.join('\n')).includes('escalation 1 at judge: stuck 1'));
  });

  it('taskEndingMessage: a waiting stop says nothing; a relaunch names the step', () => {
    assert.equal(taskEndingMessage('FAC-1', { kind: 'stopped', step: 'plan', reason: 'waiting for guidance: x', status: 'waiting' }), undefined);
    assert.equal(
      taskEndingMessage('FAC-1', { kind: 'stopped', step: 'plan', reason: 'halted by the controller to relaunch from plan', status: 'blocked' }, { startAt: 'prepare' }),
      'FAC-1: halted at plan — halted by the controller to relaunch from plan. Relaunching from prepare.',
    );
  });
});
