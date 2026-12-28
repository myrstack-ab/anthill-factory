import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { Channel, ThreadMessage, ThreadRef } from '../src/channel/channel.js';
import type { ConsoleChannel } from '../src/channel/console.js';
import type { ProjectConfig } from '../src/config.js';
import { repoPath } from '../src/git/workspace.js';
import { createTaskPipeline } from '../src/pipeline/task.js';
import type { TaskPipeline, TaskRunResult } from '../src/pipeline/task.js';
import { runRetry } from '../src/retry.js';
import type { RetryDeps } from '../src/retry.js';
import { openRunDir } from '../src/runs/rundir.js';
import { writeStopMarker } from '../src/runs/stop.js';
import { parseTaskSource } from '../src/steps/file.js';
import { createTaskStore } from '../src/tasks/store.js';
import type { TaskStore } from '../src/tasks/store.js';
import type { RunEnding, Task, TaskStatus } from '../src/types.js';
import { createWorkDir, readSuspended, writeSuspended } from '../src/work/workdir.js';
import {
  dataBlocks,
  DEFAULT_DESCRIPTION,
  DEFAULT_TITLE,
  defaultThread,
  factoryConfig,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  implementing,
  judged,
  logTexts,
  makeFixture,
  normPath,
  pipelineDeps,
  planned,
  reviewed,
  scriptedAgents,
  TS1,
  TS2,
  writeThread,
} from './fixture.js';
import type { Fixture, ScriptedAgents } from './fixture.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

// `factory retry <task-id>` (spec §4.3) starts a new run of the task pipeline
// for a task whose status is `blocked` or `triaged`, posting to the task's
// source thread.
//
// The command builds the real agent runner, so a run that starts would call a
// model. Two halves therefore:
//   - what a retry does is tested on `runRetry` (`src/retry.ts`), the function
//     behind the command, with injected dependencies: the scripted agent
//     runner, the console channel, a local "remote";
//   - the command itself is spawned only for cases that end before a run
//     starts (usage and config errors), with a config pointing at a temp home.

const cleanups: (() => Promise<void>)[] = [];

