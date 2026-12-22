import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ThreadMessage, ThreadRef } from '../../src/channel/channel.js';
import { worktreePath } from '../../src/git/workspace.js';
import { createThreadRunDir } from '../../src/runs/rundir.js';
import { createFactoryDebugStep, debugMessage, debugStatus, NOT_IN_PROJECT, targetThread } from '../../src/steps/factory-debug.js';
import type { FactoryDebugArtifact } from '../../src/steps/factory-debug.js';
import { taskSource } from '../../src/steps/file.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import type { RunContext, StepResult, TaskStatus } from '../../src/types.js';
import { dataBlocks, factoryConfig, fakeProject, logTexts, makeFixture, okResult, scriptedAgents, THREAD, TS1, TS2, tsPlus, writeThread } from '../fixture.js';
import type { AgentScript, AnyAgentRequest, Fixture } from '../fixture.js';

let fx: Fixture;
const LINKED: ThreadRef = { channel: 'C0CSXFQ7BPG', threadTs: '1797643295.774859' };
const LINK = 'https://x.slack.com/archives/C0CSXFQ7BPG/p1797643295774859';
const MESSAGES: ThreadMessage[] = [
  { ts: TS1, user: 'U1', text: 'The greeting run failed. THREAD-MARKER-31' },
  { ts: TS2, user: 'U2', text: '@bot debug this thread MENTION-MARKER-58' },
];

before(async () => {
  fx = await makeFixture('factory-debug');
  await writeThread(fx, MESSAGES);
  // An earlier thread run of the target thread, and a task filed from it.
  await mkdir(join(fx.home, 'runs', 'threads', TS1), { recursive: true });
  await writeFile(join(fx.home, 'runs', 'threads', TS1, 'factory.json'), '{"commit":"old-sha"}');
  await fx.tasks.create({ title: 'Greet', type: 'tweak', project: 'anthill-factory', source: taskSource(THREAD, TS1), description: 'd' });
});
after(async () => {
  await fx.cleanup();
});

const ANSWER = { diagnosis: 'DIAGNOSIS-TEXT the router picked change', evidence: ['runs/threads/x/router.json', 'src/steps/router.ts:40'], nextSteps: ['NEXT-A'] };
const FIX = { title: 'Route debug requests', type: 'bug' as const, description: 'FIX-DESCRIPTION change the router rule' };

let counter = 0;

/** Runs the step in a fresh thread run named for a new mention ts; records the agent's cwd and whether it existed. */
async function runStep(script: AgentScript | undefined, options: { project?: string; messages?: ThreadMessage[] } = {}) {
  counter += 1;
  const mentionTs = tsPlus(TS2, counter);
  const messages = (options.messages ?? MESSAGES).map((m) => (m.ts === TS2 ? { ...m, ts: mentionTs } : m));
  const run = await createThreadRunDir(fx.home, mentionTs);
  await run.write('factory', { commit: 'cur-sha' });
  await run.write('thread', { messages } as ThreadArtifact);
  const agents = scriptedAgents();
  let cwd: string | undefined;
  let existed = false;
  if (script !== undefined) {
    agents.queue('factory-debug', async (req) => {
      cwd = req.cwd;
      existed = cwd !== undefined && existsSync(cwd);
      return typeof script === 'function' ? script(req) : script;
    });
  }
  const ctx: RunContext = {
    factory: factoryConfig(fx),
    project: fakeProject({ name: options.project ?? 'anthill-factory' }),
    channel: fx.channel,
    thread: THREAD,
    tasks: fx.tasks,
    agents,
    run,
    rewinds: 0,
    mentionTs,
  };
  const posted = fx.channel.posts.length;
  const result: StepResult = await createFactoryDebugStep({ remote: fx.origin }).run(ctx);
  const artifact = (await run.has('factory-debug')) ? await run.read<FactoryDebugArtifact>('factory-debug') : undefined;
  return { ctx, agents, result, artifact, cwd, existed, mentionTs, posts: fx.channel.posts.slice(posted).map((p) => p.text) };
}

describe('factory-debug — target thread (docs/specs/factory-debug.md §4.2)', () => {
  const other = { ts: '1.0', user: 'U', text: `see ${LINK}` };
  it('a link in the mentioning message wins', () => {
    const mention = { ts: '2.0', user: 'U', text: 'debug https://x.slack.com/archives/C1/p1700000000000100' };
    assert.deepEqual(targetThread([other, mention], mention, THREAD), { channel: 'C1', threadTs: '1700000000.000100' });
  });
  it('else the first link in any message of the thread', () => {
    const mention = { ts: '2.0', user: 'U', text: 'debug that' };
    assert.deepEqual(targetThread([other, mention], mention, THREAD), LINKED);
  });
  it('else the current thread', () => {
    const mention = { ts: '2.0', user: 'U', text: 'debug this thread' };
    assert.deepEqual(targetThread([mention], mention, THREAD), THREAD);
  });
});