after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected an element at index ${index} (length ${items.length})`);
  return item;
}

// ---- a retry run, through runRetry ----

/** The source of a task filed by `factory run`: the console channel, the thread ts of the thread file. */
const CONSOLE_SOURCE = `slack:console/${TS1}/${TS1}`;
const CONSOLE_THREAD: ThreadRef = { channel: 'console', threadTs: TS1 };

interface RetryRig {
  fx: Fixture;
  agents: ScriptedAgents;
  /** The console channel the runs post to; it reads the fixture's thread file. */
  channel: ConsoleChannel;
  /** The lines that channel printed. */
  out: string[];
  /** The task pipeline the first run of the task goes through. */
  pipeline: TaskPipeline;
  /** What `runRetry` is given. */
  deps: RetryDeps;
  taskId: string;
}

/** A console-source task `FAC-1` with status `new`, a readable thread file and the dependencies of a retry. */
async function retryRig(label: string): Promise<RetryRig> {
  const fx = await makeFixture(label);
  cleanups.push(fx.cleanup);
  await writeThread(fx, defaultThread());
  const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source: CONSOLE_SOURCE, description: DEFAULT_DESCRIPTION });
  const agents = scriptedAgents();
  const pipeline = createTaskPipeline(pipelineDeps(fx, agents));
  const deps: RetryDeps = { factory: factoryConfig(fx), project: fakeProject(), channel: fx.channel, agents, remote: fx.origin, tasks: fx.tasks };
  return { fx, agents, channel: fx.channel, out: fx.out, pipeline, deps, taskId: task.id };
}

/** Run 1 of the task, as the mention that filed it started it: straight through the task pipeline. */
async function firstRun(rig: RetryRig): Promise<TaskRunResult> {
  return rig.pipeline.run(rig.taskId, CONSOLE_THREAD);
}

/** `factory retry <task-id>` without the command line: `runRetry`; the retry is expected to start a run. */
async function retry(rig: RetryRig): Promise<TaskRunResult> {
  const result = await runRetry(rig.taskId, rig.deps);
  assert.equal(result.error, undefined, 'the retry is not refused');
  assert.ok(result.run !== undefined, 'the retry started a run');
  return result.run;
}

/** The messages in the `thread` data block of a judge request. */
function threadOf(req: { prompt: string }): unknown {
  const blocks = dataBlocks(req.prompt, 'thread');
  assert.equal(blocks.length, 1, 'the judge prompt has one thread data block');
  return JSON.parse(at(blocks, 0));
}

describe('factory retry — a new run of a blocked or triaged task (spec §4.3, §6)', () => {
  it('the thread of a console-source task is the console channel and the thread ts of its source', () => {
    assert.deepEqual(parseTaskSource(CONSOLE_SOURCE), { thread: CONSOLE_THREAD, messageTs: TS1 });
  });

  it('a blocked console-source task runs again: run 2, its own run directory and a run-numbered branch', async () => {
    const rig = await retryRig('retry-blocked');
    const { fx, agents, taskId } = rig;
    // Run 1 leaves the task blocked: the implementer gives up.
    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason: 'cannot find the greeting RUN-1-GIVE-UP' });
    const first = await firstRun(rig);
    assert.equal(first.ending.kind, 'aborted', JSON.stringify(first.ending));
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');
    const postsBefore = rig.channel.posts.length;

    // The spec slot run 1 wrote stands: plan does not call its agent again.
    agents.queue('judge', judged(true)).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const second = await retry(rig);

    assert.equal(second.taskId, taskId);
    assert.equal(second.ending.kind, 'completed', JSON.stringify(second.ending));
    assert.equal(second.harnessError, false, second.exitErrors.join('\n'));
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    assert.deepEqual(
      (await (await openRunDir(second.runDir ?? '')).timeline()).map((entry) => entry.step),
      ['judge', 'survey', 'ideation', 'intent-sign-off', 'plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report'],
    );
    assert.ok(existsSync(join(second.runDir ?? '', 'report.md')));
    assert.equal((await (await openRunDir(join(fx.home, 'runs', taskId, '1'))).read<RunEnding>('ending')).kind, 'aborted', 'run 1 keeps its ending');

    const branches = gitOut(repoPath(fx.home, 'fake'), ['branch', '--list', `factory/${taskId}-*`, '--format=%(refname:short)'])
      .split(/\r?\n/)
      .filter((line) => line !== '')
      .sort();
    assert.deepEqual(branches, [`factory/${taskId}-greet-the-whole-world`, `factory/${taskId}-greet-the-whole-world-2`]);

    // The task after the retry: a completed dry run, each run logged once.
    const task = await fx.tasks.read(taskId);
    assert.equal(task.status, 'triaged');
    assert.equal(second.status, 'triaged');
    assert.deepEqual(logTexts(task), [
      'judge: auto yes',
      'survey',
      'plan: round 1',
      'run 1: aborted at implement — implement gave up: cannot find the greeting RUN-1-GIVE-UP',
      'judge: auto yes',
      'run 2: dry run completed, no pull request',
    ]);

    // The replies of the retry go to the task's source thread, on stdout.
    const posts = rig.channel.posts.slice(postsBefore);
    assert.equal(posts.length, 1);
    assert.deepEqual(at(posts, 0).thread, CONSOLE_THREAD);
    assert.ok(at(posts, 0).text.includes(taskId), at(posts, 0).text);
    // The exit routine then prints the status reaction (FAC-36).
    const printed = at(rig.out.filter((line) => line.startsWith('[post ')), 0);
    assert.ok(printed.startsWith(`[post console/${TS1}] ${taskId}: `), printed);
  });

  it('a blocked task whose retry fails again is blocked again, with the new reason posted to its source thread', async () => {
    const rig = await retryRig('retry-blocked-again');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', { kind: 'error', message: 'model unavailable' });
    await firstRun(rig);
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');

    agents.queue('judge', { kind: 'abort', reason: 'the description contradicts itself RETRY-GIVE-UP' });
    const second = await retry(rig);
    assert.equal(second.ending.kind, 'aborted');
    assert.equal(second.ending.step, 'judge');
    assert.equal(second.status, 'blocked');
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    const note = at(rig.channel.posts, rig.channel.posts.length - 1);
    assert.deepEqual(note.thread, CONSOLE_THREAD);
    assert.ok(note.text.includes(taskId) && note.text.includes('judge') && note.text.includes('RETRY-GIVE-UP'), note.text);
    const logged = logTexts(await fx.tasks.read(taskId));
    assert.equal(at(logged, logged.length - 1), 'run 2: aborted at judge — judge gave up: the description contradicts itself RETRY-GIVE-UP');
  });

  it('a triaged task runs again: the judge decides anew in run 2', async () => {
    const rig = await retryRig('retry-triaged');
    const { fx, agents, taskId } = rig;
    // Run 1 leaves the task triaged with auto: no.
    agents.queue('judge', judged(false, [], 'The request does not say which greeting is meant.'));
    const first = await firstRun(rig);
    assert.equal(first.ending.kind, 'stopped');
    const before = await fx.tasks.read(taskId);
    assert.equal(before.status, 'triaged');
    assert.equal(before.auto, false);

    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const second = await retry(rig);

    assert.equal(second.ending.kind, 'completed', JSON.stringify(second.ending));
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    assert.equal(agents.callsTo('judge').length, 2, 'the judge is asked again');
    assert.equal(normPath(at(agents.callsTo('judge'), 1).transcriptPath), normPath(join(fx.home, 'runs', taskId, '2', 'agent-judge.jsonl')));
    const task = await fx.tasks.read(taskId);
    assert.equal(task.auto, true, 'the new verdict replaces the old one');
    assert.ok(task.evidence.includes(`runs/${taskId}/2/report.md`), task.evidence);
    assert.deepEqual(logTexts(task), [
      'judge: auto no — The request does not say which greeting is meant.',
      'run 1: stopped at judge',
      'judge: auto yes',
      'survey',
      'plan: round 1',
      'run 2: dry run completed, no pull request',
    ]);
    const note = at(rig.channel.posts, rig.channel.posts.length - 1);
    assert.deepEqual(note.thread, CONSOLE_THREAD);
    assert.ok(note.text.includes(taskId), note.text);
  });

  it('a triaged task the judge turns down again stays triaged; the reason is posted and logged once for run 2', async () => {
    const rig = await retryRig('retry-triaged-again');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(false, [], 'Too vague.'), judged(false, [], 'Still too vague. RETRY-NO-MARKER'));
    await firstRun(rig);
    const second = await retry(rig);
    assert.equal(second.ending.kind, 'stopped');
    assert.equal(second.status, 'triaged');
    assert.equal(normPath(second.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    const note = at(rig.channel.posts, rig.channel.posts.length - 1);
    assert.ok(note.text.includes(taskId) && note.text.includes('Still too vague. RETRY-NO-MARKER'), note.text);
    const task = await fx.tasks.read(taskId);
    assert.equal(task.log.filter((line) => line.includes('RETRY-NO-MARKER')).length, 1, task.log.join('\n'));
    const logged = logTexts(task);
    assert.equal(at(logged, logged.length - 1), 'run 2: stopped at judge');
  });
});

describe('factory retry — the judge reads the source thread (spec §3)', () => {
  it('the judge of the retry receives the thread as it stands, with a message added after run 1', async () => {
    const rig = await retryRig('retry-thread');
    const { fx, agents } = rig;
    agents.queue('judge', judged(false, [], 'The request does not say which greeting is meant.'));
    await firstRun(rig);
    const answer: ThreadMessage = { ts: TS2, user: 'U1', text: 'The one greet() returns. RETRY-ANSWER-MARKER' };
    await writeThread(fx, [...defaultThread(), answer]);

    agents.queue('judge', judged(false, [], 'Still unclear.'));
    await retry(rig);

    assert.deepEqual(threadOf(at(agents.callsTo('judge'), 0)), defaultThread());
    assert.deepEqual(threadOf(at(agents.callsTo('judge'), 1)), [...defaultThread(), answer]);
  });

  it('a console-source task whose thread file is gone: the judge gets an empty thread and the run goes on', async () => {
    const rig = await retryRig('retry-no-thread');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(false, [], 'The request does not say which greeting is meant.'));
    await firstRun(rig);
    await rm(join(fx.root, 'thread.json'));
    await assert.rejects(fx.channel.readThread(CONSOLE_THREAD), 'the thread cannot be read');

    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const result = await runRetry(taskId, rig.deps);

    assert.equal(result.exitCode, 0, JSON.stringify(result.run?.ending));
    assert.equal(result.run?.ending.kind, 'completed', JSON.stringify(result.run?.ending));
    assert.equal(result.run?.harnessError, false);
    assert.deepEqual(threadOf(at(agents.callsTo('judge'), 1)), []);
    assert.equal((await fx.tasks.read(taskId)).auto, true);
    // The replies still reach the channel it was given.
    const note = at(rig.channel.posts, rig.channel.posts.length - 1);
    assert.deepEqual(note.thread, CONSOLE_THREAD);
    assert.ok(note.text.includes(taskId), note.text);
  });
});

describe('factory retry — a waiting task (ROUTE_SPEC §7)', () => {
  /** The retry rig with `FAC-1` judged (auto: yes, the default criteria) and set `waiting`. */
  async function waitingRig(label: string): Promise<RetryRig> {
    const rig = await retryRig(label);
    await rig.fx.tasks.update(rig.taskId, { status: 'waiting', auto: true });
    await rig.fx.tasks.setAcceptance(rig.taskId, [{ method: 'test', text: 'greet() returns the new greeting.' }]);
    return rig;
  }

  async function timelineSteps(runDir: string | undefined): Promise<string[]> {
    return (await (await openRunDir(runDir ?? '')).timeline()).map((entry) => entry.step);
  }

  it('resumes at the step named in suspended.json: the steps before it do not run, and suspended.json is deleted', async () => {
    const rig = await waitingRig('retry-waiting');
    const { fx, agents, taskId } = rig;
    // The file names prepare so the resumed run visibly skips judge, sketch and sign-off.
    const work = createWorkDir(fx.home, taskId);
    await writeSuspended(work, { step: 'prepare', waitingFor: 'approval' });
    agents.queue('implement', { kind: 'abort', reason: 'cannot find the greeting RESUMED-MARKER' });

    const run = await retry(rig);

    assert.equal(agents.callsTo('judge').length, 0, 'judge did not run');
    assert.deepEqual(agents.order(), ['implement']);
    assert.deepEqual(await timelineSteps(run.runDir), ['prepare', 'implement']);
    assert.equal(run.ending.kind, 'aborted');
    assert.equal(run.ending.step, 'implement');
    assert.equal(normPath(run.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '1')));
    assert.equal(await readSuspended(work), undefined);
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');
  });

  it('without suspended.json the run starts at the first step', async () => {
    const rig = await waitingRig('retry-waiting-no-file');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(false, [], 'Still unclear WAITING-JUDGE-MARKER.'));

    const run = await retry(rig);

    assert.equal(agents.callsTo('judge').length, 1);
    assert.deepEqual(await timelineSteps(run.runDir), ['judge']);
    assert.equal(run.ending.kind, 'stopped');
    assert.equal((await fx.tasks.read(taskId)).status, 'triaged');
  });

  it('runRetry accepts the waiting task: exit code 0, no refusal', async () => {
    const rig = await waitingRig('retry-waiting-exit');
    rig.agents.queue('judge', judged(false, [], 'Not yet.'));
    const result = await runRetry(rig.taskId, rig.deps);
    assert.equal(result.error, undefined);
    assert.equal(result.exitCode, 0);
    assert.ok(result.run !== undefined);
  });
});

describe('runRetry — exit code and output lines, with injected dependencies (spec §4.3)', () => {
  /** A console-source task with the given status in a fresh fixture, and dependencies that fail the test when asked for anything. */
  async function refusedRig(label: string, status: TaskStatus, source = CONSOLE_SOURCE): Promise<{ fx: Fixture; task: Task; deps: RetryDeps; asked: string[] }> {
    const fx = await makeFixture(label);
    cleanups.push(fx.cleanup);
    const task = await fx.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source, description: DEFAULT_DESCRIPTION, status });
    const asked: string[] = [];
    const deps: RetryDeps = {
      factory: factoryConfig(fx),
      project: (name: string): ProjectConfig => {
        asked.push(`project ${name}`);
        return fakeProject();
      },
      channel: (): Channel => {
        asked.push('channel');
        return fx.channel;
      },
      agents: () => {
        asked.push('agents');
        return scriptedAgents();
      },
      remote: fx.origin,
      tasks: fx.tasks,
    };
    return { fx, task, deps, asked };
  }

  /** Nothing ran: no dependency was asked for, the task file is as it was, the home has no run, clone or worktree, nothing was posted. */
  async function assertNothingRan(rig: { fx: Fixture; task: Task; asked: string[] }, fileBefore: string): Promise<void> {
    assert.deepEqual(rig.asked, []);
    assert.equal(await readFile(join(rig.fx.tasks.dir, `${rig.task.id}.md`), 'utf8'), fileBefore);
    for (const dir of ['runs', 'repos', 'worktrees']) assert.equal(existsSync(join(rig.fx.home, dir)), false, `${dir} exists`);
    assert.deepEqual(rig.fx.channel.posts, []);
  }

  it('a blocked task runs again: exit code 0 and one line with the id, the ending, the status and the run directory', async () => {
    const rig = await retryRig('run-retry-blocked');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason: 'cannot find the greeting' });
    await firstRun(rig);
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');

    agents.queue('judge', judged(true)).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const result = await runRetry(taskId, rig.deps);

    assert.equal(result.exitCode, 0);
    assert.equal(result.error, undefined);
    assert.ok(result.run !== undefined);
    assert.equal(result.run.ending.kind, 'completed', JSON.stringify(result.run.ending));
    assert.equal(normPath(result.run.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    assert.deepEqual(result.lines, [`${taskId}: completed [status triaged] ${result.run.runDir ?? ''}`]);
  });

  it('a blocked task that aborts again: still exit code 0, the line names the step and the reason', async () => {
    const rig = await retryRig('run-retry-blocked-again');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', { kind: 'abort', reason: 'cannot find the greeting' });
    await firstRun(rig);

    agents.queue('judge', judged(true)).queue('implement', { kind: 'abort', reason: 'still cannot find it RUN-RETRY-GIVE-UP' });
    const result = await runRetry(taskId, rig.deps);

    assert.equal(result.exitCode, 0, 'an aborted run is a finished run');
    assert.ok(result.run !== undefined);
    assert.equal(result.run.ending.kind, 'aborted');
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');
    assert.deepEqual(result.lines, [
      `${taskId}: aborted at implement — implement gave up: still cannot find it RUN-RETRY-GIVE-UP [status blocked] ${result.run.runDir ?? ''}`,
    ]);
  });

  it('a triaged task runs again: exit code 0, the judge is asked anew, the line carries the new reason', async () => {
    const rig = await retryRig('run-retry-triaged');
    const { fx, agents, taskId } = rig;
    agents.queue('judge', judged(false, [], 'Too vague.'));
    await firstRun(rig);
    const before = await fx.tasks.read(taskId);
    assert.equal(before.status, 'triaged');
    assert.equal(before.auto, false);

    agents.queue('judge', judged(false, [], 'Still too vague. RUN-RETRY-NO'));
    const result = await runRetry(taskId, rig.deps);

    assert.equal(result.exitCode, 0);
    assert.equal(result.error, undefined);
    assert.ok(result.run !== undefined);
    assert.equal(agents.callsTo('judge').length, 2);
    assert.equal(normPath(result.run.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '2')));
    assert.deepEqual(result.lines, [`${taskId}: stopped at judge — Still too vague. RUN-RETRY-NO [status triaged] ${result.run.runDir ?? ''}`]);
  });

  it('a triaged task with auto: yes (a completed dry run) can be retried too', async () => {
    const rig = await retryRig('run-retry-triaged-yes');
    const { fx, agents, taskId } = rig;
    await fx.tasks.update(taskId, { status: 'triaged', auto: true });
    agents.queue('judge', judged(true)).queue('plan', planned()).queue('implement', implementing(GOOD_CHANGE)).queue('review', reviewed());
    const result = await runRetry(taskId, rig.deps);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.run?.ending.kind, 'completed', JSON.stringify(result.run?.ending));
    assert.equal(normPath(result.run?.runDir ?? ''), normPath(join(fx.home, 'runs', taskId, '1')));
  });

  it('the dependency functions get the project name of the task and the thread of its source', async () => {
    const rig = await retryRig('run-retry-functions');
    const { fx, agents, taskId } = rig;
    await fx.tasks.update(taskId, { status: 'blocked' });
    const asked: { project?: string; thread?: ThreadRef; channelProject?: string; agentsProject?: string } = {};
    const project = fakeProject();
    const deps: RetryDeps = {
      factory: factoryConfig(fx),
      project: (name) => {
        asked.project = name;
        return project;
      },
      channel: async (thread, given) => {
        asked.thread = thread;
        asked.channelProject = given.name;
        return fx.channel;
      },
      agents: (given) => {
        asked.agentsProject = given.name;
        return agents;
      },
      remote: fx.origin,
      tasks: fx.tasks,
    };
    agents.queue('judge', judged(false, [], 'Too vague.'));
    const result = await runRetry(taskId, deps);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(asked, { project: 'fake', thread: CONSOLE_THREAD, channelProject: 'fake', agentsProject: 'fake' });
    assert.deepEqual(at(fx.channel.posts, 0).thread, CONSOLE_THREAD);
  });

  it('a harness error in the run: exit code 1, the task line first', async () => {
    const rig = await retryRig('run-retry-harness-error');
    const { fx, agents, taskId } = rig;
    await fx.tasks.update(taskId, { status: 'blocked' });
    // Nothing is queued for the judge: the scripted runner throws, which is a harness error in judge.
    const result = await runRetry(taskId, rig.deps);
    assert.equal(agents.callsTo('judge').length, 1);
    assert.equal(result.exitCode, 1);
    assert.ok(result.run !== undefined);
    assert.equal(result.run.harnessError, true);
    assert.equal(at(result.lines, 0), `${taskId}: aborted at judge — harness error in judge [status blocked] ${result.run.runDir ?? ''}`);
    assert.equal((await fx.tasks.read(taskId)).status, 'blocked');
  });

  for (const status of ['new', 'in-progress', 'validation', 'done', 'discarded'] as const) {
    it(`a task with status ${status} is refused: the usage exit code 2, no line, nothing run`, async () => {
      const rig = await refusedRig(`run-retry-${status}`, status);
      const fileBefore = await readFile(join(rig.fx.tasks.dir, `${rig.task.id}.md`), 'utf8');
      const result = await runRetry(rig.task.id, rig.deps);
      assert.equal(result.exitCode, 2);
      assert.deepEqual(result.lines, []);
      assert.equal(result.error, `retry: ${rig.task.id} has status ${status}; only a blocked, triaged or waiting task can be retried`);
      assert.equal(result.run, undefined);
      await assertNothingRan(rig, fileBefore);
      assert.equal((await rig.fx.tasks.read(rig.task.id)).status, status);
    });
  }

  it('an unknown task id is refused: the usage exit code 2, "task not found", nothing run', async () => {
    const rig = await refusedRig('run-retry-unknown', 'blocked');
    const fileBefore = await readFile(join(rig.fx.tasks.dir, `${rig.task.id}.md`), 'utf8');
    const result = await runRetry('FAC-99', rig.deps);
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.lines, []);
    assert.equal(result.error, 'retry: task not found: FAC-99');
    assert.equal(result.run, undefined);
    await assertNothingRan(rig, fileBefore);
    assert.equal(existsSync(join(rig.fx.tasks.dir, 'FAC-99.md')), false);
  });

  it('a blocked task whose source names no thread is refused: exit code 2, nothing run', async () => {
    const rig = await refusedRig('run-retry-no-source', 'blocked', 'manual');
    const fileBefore = await readFile(join(rig.fx.tasks.dir, `${rig.task.id}.md`), 'utf8');
    const result = await runRetry(rig.task.id, rig.deps);
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.lines, []);
    assert.equal(result.error, `retry: ${rig.task.id} has no source thread (source: manual)`);
    await assertNothingRan(rig, fileBefore);
  });
});

// ---- the command, spawned: only cases that end before a run starts ----

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO_ROOT, 'src', 'cli.ts');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

const FACTORY_YML = `home: ./home
task-prefix: FAC
models:
  extract: no-such-model
  judge: no-such-model
  implement: no-such-model
  review: no-such-model
dry-run: true
`;

const PROJECT_YML = `name: fake
repo: owner/fake
base: main
limits:
  files: 5
  lines: 50
  rewinds: 2
  step-timeout-minutes: 1
`;

interface CliHome {
  /** The directory holding `factory.yml`; the command runs with it as working directory. */
  root: string;
  config: string;
  /** The factory home the config points at. */
  home: string;
  tasks: TaskStore;
}

/** A temp directory with a `factory.yml` whose home is `<root>/home`, and no `.env`. */
async function cliHome(label: string, options: { project?: boolean } = {}): Promise<CliHome> {
  const root = await makeTmpDir(label);
  cleanups.push(() => removeTmpDir(root));
  const config = join(root, 'factory.yml');
  await writeFile(config, FACTORY_YML, 'utf8');
  if (options.project === true) {
    await mkdir(join(root, 'projects'), { recursive: true });
    await writeFile(join(root, 'projects', 'fake.yml'), PROJECT_YML, 'utf8');
  }
  const home = join(root, 'home');
  return { root, config, home, tasks: createTaskStore(home, 'FAC') };
}

async function cliTask(cli: CliHome, status: TaskStatus, source = CONSOLE_SOURCE): Promise<Task> {
  return cli.tasks.create({ title: DEFAULT_TITLE, type: 'tweak', project: 'fake', source, description: DEFAULT_DESCRIPTION, status });
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs `factory <args>` in `cwd`, without Slack tokens, a model key or GitHub App
 * credentials in its environment and with ssh disabled for git: should a case here ever get past
 * its check, the run that follows fails at its first step instead of reaching
 * Slack, GitHub or a model.
 */
function factory(cwd: string, args: string[]): CliResult {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_SSH_COMMAND: 'false', GIT_TERMINAL_PROMPT: '0' };
  const secrets = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_PATH'];
  for (const name of secrets) delete env[name];
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `the command could be started: ${String(result.error)}`);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The `factory: <message>` line of stderr. */
function factoryLine(result: CliResult): string {
  const line = result.stderr.split(/\r?\n/).find((text) => text.startsWith('factory: '));
  assert.ok(line !== undefined, `stderr has a "factory: " line:\n${result.stderr}`);
  return line;
}

/** A usage error: exit code 2, `factory: <message>` then the usage text on stderr, nothing on stdout. */
function assertUsageError(result: CliResult, message: string): void {
  assert.equal(result.code, 2, `exit code\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.equal(factoryLine(result), `factory: ${message}`);
  assert.ok(result.stderr.includes('Usage:'), result.stderr);
  assert.ok(result.stderr.includes('factory retry <task-id>'), result.stderr);
  assert.equal(result.stdout, '');
}