describe('factory-debug — the step (docs/specs/factory-debug.md §4)', () => {
  it('aborts outside the factory project, with no agent call', async () => {
    const run = await runStep(undefined, { project: 'fake' });
    assert.deepEqual(run.result, { kind: 'abort', reason: NOT_IN_PROJECT });
    assert.equal(run.agents.calls.length, 0);
  });

  it('asks a read-only agent: the git tool, the package as read root, readers and the model on opus', async () => {
    const run = await runStep(okResult(ANSWER));
    const req = run.agents.calls[0] as AnyAgentRequest & { tools?: { name: string }[]; readers?: { model: string }; readRoots?: string[] };
    assert.equal(req.step, 'factory-debug');
    assert.equal(req.access, 'read');
    assert.equal(req.model, 'opus');
    assert.equal(req.readers?.model, 'opus');
    assert.deepEqual(req.tools?.map((t) => t.name), ['git']);
    assert.deepEqual(req.readRoots, [join(run.ctx.run.path, 'debug-package')]);
    assert.ok(run.existed, 'the agent works in an existing worktree');
    assert.match(dataBlocks(req.prompt, 'request').join('\n'), /MENTION-MARKER-58/);
    assert.match(dataBlocks(req.prompt, 'package').join('\n'), /current commit: cur-sha/);
  });

  it('the package holds the target thread\'s earlier runs and tasks, never the current run', async () => {
    const run = await runStep(okResult(ANSWER));
    const pkg = join(run.ctx.run.path, 'debug-package');
    assert.equal(await readFile(join(pkg, 'request.md'), 'utf8'), `${MESSAGES[1]!.text}\n`);
    assert.ok(existsSync(join(pkg, 'data', 'runs', 'threads', TS1, 'factory.json')));
    assert.ok(existsSync(join(pkg, 'data', 'tasks', 'FAC-1.md')));
    assert.equal(existsSync(join(pkg, 'data', 'runs', 'threads', run.mentionTs)), false);
    assert.deepEqual(run.artifact?.commits.find((c) => c.run === `threads/${TS1}`), { run: `threads/${TS1}`, commit: 'old-sha' });
    assert.equal(run.artifact?.commits.some((c) => c.run === `threads/${run.mentionTs}`), false);
    assert.deepEqual(run.artifact?.target, THREAD);
  });

  it('a link in the mention targets that thread', async () => {
    const run = await runStep(okResult(ANSWER), { messages: [MESSAGES[0]!, { ts: TS2, user: 'U2', text: `debug ${LINK}` }] });
    assert.deepEqual(run.artifact?.target, LINKED);
  });

  it('without fix: posts the diagnosis, files no task, the artifact has no taskId', async () => {
    const before = (await fx.tasks.list()).length;
    const run = await runStep(okResult(ANSWER));
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal((await fx.tasks.list()).length, before);
    assert.equal(run.artifact?.taskId, undefined);
    assert.equal(run.artifact?.diagnosis, ANSWER.diagnosis);
    assert.deepEqual(run.posts, [debugMessage(ANSWER)]);
    assert.equal(debugMessage(ANSWER).split('\n\n')[0], 'Status: diagnosis found; no fix proposed; no work underway.');
    assert.equal(
      run.posts[0],
      'Status: diagnosis found; no fix proposed; no work underway.\n\nDiagnosis: DIAGNOSIS-TEXT the router picked change\n\nEvidence:\n- runs/threads/x/router.json\n- src/steps/router.ts:40\n\nNext steps:\n- NEXT-A',
    );
    assert.equal(run.existed, true);
    assert.equal(existsSync(run.cwd!), false, 'worktree removed');
  });

  it('with fix: files one change task carrying the diagnosis; a second run with the same source files none', async () => {
    const run = await runStep(okResult({ ...ANSWER, fix: FIX }));
    assert.deepEqual(run.result, { kind: 'continue' });
    const id = run.artifact?.taskId;
    assert.ok(id !== undefined);
    const task = await fx.tasks.read(id);
    assert.equal(task.title, FIX.title);
    assert.equal(task.type, 'bug');
    assert.equal(task.project, 'anthill-factory');
    assert.equal(task.source, taskSource(THREAD, run.mentionTs));
    assert.equal(
      task.description,
      `${FIX.description}\n\nDiagnosis: ${ANSWER.diagnosis}\n\nEvidence:\n- runs/threads/x/router.json\n- src/steps/router.ts:40\n\nDebugged thread: ${THREAD.channel}/${THREAD.threadTs}`,
    );
    assert.ok(logTexts(task).includes('filed by factory-debug'));
    assert.ok(run.posts[0]!.startsWith(`Status: diagnosis found; fix proposed as ${id}, just filed — queued to run now; the judge decides whether it needs a person's approval (I'll say so in this thread if it does), unless a later message in this thread says otherwise.\n\nDiagnosis: `));
    assert.equal(existsSync(run.cwd!), false, 'worktree removed');

    // The same mention again: the source already has a task.
    counter -= 1;
    const before = (await fx.tasks.list()).length;
    const again = await runStep(okResult({ ...ANSWER, fix: FIX }));
    assert.equal(again.mentionTs, run.mentionTs);
    assert.equal((await fx.tasks.list()).length, before);
    assert.equal(again.artifact?.taskId, undefined);
    assert.equal(again.artifact?.existing, id);
    assert.ok(again.posts[0]!.startsWith(`Status: diagnosis found; fix proposed as ${id} (filed earlier) — not yet triaged or approved, no work underway.\n\nDiagnosis: `));
    assert.doesNotMatch(again.posts[0]!, /already exists/);

    // An in-progress task: the header says it is being worked on.
    await fx.tasks.update(id, { status: 'in-progress' });
    counter -= 1;
    const busy = await runStep(okResult({ ...ANSWER, fix: FIX }));
    assert.ok(busy.posts[0]!.startsWith(`Status: diagnosis found; fix proposed as ${id} (filed earlier) — approved and being worked on.\n\n`));
  });

  it('an empty diagnosis aborts; the worktree is removed', async () => {
    const run = await runStep(okResult({ ...ANSWER, diagnosis: '  ' }));
    assert.equal(run.result.kind, 'abort');
    assert.deepEqual(run.posts, []);
    assert.equal(existsSync(run.cwd!), false);
  });

  it('an agent abort or error ends the step with it; the worktree is removed', async () => {
    const aborted = await runStep({ kind: 'abort', reason: 'package empty' });
    assert.equal(aborted.result.kind, 'abort');
    assert.equal(existsSync(aborted.cwd!), false);
    const failed = await runStep({ kind: 'error', message: 'boom' });
    assert.equal(failed.result.kind, 'abort');
    assert.equal(existsSync(failed.cwd!), false);
  });

  it('a thrown agent call still removes the worktree', async () => {
    const run = await runStep(async () => {
      throw new Error('crash');
    }).catch((err: unknown) => err);
    assert.ok(run instanceof Error);
    // The worktree of the last mention ts is gone.
    assert.equal(existsSync(worktreePath(fx.home, `thread-${tsPlus(TS2, counter)}`, 'base')), false);
  });
});

describe('factory-debug — status header (docs/specs/factory-debug.md §4.9)', () => {
  const head = 'Status: diagnosis found; fix proposed as FAC-9';
  const earlier = (status: TaskStatus, auto?: boolean): string => debugStatus({ id: 'FAC-9', filed: false, status, ...(auto !== undefined ? { auto } : {}) });

  it('no task state: no fix, no work underway', () => {
    assert.equal(debugStatus(), 'Status: diagnosis found; no fix proposed; no work underway.');
  });
  it('just filed', () => {
    const filed = debugStatus({ id: 'FAC-9', filed: true, status: 'new' });
    assert.ok(!filed.includes('no work underway') && !filed.includes('not yet approved'));
    assert.equal(debugStatus({ id: 'FAC-9', filed: true, status: 'new' }), `${head}, just filed — queued to run now; the judge decides whether it needs a person's approval (I'll say so in this thread if it does), unless a later message in this thread says otherwise.`);
  });
  it('maps the status and approval of an existing task', () => {
    assert.equal(earlier('new'), `${head} (filed earlier) — not yet triaged or approved, no work underway.`);
    assert.equal(earlier('triaged', true), `${head} (filed earlier) — approved and queued for execution, work not started.`);
    assert.equal(earlier('triaged', false), `${head} (filed earlier) — triaged, waiting for a person to approve the run, no work underway.`);
    assert.equal(earlier('triaged'), `${head} (filed earlier) — triaged, waiting for a person to approve the run, no work underway.`);
    assert.equal(earlier('in-progress'), `${head} (filed earlier) — approved and being worked on.`);
    assert.equal(earlier('waiting'), `${head} (filed earlier) — paused, waiting for a person in its thread.`);
    assert.equal(earlier('validation'), `${head} (filed earlier) — pull request open, awaiting review.`);
    assert.equal(earlier('done'), `${head} (filed earlier) — done, no work underway.`);
    assert.equal(earlier('blocked'), `${head} (filed earlier) — blocked after a failed run, no work underway.`);
    assert.equal(earlier('discarded'), `${head} (filed earlier) — discarded, no work underway.`);
  });
});