/** No run started: the task file is as it was, and the home has no run directory, clone or worktree. */
async function assertNoRun(cli: CliHome, taskId: string | undefined, fileBefore: string | undefined): Promise<void> {
  for (const dir of ['runs', 'repos', 'worktrees']) assert.equal(existsSync(join(cli.home, dir)), false, `${dir} exists`);
  if (taskId !== undefined) assert.equal(await readFile(join(cli.tasks.dir, `${taskId}.md`), 'utf8'), fileBefore);
}

describe('factory retry — usage errors, exit code 2 (spec §4.3)', () => {
  it('an unknown task id: "task not found", exit code 2, no run', async () => {
    const cli = await cliHome('retry-cli-unknown');
    await cliTask(cli, 'blocked');
    const result = factory(cli.root, ['retry', 'FAC-99', '--config', cli.config]);
    assertUsageError(result, 'retry: task not found: FAC-99');
    await assertNoRun(cli, undefined, undefined);
    assert.equal(existsSync(join(cli.tasks.dir, 'FAC-99.md')), false);
  });

  it('an unknown task id with the default config (./factory.yml of the working directory)', async () => {
    const cli = await cliHome('retry-cli-unknown-default');
    const result = factory(cli.root, ['retry', 'NOPE-999']);
    assertUsageError(result, 'retry: task not found: NOPE-999');
    await assertNoRun(cli, undefined, undefined);
  });

  for (const status of ['new', 'in-progress', 'validation', 'done', 'discarded'] as const) {
    it(`a task with status ${status} cannot be retried: exit code 2, the task untouched, no run`, async () => {
      const cli = await cliHome(`retry-cli-${status}`);
      const task = await cliTask(cli, status);
      const fileBefore = await readFile(join(cli.tasks.dir, `${task.id}.md`), 'utf8');
      const result = factory(cli.root, ['retry', task.id, '--config', cli.config]);
      assertUsageError(result, `retry: ${task.id} has status ${status}; only a blocked, triaged or waiting task can be retried`);
      await assertNoRun(cli, task.id, fileBefore);
      assert.equal((await cli.tasks.read(task.id)).status, status);
    });
  }

  it('no task id: "<task-id> is required"', async () => {
    const cli = await cliHome('retry-cli-no-id');
    const result = factory(cli.root, ['retry', '--config', cli.config]);
    assertUsageError(result, 'retry: <task-id> is required');
    await assertNoRun(cli, undefined, undefined);
  });

  it('a second positional argument is rejected, also when the first names a blocked task', async () => {
    const cli = await cliHome('retry-cli-extra');
    const task = await cliTask(cli, 'blocked');
    const fileBefore = await readFile(join(cli.tasks.dir, `${task.id}.md`), 'utf8');
    const result = factory(cli.root, ['retry', task.id, 'FAC-2', '--config', cli.config]);
    assertUsageError(result, 'retry: unexpected argument: FAC-2');
    await assertNoRun(cli, task.id, fileBefore);
  });

  it('an unknown option is rejected, also when the id names a blocked task', async () => {
    const cli = await cliHome('retry-cli-option');
    const task = await cliTask(cli, 'blocked');
    const fileBefore = await readFile(join(cli.tasks.dir, `${task.id}.md`), 'utf8');
    const result = factory(cli.root, ['retry', task.id, '--no-such-option', '--config', cli.config]);
    assert.equal(result.code, 2, result.stderr);
    assert.ok(factoryLine(result).length > 'factory: '.length, result.stderr);
    assert.ok(result.stderr.includes('Usage:'), result.stderr);
    assert.equal(result.stdout, '');
    await assertNoRun(cli, task.id, fileBefore);
  });

  it('a blocked task whose source names no thread: exit code 2, no run', async () => {
    const cli = await cliHome('retry-cli-no-source');
    const task = await cliTask(cli, 'blocked', 'manual');
    const fileBefore = await readFile(join(cli.tasks.dir, `${task.id}.md`), 'utf8');
    const result = factory(cli.root, ['retry', task.id, '--config', cli.config]);
    assertUsageError(result, `retry: ${task.id} has no source thread (source: manual)`);
    await assertNoRun(cli, task.id, fileBefore);
  });
});

describe('factory retry — config errors, exit code 2', () => {
  it('a config file that does not exist: exit code 2 naming the file, no usage text', async () => {
    const cli = await cliHome('retry-cli-no-config');
    const missing = join(cli.root, 'no-such-factory.yml');
    const result = factory(cli.root, ['retry', 'FAC-1', '--config', missing]);
    assert.equal(result.code, 2, result.stderr);
    assert.ok(factoryLine(result).length > 'factory: '.length, result.stderr);
    assert.ok(result.stderr.includes('no-such-factory.yml'), result.stderr);
    assert.ok(!result.stderr.includes('Usage:'), result.stderr);
    assert.equal(result.stdout, '');
  });

  it('a blocked task from a Slack thread without SLACK_BOT_TOKEN: exit code 2, the task still blocked, no run', async () => {
    const cli = await cliHome('retry-cli-no-token', { project: true });
    const task = await cliTask(cli, 'blocked', `slack:C0123ABCD/${TS1}/${TS1}`);
    const fileBefore = await readFile(join(cli.tasks.dir, `${task.id}.md`), 'utf8');
    assert.equal(existsSync(join(cli.root, '.env')), false);
    const result = factory(cli.root, ['retry', task.id, '--config', cli.config]);
    assert.equal(result.code, 2, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.equal(factoryLine(result), 'factory: SLACK_BOT_TOKEN is not set (environment or .env)');
    assert.ok(!result.stderr.includes('Usage:'), result.stderr);
    assert.equal(result.stdout, '');
    await assertNoRun(cli, task.id, fileBefore);
  });
});

describe('factory — the usage text', () => {
  it('lists the retry command; asking for help exits 0', async () => {
    const cli = await cliHome('retry-cli-help');
    const result = factory(cli.root, ['help']);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes('factory retry <task-id> [--config <factory.yml>] [--dry-run]'), result.stdout);
  });
});

describe('factory retry — a task stopped by a controller request (FAC-28)', () => {
  it('is refused with exit code 2 while stopped.json exists', async () => {
    const rig = await retryRig('retry-stopped');
    await rig.fx.tasks.update(rig.taskId, { status: 'blocked' });
    await writeStopMarker(rig.fx.home, rig.taskId, { requestedBy: 'U1', request: 'stop', at: '2026-01-01T00:00:00Z' });
    const result = await runRetry(rig.taskId, rig.deps);
    assert.equal(result.exitCode, 2);
    assert.match(result.error ?? '', /was stopped by a controller request; resume it with a controller request/);
    assert.equal(result.run, undefined);
  });
});
