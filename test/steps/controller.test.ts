import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeRunState } from '../../src/jobs/state.js';
import type { JobRunState } from '../../src/jobs/state.js';
import { applyFile, buildControllerCall, configRuleText, decisionProblems, flowsText, CONTROLLER_MAX_TURNS, controllerMessage, controllerSchemaFor, controllerStep, createControllerTools, fileTaskTool, SHUTDOWN_QUESTION, startStepFor } from '../../src/steps/controller.js';
import { toolsFor } from '../../src/agents/runner.js';
import { writeFile } from 'node:fs/promises';
import type { ControllerOptions, ControllerSession } from '../../src/steps/controller.js';
import type { Channel, ReadThreadOptions, ThreadRef } from '../../src/channel/channel.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import type { RunContext, SdkTool, Task } from '../../src/types.js';
import { FLOWS } from '../../src/types.js';
import { activeTasks } from '../../src/runs/diagnosis.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { PullRequestStatus, PullRequestStatusReader } from '../../src/git/github.js';
import { readQuestion, readShutdown, writeOrder } from '../../src/work/order.js';
import { controllableKeys } from '../../src/steps/mention.js';
import { createDispatcher } from '../../src/dispatch/dispatcher.js';
import { createWorkDir, readSuspended, writeSuspended } from '../../src/work/workdir.js';
import { stepModel } from '../../src/config.js';
import { fakeProject, openPrBranch, logTexts, makeFixture, newRun, okResult, PR_URL, postTexts, recordingChannel, scriptedAgents, THREAD, TS1 } from '../fixture.js';
import type { Fixture, TaskRunContext } from '../fixture.js';
import type { SessionControl, SessionSummary } from '../../src/session/manager.js';
import { fakeReview } from '../pr-review/fake.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

interface Rig {
  fx: Fixture;
  ctx: TaskRunContext;
  session: ControllerSession;
  call(tool: 'get_task' | 'update_task' | 'resume_task' | 'stop_task' | 'close_task' | 'reopen_task' | 'list_feedback' | 'read_feedback' | 'archive_feedback', args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

async function rig(label: string, keys = ['FAC-1']): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const ctx = await newRun(fx);
  const session: ControllerSession = { keys, requestedBy: 'U9', request: 'the request', updates: [], resumes: new Map(), stops: new Map(), files: [] };
  const tools = createControllerTools(ctx, session);
  return {
    fx,
    ctx,
    session,
    async call(name, args) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, `tool ${name}`);
      const result = (await found.handler(args, {})) as { content: { type: string; text: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
    },
  };
}

async function setup(r: Rig, fields: Parameters<Fixture['tasks']['update']>[1]): Promise<void> {
  await r.fx.tasks.update('FAC-1', fields);
}

const fileOf = (r: Rig): Promise<string> => readFile(join(r.fx.home, 'tasks', 'FAC-1.md'), 'utf8');

/** A decision that completes the fixture's task, which has criteria but no flow and no sketch. */
const WHOLE = { reason: 'The person asked for it.', flow: 'solution', sketch: 'none' };

describe('controller — review_pull_request (FAC-32)', () => {
  it('merges an eligible PR through the gate and refuses a foreign repository', async () => {
    const r = await rig('ctl-review-pr');
    const { gh, calls } = fakeReview();
    const tools = createControllerTools(r.ctx, r.session, { prReview: gh });
    const tool = tools.find((t) => t.name === 'review_pull_request')!;
    const run = async (pr: string) => (await tool.handler({ pr }, {})) as { content: { text: string }[]; isError?: boolean };
    const merged = await run('#7');
    assert.equal(merged.isError, undefined);
    assert.equal(JSON.parse(merged.content[0]!.text).outcome, 'merged');
    assert.deepEqual(calls, ['read', 'approve', 'merge abc']);
    assert.ok(r.session.updates.some((u) => u.includes('merged')));
    const foreign = await run('https://github.com/other/repo/pull/7');
    assert.equal(foreign.isError, true);
    assert.deepEqual(calls, ['read', 'approve', 'merge abc']);
  });
});

describe('controller — get_task (FAC-14)', () => {
  it('returns the filed task, also for a lower-case key', async () => {
    const r = await rig('ctl-get');
    for (const key of ['FAC-1', 'fac-1']) {
      const got = await r.call('get_task', { key });
      assert.equal(got.isError, false);
      const task = JSON.parse(got.text) as { id: string; title: string; status: string; steps: string[]; acceptance: string[] };
      assert.equal(task.id, 'FAC-1');
      assert.equal(task.title, 'Greet the whole world');
      assert.equal(task.status, 'triaged');
      assert.ok(task.steps.includes('plan'));
      assert.equal(task.acceptance.length, 2);
    }
  });

  it('is an error for an unknown key, a malformed key and another project\'s task', async () => {
    const r = await rig('ctl-get-bad');
    const other = await r.fx.tasks.create({ title: 'Other', type: 'bug', project: 'elsewhere', source: 'slack:C0123ABCD/1/1', description: 'd' });
    assert.deepEqual(await r.call('get_task', { key: 'FAC-99' }), { text: 'task not found: FAC-99', isError: true });
    assert.equal((await r.call('get_task', { key: '../tasks/FAC-1' })).isError, true);
    assert.equal((await r.call('get_task', { key: 'XYZ-1' })).isError, true);
    const foreign = await r.call('get_task', { key: other.id });
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /not found/);
  });
});

describe('controller — update_task (FAC-14)', () => {
  it('sets auto and flow; the file parses with every other field unchanged', async () => {
    const r = await rig('ctl-update');
    await setup(r, { auto: false, flow: 'one-shot' });
    const before = await r.fx.tasks.read('FAC-1');
    assert.equal((await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' })).isError, false);
    assert.equal((await r.call('update_task', { key: 'fac-1', field: 'flow', value: 'solution' })).isError, false);
    const after = await r.fx.tasks.read('FAC-1');
    assert.equal(after.auto, true);
    assert.equal(after.flow, 'solution');
    assert.deepEqual({ ...after, auto: before.auto, flow: before.flow, log: before.log }, before);
    assert.deepEqual(r.session.updates, ['FAC-1: auto yes (was no)', 'FAC-1: flow solution (was one-shot)']);
    assert.ok(logTexts(after).includes('controller: auto yes (was no), asked by U9'));
  });

  it('rejects status, invented fields and invented values; the file stays byte-identical', async () => {
    const r = await rig('ctl-update-bad');
    const before = await fileOf(r);
    const attempts = [
      { field: 'status', value: 'done' },
      { field: 'title', value: 'x' },
      { field: 'sketch', value: 'none' },
      { field: '__proto__', value: 'x' },
      { field: 'flow', value: 'turbo' },
      { field: 'auto', value: 'maybe' },
      { field: 'auto', value: 'true' },
    ];
    for (const a of attempts) {
      const result = await r.call('update_task', { key: 'FAC-1', ...a });
      assert.equal(result.isError, true, JSON.stringify(a));
    }
    assert.match((await r.call('update_task', { key: 'FAC-1', field: 'status', value: 'done' })).text, /allowed fields: auto, flow/);
    assert.equal(await fileOf(r), before);
    assert.deepEqual(r.session.updates, []);
  });

  it('an update that changes nothing succeeds and writes nothing', async () => {
    const r = await rig('ctl-update-same');
    await setup(r, { auto: true });
    const before = await fileOf(r);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
    assert.equal(result.isError, false);
    assert.equal(await fileOf(r), before);
  });

  it('rejects a key the message does not name', async () => {
    const r = await rig('ctl-update-key', ['FAC-2']);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
    assert.equal(result.isError, true);
    assert.match(result.text, /not named in the request or its thread/);
  });

  it('accepts an in-progress task whose run died, rejects one whose run is alive', async () => {
    const r = await rig('ctl-crashed');
    await setup(r, { status: 'in-progress' });
    assert.match((await r.call('get_task', { key: 'FAC-1' })).text, /"ended": "crashed"/);
    await r.ctx.run.write('process', { pid: process.ppid });
    const alive = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
    assert.match(alive.text, /run in flight/);
    await r.ctx.run.write('process', { pid: 2 ** 30 });
    assert.equal((await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' })).isError, false);
  });

  it('rejects a task that is in-progress, validation or done', async () => {
    const r = await rig('ctl-update-status');
    await r.ctx.run.write('ending', { kind: 'completed', step: 'report', reason: 'completed' });
    for (const status of ['in-progress', 'validation', 'done'] as const) {
      await setup(r, { status });
      const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
      assert.equal(result.isError, true, status);
      assert.match(result.text, new RegExp(status));
    }
  });

  it('rejects a real change after a resume is recorded', async () => {
    const r = await rig('ctl-update-after');
    await setup(r, { auto: true });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'plan', decision: WHOLE })).isError, false);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'flow', value: 'one-shot' });
    assert.equal(result.isError, true);
    assert.match(result.text, /update before resuming/);
    assert.equal((await r.fx.tasks.read('FAC-1')).flow, undefined);
  });
});

describe('controller — resume_task (FAC-14)', () => {
  it('rejects an unknown step and lists the valid ones', async () => {
    const r = await rig('ctl-resume-unknown');
    await setup(r, { auto: true, flow: 'solution' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'deploy' });
    assert.equal(result.isError, true);
    assert.match(result.text, /valid steps: judge, survey, ideation, intent-sign-off, plan, plan-sign-off/);
    assert.equal(r.session.resumes.size, 0);
  });

  it('rejects plan for a one-shot task', async () => {
    const r = await rig('ctl-resume-oneshot');
    await setup(r, { auto: true, flow: 'one-shot' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'plan' });
    assert.equal(result.isError, true);
    assert.match(result.text, /one-shot/);
  });

  /** The problems a refused call lists; fails when the call was accepted or recorded something. */
  async function refusal(r: Rig, args: Record<string, unknown>): Promise<string> {
    const result = await r.call('resume_task', { key: 'FAC-1', ...args });
    assert.equal(result.isError, true, result.text);
    assert.equal(r.session.resumes.size, 0);
    return result.text;
  }

  it('going past a refusal needs a decision; judge needs none and takes none', async () => {
    const r = await rig('ctl-resume-auto');
    await setup(r, { auto: false, flow: 'solution', sketch: 'none' });
    assert.match(await refusal(r, { step: 'plan' }), /decision is missing: the judge turned this task down/);
    assert.match(await refusal(r, { step: 'judge', decision: WHOLE }), /decision contradicts step judge/);
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge', guidance: 'Limits are higher now.' })).isError, false);
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'plan', decision: { reason: 'The person insists.' } })).isError, false);
    assert.equal(r.session.resumes.get('FAC-1')?.requested, 'plan');
  });

  it('lists everything the judge would have decided that is missing', async () => {
    const r = await rig('ctl-resume-incomplete');
    await setup(r, { auto: false });
    await r.fx.tasks.setAcceptance('FAC-1', []);
    assert.match(await refusal(r, { step: 'plan', decision: { reason: 'x' } }), /decision\.flow is missing/);
    const text = await refusal(r, { step: 'plan', decision: { reason: 'x', flow: 'solution' } });
    assert.match(text, /decision\.sketch is missing/);
    assert.match(text, /decision\.criteria is missing/);
    assert.match(
      await refusal(r, { step: 'plan', decision: { ...WHOLE, criteria: [{ method: 'human', text: 'Looks good.' }] } }),
      /no acceptance criterion can be checked/,
    );
  });

  it('rejects unknown fields, values out of range and empty texts', async () => {
    const r = await rig('ctl-resume-strict');
    await setup(r, { auto: true, flow: 'solution', sketch: 'none' });
    for (const bad of [
      { step: 'judge', guidence: 'typo' },
      { step: 'judge', guidance: '  ' },
      { step: 'judge', overrides: { lines: 1_000_000 } },
      { step: 'judge', overrides: { budget: 3 } },
      { step: 'judge', overrides: { models: { plan: 'gpt' } } },
      { step: 'judge', code: 'maybe' },
      { step: 'plan', decision: { flow: 'solution' } },
      { step: 'plan', decision: { ...WHOLE, auto: true } },
    ]) {
      assert.match(await refusal(r, bad), /nothing recorded/, JSON.stringify(bad));
    }
  });

  it('one-shot contradicts mock-ups and a sign-off unless the decision waives them', async () => {
    const r = await rig('ctl-resume-oneshot-waive');
    await setup(r, { auto: false, sketch: 'options', signoff: true });
    const text = await refusal(r, { step: 'prepare', decision: { reason: 'one-shot it', flow: 'one-shot' } });
    assert.match(text, /sketch is options/);
    assert.match(text, /signoff is yes/);
    const ok = await r.call('resume_task', { key: 'FAC-1', step: 'prepare', decision: { reason: 'one-shot it', flow: 'one-shot', sketch: 'none', signoff: 'no' } });
    assert.equal(ok.isError, false, ok.text);
  });

  it('does not pass over a plan or sign-off that is not there', async () => {
    const r = await rig('ctl-resume-signoff');
    await setup(r, { auto: true, flow: 'solution', sketch: 'single', signoff: true });
    const work = createWorkDir(r.fx.home, 'FAC-1');
    assert.match(await refusal(r, { step: 'prepare' }), /there is no plan yet/);
    await work.write('spec', '# Spec');
    const text = await refusal(r, { step: 'prepare' });
    assert.match(text, /the plan is not approved/);
    assert.match(text, /no mock-ups yet/);
    await work.write('signoff-plan', 'approved');
    await work.write('sketches', 'sketches');
    assert.match(await refusal(r, { step: 'prepare' }), /no mock-up is approved/);
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'sketch-sign-off' })).isError, false);
  });

  it('judge on a task with a plan needs keep or redo', async () => {
    const r = await rig('ctl-resume-keep');
    await setup(r, { auto: true });
    await createWorkDir(r.fx.home, 'FAC-1').write('spec', '# Spec');
    assert.match(await refusal(r, { step: 'judge' }), /say keep or redo/);
    await r.call('resume_task', { key: 'FAC-1', step: 'judge', plan: 'keep' });
    assert.equal(r.session.resumes.get('FAC-1')?.keepResults, true);
    await r.call('resume_task', { key: 'FAC-1', step: 'judge', plan: 'redo' });
    assert.equal(r.session.resumes.get('FAC-1')?.keepResults, false);
  });

  it('does not put a refused request to the judge again without new guidance', async () => {
    const r = await rig('ctl-resume-loop');
    await setup(r, { auto: false });
    await r.ctx.run.write('judge', { auto: false, reason: 'Too big.' });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge' })).isError, false);
    const { order } = r.session.resumes.get('FAC-1')!;
    assert.equal(order.refusal, 'Too big.');
    r.session.resumes.clear();
    await writeOrder(createWorkDir(r.fx.home, 'FAC-1'), order);
    assert.match(await refusal(r, { step: 'judge' }), /already refused this very request/);
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge', guidance: 'Split off the docs.' })).isError, false);
  });

  it('a step after implement needs earlier code; runs start at prepare', async () => {
    const r = await rig('ctl-resume-gates');
    await setup(r, { auto: true, flow: 'one-shot', sketch: 'none' });
    assert.match(await refusal(r, { step: 'gates' }), /no earlier code to run gates on/);
    assert.match(await refusal(r, { step: 'prepare', code: 'continue' }), /no earlier code to continue from/);
    assert.equal(startStepFor('solution', 'gates'), 'prepare');
    assert.equal(startStepFor('solution', 'plan'), 'plan');
    assert.equal(startStepFor('solution', 'prepare'), 'prepare');
    assert.equal(startStepFor('investigate', 'investigate'), 'investigate');
  });

  it('rejects a task filed from another channel', async () => {
    const r = await rig('ctl-resume-channel');
    await setup(r, { auto: true, source: 'slack:C0OTHER99/1.1/1.1' });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'plan' })).isError, true);
  });

  it('mentions an attached spec', async () => {
    const r = await rig('ctl-resume-attach');
    await setup(r, { auto: true });
    const { writeFile } = await import('node:fs/promises');
    const doc = join(r.fx.root, 'spec-doc.md');
    await writeFile(doc, 'spec', 'utf8');
    await createWorkDir(r.fx.home, 'FAC-1').attach('spec', doc);
    assert.match((await r.call('resume_task', { key: 'FAC-1', step: 'plan', decision: WHOLE })).text, /attached spec/);
  });
});

describe('controller — the agent and its message (FAC-14)', () => {
  async function stepRig(label: string): Promise<{ ctx: RunContext; agents: ReturnType<typeof scriptedAgents> }> {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const agents = scriptedAgents();
    ctx.agents = agents;
    ctx.mentionTs = TS1;
    const thread: ThreadArtifact = { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [{ ts: TS1, user: 'U7', text: 'force FAC-1 please' }] };
    await ctx.run.write('thread', thread);
    return { ctx, agents };
  }

  it('runs on read access under <home>/runs with the read roots, 30 turns, no readers and no write tools', async () => {
    const { ctx, agents } = await stepRig('ctl-agent');
    agents.queue('controller', okResult({ outcome: 'done', reply: 'Nothing to do.' }));
    assert.deepEqual(await controllerStep.run(ctx), { kind: 'continue' });
    const request = agents.callsTo('controller')[0]!;
    assert.equal(request.access, 'read');
    assert.equal(request.cwd, join(ctx.factory.home, 'runs'));
    assert.equal(request.maxTurns, CONTROLLER_MAX_TURNS);
    assert.equal(CONTROLLER_MAX_TURNS, 30);
    assert.equal(request.readers, undefined);
    assert.equal(request.writeRoots, undefined);
    for (const root of request.readRoots ?? []) assert.ok(existsSync(root) && !/repos|worktrees/.test(root), root);
    for (const name of ['Write', 'Edit', 'Bash', 'NotebookEdit']) assert.ok(!toolsFor(request.access).includes(name), name);
    assert.deepEqual(
      (request.tools as SdkTool[]).map((t) => t.name),
      ['get_task', 'list_tasks', 'list_runs', 'read_run', 'read_task_log', 'read_slack_thread', 'read_github_issue', 'list_feedback', 'read_feedback', 'archive_feedback', 'update_task', 'resume_task', 'stop_task', 'close_task', 'reopen_task', 'import_github_issue', 'review_pull_request', 'shutdown_factory', 'list_sessions', 'terminate_session', 'resume_job_run', 'file_task', 'onboard_project', 'github'],
    );
    assert.deepEqual(await ctx.run.read('controller'), { outcome: 'done', reply: 'Nothing to do.', filed: [], updates: [], resumes: [], stops: [], costUsd: 0.01 });
  });

  it('the model is sonnet by default, and the call carries the thread tasks', async () => {
    const { ctx } = await stepRig('ctl-agent-model');
    const call = await buildControllerCall(ctx, { keys: [], requestedBy: 'U', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] }, { message: {}, thread: [], question: undefined, keys: [], sourceTs: TS1 });
    assert.ok('tasks' in call.vars);
    assert.equal(stepModel(ctx.factory, 'controller'), 'sonnet');
  });

  it('then sets ctx.requestType; without it the type is controller; ask ignores then', async () => {
    const a = await stepRig('ctl-then');
    a.agents.queue('controller', okResult({ outcome: 'done', reply: 'On it.', then: 'question' }));
    await controllerStep.run(a.ctx);
    assert.equal(a.ctx.requestType, 'question');
    assert.equal((await a.ctx.run.read<{ then?: string }>('controller')).then, 'question');
    const b = await stepRig('ctl-then-none');
    b.agents.queue('controller', okResult({ outcome: 'done', reply: 'Fine.' }));
    await controllerStep.run(b.ctx);
    assert.equal(b.ctx.requestType, 'controller');
    const c = await stepRig('ctl-then-ask');
    c.agents.queue('controller', okResult({ outcome: 'ask', reply: 'Which?', then: 'question' }));
    await controllerStep.run(c.ctx);
    assert.equal(c.ctx.requestType, 'controller');
    assert.equal((await c.ctx.run.read<{ then?: string }>('controller')).then, undefined);
  });

  it('the schema accepts the follow-ons of the project kind and not controller', () => {
    assert.equal(controllerSchemaFor(true).safeParse({ outcome: 'done', reply: 'r', then: 'debug' }).success, true);
    assert.equal(controllerSchemaFor(false).safeParse({ outcome: 'done', reply: 'r', then: 'debug' }).success, false);
    assert.equal(controllerSchemaFor(false).safeParse({ outcome: 'done', reply: 'r', then: 'product-debug' }).success, true);
    assert.equal(controllerSchemaFor(true).safeParse({ outcome: 'done', reply: 'r', then: 'product-debug' }).success, false);
    assert.equal(controllerSchemaFor(true).safeParse({ outcome: 'done', reply: 'r', then: 'controller' }).success, false);
  });

  it('a trigger-rule workflow and an empty thread skip the agent', async () => {
    const a = await stepRig('ctl-skip');
    a.ctx.workflow = 'product-debug';
    assert.deepEqual(await controllerStep.run(a.ctx), { kind: 'continue' });
    assert.equal(a.ctx.requestType, 'product-debug');
    assert.deepEqual(await a.ctx.run.read('controller'), { outcome: 'done', reply: 'trigger rule', then: 'product-debug', filed: [], updates: [], resumes: [], stops: [], costUsd: 0 });
    assert.equal(a.agents.calls.length, 0);
    const b = await stepRig('ctl-skip-empty');
    await b.ctx.run.write('thread', { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [] });
    await controllerStep.run(b.ctx);
    assert.equal(b.ctx.requestType, 'change');
    assert.equal((await b.ctx.run.read<{ reply: string }>('controller')).reply, 'empty thread');
  });

  it('file_task tasks, also with after, start new with auto undecided (FAC-69)', async () => {
    const { ctx, agents } = await stepRig('ctl-file-after');
    agents.queue('controller', async (req) => {
      const file = (req.tools as SdkTool[]).find((t) => t.name === 'file_task')!;
      await file.handler({ title: 'First', type: 'bug', description: 'd' }, {});
      await file.handler({ title: 'Second', type: 'bug', description: 'd', after: [0] }, {});
      return okResult({ reply: 'filed', requestType: 'change' });
    });
    await controllerStep.run(ctx);
    const tasks = (await ctx.tasks.list()).filter((t) => t.title === 'First' || t.title === 'Second');
    assert.equal(tasks.length, 2);
    for (const t of tasks) {
      assert.equal(t.status, 'new');
      assert.equal(t.auto, undefined);
    }
  });

  it('an agent that ends with error_max_turns aborts the step and applies nothing recorded', async () => {
    const { ctx, agents } = await stepRig('ctl-max-turns');
    agents.queue('controller', async (req) => {
      await (req.tools as SdkTool[]).find((t) => t.name === 'file_task')!.handler({ title: 'T', type: 'bug', description: 'd' }, {});
      return { kind: 'error', message: 'agent run ended with error_max_turns' };
    });
    const result = await controllerStep.run(ctx);
    assert.equal(result.kind, 'abort');
    assert.equal((await ctx.tasks.list()).length, 1, 'nothing filed');
    assert.equal(await ctx.run.has('controller'), false);
  });

  it('the prompt sends application-code questions to then: question and states the entry-point role', async () => {
    const text = await readFile(join(process.cwd(), 'src', 'prompts', 'controller.md'), 'utf8');
    assert.match(text, /single entry point and control plane/);
    assert.match(text, /`then: question`: the request asks about the project's application code/);
    assert.match(text, /file_task/);
    assert.doesNotMatch(text, /router/i);
  });

  it('an agent abort drops recorded resumes and names the changes already made', async () => {
    const { ctx, agents } = await stepRig('ctl-agent-abort');
    agents.queue('controller', async (req) => {
      const tools = req.tools as SdkTool[];
      await tools.find((t) => t.name === 'update_task')!.handler({ key: 'FAC-1', field: 'auto', value: 'yes' }, {});
      return { kind: 'abort', reason: 'cannot do it' };
    });
    const result = await controllerStep.run(ctx);
    assert.equal(result.kind, 'abort');
    assert.match((result as { reason: string }).reason, /changes already made: FAC-1: auto yes \(was undecided\)/);
    assert.equal(await ctx.run.has('controller'), false);
  });

  it('controllerMessage lists the reply, the changes and each run, and where replies go', () => {
    const text = controllerMessage(
      {
        outcome: 'done',
        reply: 'Forcing it.',
        updates: ['FAC-1: auto yes (was no)'],
        resumes: [
          {
            taskId: 'FAC-1',
            requested: 'gates',
            startAt: 'prepare',
            keepResults: false,
            decision: { reason: 'They insist.', flow: 'one-shot', signoff: 'no' },
            order: {
              from: 'gates',
              requestedBy: 'U1',
              request: 'x',
              guidance: 'Skip the docs.',
              overrides: { lines: 800, models: { review: 'opus' } },
              continueFrom: { run: 2, branch: 'b' },
            },
            thread: { channel: 'C1', threadTs: '9.9' },
          },
        ],
        costUsd: 0,
      },
      { channel: 'C1', threadTs: '1.1' },
    );
    assert.match(text, /^Forcing it\./);
    assert.match(text, /- Changed FAC-1: auto yes \(was no\)/);
    assert.match(text, /- Resuming FAC-1 from gates/);
    assert.match(text, /Without the judge: flow one-shot, signoff no, They insist\./);
    assert.match(text, /Guidance: Skip the docs\./);
    assert.match(text, /For this task: lines 800, review model opus/);
    assert.match(text, /Continues from the code of run 2/);
    assert.match(text, /Replies will appear in its own thread \(9\.9\)/);
  });
});

describe('controller — resume_task on a task in validation (FAC-24)', () => {
  /** A shipped task: status validation, flow solution, an open pull request unless `withPr` is false. */
  async function shipped(label: string, withPr = true): Promise<Rig> {
    const r = await rig(label);
    await setup(r, { status: 'validation', auto: true, flow: 'solution', sketch: 'none' });
    if (withPr) await openPrBranch(r.fx, r.ctx.task, { write: { 'NEW.md': 'x\n' } });
    return r;
  }

  it('resumes at revise with decision.flow revision, starting at pr-checkout', async () => {
    const r = await shipped('ctl-val-revise');
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'revise', guidance: 'fix the merge conflicts', decision: { reason: 'Conflicts on the PR.', flow: 'revision' } });
    assert.equal(result.isError, false, result.text);
    const resume = r.session.resumes.get('FAC-1');
    assert.equal(resume?.startAt, 'pr-checkout');
    assert.equal(resume?.requested, 'revise');
    assert.equal(resume?.order.guidance, 'fix the merge conflicts');
  });

  it('get_task lists the revision flow steps for a task in validation with an open pull request', async () => {
    const r = await shipped('ctl-val-steps');
    const got = JSON.parse((await r.call('get_task', { key: 'FAC-1' })).text);
    assert.deepEqual(got.steps, FLOWS.revision);
    assert.ok(got.steps.includes('revise'));
  });

  it('the validation section of the prompt sends explicit revision requests to revise, not judge', async () => {
    const md = await readFile(join(process.cwd(), 'src', 'prompts', 'controller.md'), 'utf8');
    const section = md.slice(md.indexOf('## Tasks in `validation`'), md.indexOf('## Step 3'));
    assert.match(section, /`step: revise`/);
    assert.match(section, /`step: judge` only when it is unclear/);
    assert.doesNotMatch(section, /the judge then chooses/);
  });

  it('resumes at judge with keepResults forced, and refuses plan and code', async () => {
    const r = await shipped('ctl-val-judge');
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'judge', guidance: 'address the review comments' });
    assert.equal(result.isError, false, result.text);
    assert.equal(r.session.resumes.get('FAC-1')?.keepResults, true);
    assert.equal(r.session.resumes.get('FAC-1')?.startAt, 'judge');
    const withPlan = await r.call('resume_task', { key: 'FAC-1', step: 'judge', plan: 'redo' });
    assert.equal(withPlan.isError, true);
    const withCode = await r.call('resume_task', { key: 'FAC-1', step: 'revise', code: 'continue', decision: { reason: 'r', flow: 'revision' } });
    assert.equal(withCode.isError, true);
    assert.match(withCode.text, /code does not apply/);
  });

  it('refuses another flow, a missing pull request, and update_task', async () => {
    const r = await shipped('ctl-val-refuse');
    const other = await r.call('resume_task', { key: 'FAC-1', step: 'implement', decision: { reason: 'r', flow: 'solution' } });
    assert.equal(other.isError, true);
    assert.match(other.text, /only the revision flow can run on it/);
    const noDecision = await r.call('resume_task', { key: 'FAC-1', step: 'revise' });
    assert.equal(noDecision.isError, true);
    assert.equal((await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'no' })).isError, true);

    const bare = await shipped('ctl-val-nopr', false);
    const none = await bare.call('resume_task', { key: 'FAC-1', step: 'judge' });
    assert.equal(none.isError, true);
    assert.match(none.text, /has no open pull request/);
  });

  it('flow revision is refused on a task that is not in validation, and by update_task', async () => {
    const r = await rig('ctl-val-notval');
    await setup(r, { auto: true, flow: 'solution', sketch: 'none' });
    const resumed = await r.call('resume_task', { key: 'FAC-1', step: 'revise', decision: { reason: 'r', flow: 'revision' } });
    assert.equal(resumed.isError, true);
    const updated = await r.call('update_task', { key: 'FAC-1', field: 'flow', value: 'revision' });
    assert.equal(updated.isError, true);
    assert.equal((await r.fx.tasks.read('FAC-1')).flow, 'solution');
  });

  it('startStepFor maps steps after pr-checkout to pr-checkout', () => {
    assert.equal(startStepFor('revision', 'revise'), 'pr-checkout');
    assert.equal(startStepFor('revision', 'push-revision'), 'pr-checkout');
    assert.equal(startStepFor('revision', 'pr-checkout'), 'pr-checkout');
    assert.equal(startStepFor('revision', 'judge'), 'judge');
  });
});

describe('controller — list_tasks (FAC-25)', () => {
  const status = (over: Partial<PullRequestStatus> = {}): PullRequestStatus => ({
    url: PR_URL,
    number: 7,
    state: 'OPEN',
    draft: false,
    conflicts: false,
    mergeState: 'CLEAN',
    reviewDecision: null,
    checks: { failing: [], pending: [], passed: 1 },
    ...over,
  });

  async function listing(label: string, reader: PullRequestStatusReader = async () => status()) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'status', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tool = createControllerTools(ctx, session, { pullRequestStatus: reader }).find((t) => t.name === 'list_tasks')!;
    const mk = (title: string, st: Task['status'], project = 'fake') =>
      fx.tasks.create({ title, type: 'tweak', project, source: 'manual', description: 'd', status: st });
    const list = async (): Promise<Record<string, any>[]> =>
      JSON.parse((((await tool.handler({}, {})) as { content: { text: string }[] }).content[0]!.text));
    return { fx, mk, list };
  }

  it('leaves out finished tasks and marks what each waits for', async () => {
    const { fx, mk, list } = await listing('ctl-list');
    const done = await mk('done one', 'done');
    const gone = await mk('discarded one', 'discarded');
    const foreign = await mk('foreign', 'new', 'other-project');
    const blocked = await mk('blocked one', 'blocked');
    const waiting = await mk('waiting one', 'waiting');
    await writeSuspended(createWorkDir(fx.home, waiting.id), { step: 'plan-sign-off', waitingFor: 'sign-off of the plan' });
    const refused = await mk('refused one', 'triaged');
    await fx.tasks.update(refused.id, { auto: false });
    const fresh = await mk('fresh one', 'new');
    const running = await mk('running one', 'new');
    const before = await Promise.all((await fx.tasks.list()).map((t) => readFile(join(fx.home, 'tasks', `${t.id}.md`), 'utf8')));
    activeTasks.add(running.id);
    let entries: Record<string, any>[];
    try {
      entries = await list();
    } finally {
      activeTasks.delete(running.id);
    }
    const byKey = new Map(entries.map((e) => [e.key as string, e]));
    for (const finished of [done, gone, foreign]) assert.equal(byKey.has(finished.id), false, finished.id);
    assert.equal(byKey.get(running.id)?.active, true);
    assert.equal(byKey.get(running.id)?.waitsFor, 'none');
    assert.equal(byKey.get(waiting.id)?.waitsFor, 'sign-off');
    assert.equal(byKey.get(waiting.id)?.detail, 'sign-off of the plan');
    assert.equal(byKey.get(refused.id)?.waitsFor, 'answer');
    assert.equal(byKey.get(blocked.id)?.waitsFor, 'failed run');
    assert.equal(byKey.get(fresh.id)?.waitsFor, 'start');
    assert.equal(byKey.get(fresh.id)?.active, false);
    const after = await Promise.all((await fx.tasks.list()).map((t) => readFile(join(fx.home, 'tasks', `${t.id}.md`), 'utf8')));
    assert.deepEqual(after, before);
  });

  async function inValidation(reader: PullRequestStatusReader) {
    const r = await listing('ctl-list-pr', reader);
    const task = await r.mk('with a pr', 'validation');
    await (await openRunDir(join(r.fx.home, 'runs', task.id, '1'))).write('pr', { url: PR_URL });
    return { ...r, task };
  }

  it('reports a pull request with its failing checks and merge conflict', async () => {
    const { list, task } = await inValidation(async () => status({ conflicts: true, checks: { failing: ['ci'], pending: [], passed: 0 } }));
    const entry = (await list()).find((e) => e.key === task.id)!;
    assert.equal(entry.waitsFor, 'pull request fix');
    assert.deepEqual(entry.pullRequest.checks.failing, ['ci']);
    assert.equal(entry.pullRequest.conflicts, true);
  });

  it('drops a merged pull request, reports a clean one as waiting for a merge, and survives a failed read', async () => {
    const merged = await inValidation(async () => status({ state: 'MERGED' }));
    assert.deepEqual((await merged.list()).filter((e) => e.key === merged.task.id), []);
    const clean = await inValidation(async () => status());
    assert.equal((await clean.list()).find((e) => e.key === clean.task.id)?.waitsFor, 'merge');
    const broken = await inValidation(async () => {
      throw new Error('network down');
    });
    const entry = (await broken.list()).find((e) => e.key === broken.task.id)!;
    assert.equal(entry.waitsFor, 'merge');
    assert.match(entry.pullRequest.error, /network down/);
  });
});

describe('controller — shutdown_factory (FAC-29)', () => {
  async function shutdownRig(label: string, withShutdown: boolean) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const channel = recordingChannel(fx.channel);
    ctx.channel = channel;
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'shut it down', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    let calls = 0;
    const tools = createControllerTools(ctx, session, withShutdown ? { shutdown: async () => void calls++ } : {});
    const tool = tools.find((t) => t.name === 'shutdown_factory')!;
    const result = (await tool.handler({}, {})) as { isError?: boolean };
    return { fx, channel, result, calls: () => calls };
  }

  it('posts the question, writes the pending file and shuts nothing down', async () => {
    const r = await shutdownRig('ctl-shutdown', true);
    assert.equal(r.result.isError, undefined);
    assert.deepEqual(postTexts(r.fx), [SHUTDOWN_QUESTION]);
    assert.deepEqual(r.channel.sent.map((p) => p.options?.buttons?.map((b) => b.actionId)), [['factory.shutdown.confirm', 'factory.shutdown.cancel']]);
    assert.equal((await readShutdown(r.fx.home, THREAD))?.requestedBy, 'U9');
    assert.equal(r.calls(), 0);
  });

  it('fails without a shutdown function: nothing posted or written', async () => {
    const r = await shutdownRig('ctl-shutdown-none', false);
    assert.equal(r.result.isError, true);
    assert.deepEqual(postTexts(r.fx), []);
    assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
  });
});

describe('controller — import_github_issue (FAC-11)', () => {
  async function importRig(label: string, importIssue: ControllerOptions['importIssue']) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'import', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tools = createControllerTools(ctx, session, importIssue === undefined ? {} : { importIssue });
    const tool = tools.find((t) => t.name === 'import_github_issue')!;
    const call = async (issue: string) => {
      const r = (await tool.handler({ issue }, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: r.content[0]!.text, isError: r.isError };
    };
    return { ctx, call };
  }

  it('returns the new task id for #7, 7 and the URL form', async () => {
    const seen: [string, number][] = [];
    const r = await importRig('ctl-import-ok', async (p, n) => {
      seen.push([p, n]);
      return { kind: 'imported', taskId: 'FAC-9', outcome: 'queued', errors: [] };
    });
    const repo = r.ctx.project.repo;
    for (const input of ['#7', '7', `https://github.com/${repo}/issues/7`, `${repo.toUpperCase()}#7`]) {
      const res = await r.call(input);
      assert.equal(res.isError, undefined, input);
      assert.match(res.text, /FAC-9/);
    }
    assert.deepEqual(seen, [0, 1, 2, 3].map(() => [r.ctx.project.name, 7]));
  });

  it('is an error when the issue cannot be fetched or import is not configured', async () => {
    const failing = await importRig('ctl-import-fail', async () => ({ kind: 'failed', error: 'could not fetch o/r#7: boom' }));
    const res = await failing.call('7');
    assert.equal(res.isError, true);
    assert.match(res.text, /could not fetch/);
    const none = await importRig('ctl-import-none', undefined);
    const res2 = await none.call('7');
    assert.equal(res2.isError, true);
    assert.match(res2.text, /not configured/);
  });

  it("rejects another repository's issue without calling the importer", async () => {
    let called = 0;
    const r = await importRig('ctl-import-other', async () => (called++, { kind: 'failed', error: 'x' }));
    const res = await r.call('other/place#7');
    assert.equal(res.isError, true);
    assert.match(res.text, /not this project's repository/);
    assert.equal(called, 0);
  });

  it('reports an existing task and a skip without an error', async () => {
    const existing = await importRig('ctl-import-existing', async () => ({ kind: 'existing', taskId: 'FAC-3' }));
    const a = await existing.call('7');
    assert.equal(a.isError, undefined);
    assert.match(a.text, /already task FAC-3/);
    const skipped = await importRig('ctl-import-skip', async () => ({ kind: 'skipped', reason: 'issue is closed' }));
    const b = await skipped.call('7');
    assert.equal(b.isError, undefined);
    assert.match(b.text, /issue is closed/);
  });
});

describe('controller — stop_task (FAC-28)', () => {
  it('records a live task in the session', async () => {
    const r = await rig('ctl-stop-ok');
    activeTasks.add('FAC-1');
    try {
      const result = await r.call('stop_task', { key: 'fac-1' });
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /FAC-1: recorded/);
      assert.deepEqual(r.session.stops.get('FAC-1'), { taskId: 'FAC-1', requestedBy: 'U9', request: 'the request' });
      const resume = await r.call('resume_task', { key: 'FAC-1', step: 'judge' });
      assert.equal(resume.isError, true);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });

  it('refuses a key not named, unknown or malformed', async () => {
    const r = await rig('ctl-stop-keys', ['FAC-2']);
    activeTasks.add('FAC-1');
    try {
      const unnamed = await r.call('stop_task', { key: 'FAC-1' });
      assert.equal(unnamed.isError, true);
      assert.match(unnamed.text, /not named in the request/);
    } finally {
      activeTasks.delete('FAC-1');
    }
    assert.match((await r.call('stop_task', { key: 'FAC-99' })).text, /task not found/);
    assert.match((await r.call('stop_task', { key: 'nope' })).text, /not a task key/);
    assert.equal(r.session.stops.size, 0);
  });

  it('refuses a task with no run in flight', async () => {
    const r = await rig('ctl-stop-idle');
    const result = await r.call('stop_task', { key: 'FAC-1' });
    assert.equal(result.isError, true);
    assert.match(result.text, /no run in flight/);
    assert.equal(r.session.stops.size, 0);
  });

  it('refuses a done, discarded or validation task', async () => {
    const r = await rig('ctl-stop-finished');
    activeTasks.add('FAC-1');
    try {
      for (const status of ['done', 'discarded', 'validation'] as const) {
        await setup(r, { status });
        const result = await r.call('stop_task', { key: 'FAC-1' });
        assert.equal(result.isError, true, status);
        assert.match(result.text, new RegExp(`is ${status}: it is finished`));
      }
    } finally {
      activeTasks.delete('FAC-1');
    }
  });

  it('refuses a task with a resume recorded', async () => {
    const r = await rig('ctl-stop-resume');
    await setup(r, { status: 'blocked' });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge' })).isError, false);
    activeTasks.add('FAC-1');
    try {
      assert.match((await r.call('stop_task', { key: 'FAC-1' })).text, /resume recorded/);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });

  it('an agent abort applies no stop', async () => {
    const fx = await makeFixture('ctl-stop-abort');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const agents = scriptedAgents();
    ctx.agents = agents;
    ctx.mentionTs = TS1;
    await ctx.run.write('thread', { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [{ ts: TS1, user: 'U7', text: 'stop FAC-1' }] } satisfies ThreadArtifact);
    activeTasks.add('FAC-1');
    try {
      agents.queue('controller', async (req) => {
        await (req.tools as SdkTool[]).find((t) => t.name === 'stop_task')!.handler({ key: 'FAC-1' }, {});
        return { kind: 'abort', reason: 'gave up' };
      });
      const result = await controllerStep.run(ctx);
      assert.equal(result.kind, 'abort');
      assert.equal(existsSync(join(createWorkDir(fx.home, 'FAC-1').path, 'stopped.json')), false);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });
});

describe('controller — close_task and reopen_task (FAC-31)', () => {
  it('closes a blocked candidate, logs it and shows it in the message', async () => {
    const r = await rig('ctl-close');
    await setup(r, { status: 'blocked' });
    const result = await r.call('close_task', { key: 'fac-1', reason: 'duplicate of FAC-2' });
    assert.equal(result.isError, false, result.text);
    assert.equal((await r.fx.tasks.read('FAC-1')).status, 'discarded');
    assert.match(await fileOf(r), /controller: closed — duplicate of FAC-2, asked by U9/);
    assert.deepEqual(r.session.updates, ['FAC-1: closed (was blocked)']);
    const message = controllerMessage({ outcome: 'done', reply: 'ok', updates: r.session.updates, resumes: [], stops: [], costUsd: 0 }, THREAD);
    assert.match(message, /- Changed FAC-1: closed \(was blocked\)/);
  });

  it('cancels the suspended run of a waiting task', async () => {
    const r = await rig('ctl-close-waiting');
    await setup(r, { status: 'waiting' });
    const work = createWorkDir(r.fx.home, 'FAC-1');
    await writeSuspended(work, { step: 'plan-sign-off', waitingFor: 'sign-off' });
    const cancelled: string[] = [];
    r.ctx.cancelJob = (id) => (cancelled.push(id), true);
    const result = await r.call('close_task', { key: 'FAC-1', reason: 'not wanted' });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /cancelled/);
    assert.equal((await r.fx.tasks.read('FAC-1')).status, 'discarded');
    assert.equal(await readSuspended(work), undefined);
    assert.deepEqual(cancelled, ['FAC-1']);
    assert.match(await fileOf(r), /pending run cancelled/);
    assert.deepEqual(r.session.updates, ['FAC-1: closed (was waiting)']);
  });

  it('frees the slot of a waiting job in a real dispatcher', async () => {
    const r = await rig('ctl-close-dispatcher');
    await setup(r, { status: 'waiting' });
    const dispatcher = createDispatcher({
      limits: { concurrency: 1, pending: 0 },
      run: async () => ({ status: 'waiting' }) as never,
      onError: (err) => { throw err; },
      schedule: (fn) => void queueMicrotask(fn),
    });
    const job = (taskId: string) => ({ taskId, thread: THREAD });
    assert.equal(dispatcher.submit(job('FAC-1')), 'queued');
    await dispatcher.idle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dispatcher.waiting, 1);
    assert.equal(dispatcher.submit(job('FAC-9')), 'full');
    r.ctx.cancelJob = (id) => dispatcher.cancel(id);
    const result = await r.call('close_task', { key: 'FAC-1', reason: 'not wanted' });
    assert.equal(result.isError, false, result.text);
    assert.equal(dispatcher.waiting, 0);
    assert.equal(dispatcher.ongoing, 0);
    assert.equal(dispatcher.submit(job('FAC-9')), 'queued');
  });

  it('closes a waiting task without a dispatcher and clears the suspended record', async () => {
    const r = await rig('ctl-close-nodispatch');
    await setup(r, { status: 'waiting' });
    const work = createWorkDir(r.fx.home, 'FAC-1');
    await writeSuspended(work, { step: 'plan-sign-off', waitingFor: 'sign-off' });
    const result = await r.call('close_task', { key: 'FAC-1', reason: 'not wanted' });
    assert.equal(result.isError, false, result.text);
    assert.equal(await readSuspended(work), undefined);
    assert.doesNotMatch(await fileOf(r), /pending run cancelled/);
  });

  it('refuses what it cannot close and changes nothing', async () => {
    const calls: string[] = [];
    const check = async (label: string, keys: string[], status: Task['status'], expect: RegExp, isError: boolean, prepare?: (r: Rig) => Promise<void>, live = false) => {
      const r = await rig(`ctl-close-${label}`, keys);
      await setup(r, { status });
      r.ctx.cancelJob = (id) => (calls.push(id), true);
      await prepare?.(r);
      if (live) activeTasks.add('FAC-1');
      try {
        const result = await r.call('close_task', { key: 'FAC-1', reason: 'because' });
        assert.equal(result.isError, isError, `${label}: ${result.text}`);
        assert.match(result.text, expect, label);
      } finally {
        activeTasks.delete('FAC-1');
      }
      assert.equal((await r.fx.tasks.read('FAC-1')).status, status, label);
      assert.deepEqual(r.session.updates, [], label);
    };
    await check('not-candidate', [], 'blocked', /not named/, true);
    await check('live', ['FAC-1'], 'blocked', /run in flight/, true, undefined, true);
    await check('validation', ['FAC-1'], 'validation', /close its pull request first/, true);
    await check('done', ['FAC-1'], 'done', /done/, true);
    await check('discarded', ['FAC-1'], 'discarded', /nothing changed/, false);
    await check('resume', ['FAC-1'], 'blocked', /resume recorded/, true, async (r) => {
      const resumed = await r.call('resume_task', { key: 'FAC-1', step: 'judge' });
      assert.equal(resumed.isError, false, resumed.text);
    });
    assert.deepEqual(calls, []);
  });

  it('reopens a discarded task as triaged and logs it', async () => {
    const r = await rig('ctl-reopen');
    await setup(r, { status: 'discarded' });
    const result = await r.call('reopen_task', { key: 'FAC-1', reason: 'wanted after all' });
    assert.equal(result.isError, false, result.text);
    assert.equal((await r.fx.tasks.read('FAC-1')).status, 'triaged');
    assert.match(await fileOf(r), /controller: reopened — wanted after all, asked by U9/);
    assert.deepEqual(r.session.updates, ['FAC-1: reopened (was discarded)']);
  });

  it('reopen_task on a task that is not discarded changes nothing', async () => {
    const r = await rig('ctl-reopen-noop');
    await setup(r, { status: 'blocked' });
    const result = await r.call('reopen_task', { key: 'FAC-1', reason: 'x' });
    assert.match(result.text, /nothing changed/);
    assert.equal((await r.fx.tasks.read('FAC-1')).status, 'blocked');
    assert.deepEqual(r.session.updates, []);
  });

  it('resume_task still runs a discarded task', async () => {
    const r = await rig('ctl-resume-discarded');
    await setup(r, { status: 'discarded' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'plan', decision: WHOLE });
    assert.equal(result.isError, false, result.text);
    assert.ok(r.session.resumes.has('FAC-1'));
  });
});

describe('controller — list_tasks includeClosed (FAC-31)', () => {
  it('lists closed tasks only on request', async () => {
    const fx = await makeFixture('ctl-list-closed');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'status', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tool = createControllerTools(ctx, session, { pullRequestStatus: async () => { throw new Error('unused'); } }).find((t) => t.name === 'list_tasks')!;
    const mk = (title: string, status: Task['status']) => fx.tasks.create({ title, type: 'tweak', project: 'fake', source: 'manual', description: 'd', status });
    const gone = await mk('gone', 'discarded');
    const done = await mk('done', 'done');
    const blocked = await mk('blocked', 'blocked');
    const list = async (args: Record<string, unknown>): Promise<Record<string, any>[]> =>
      JSON.parse(((await tool.handler(args, {})) as { content: { text: string }[] }).content[0]!.text);
    for (const args of [{}, { includeClosed: false }]) {
      const keys = (await list(args)).map((e) => e.key);
      assert.ok(!keys.includes(gone.id));
      assert.ok(keys.includes(blocked.id));
    }
    const entries = await list({ includeClosed: true });
    const closed = entries.find((e) => e.key === gone.id)!;
    assert.equal(closed.status, 'discarded');
    assert.equal(closed.waitsFor, 'none');
    assert.equal(closed.detail, 'closed');
    assert.ok(entries.some((e) => e.key === blocked.id));
    assert.ok(!entries.some((e) => e.key === done.id));
  });
});

describe('controller — ask keys (FAC-31)', () => {
  async function stepRig(label: string) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const agents = scriptedAgents();
    ctx.agents = agents;
    ctx.mentionTs = TS1;
    const thread: ThreadArtifact = { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [{ ts: TS1, user: 'U7', text: 'close everything up to FAC-7' }] };
    await ctx.run.write('thread', thread);
    return { fx, ctx, agents };
  }
  const mk = (fx: Fixture, project: string) => fx.tasks.create({ title: 't', type: 'tweak', project, source: 'manual', description: 'd', status: 'blocked' });

  it('stores the proposed keys that exist in this project', async () => {
    const { fx, ctx, agents } = await stepRig('ctl-ask-keys');
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await mk(fx, 'fake')).id);
    const other = await mk(fx, 'other-project');
    const [a, b] = ids.slice(-2) as [string, string];
    agents.queue('controller', okResult({ outcome: 'ask', reply: `Close ${a} and ${b}?`, keys: [a, b.toLowerCase(), 'FAC-999', other.id, 'nope'] }));
    assert.deepEqual(await controllerStep.run(ctx), { kind: 'continue' });
    const asked = (await readQuestion(fx.home, THREAD))!;
    assert.ok(asked.keys.includes(a) && asked.keys.includes(b) && asked.keys.includes('FAC-1'));
    for (const bad of ['FAC-999', other.id, 'nope']) assert.ok(!asked.keys.includes(bad), bad);
    const next = { ts: '1734251000.009000', user: 'U7', text: 'yes' };
    const keys = await controllableKeys(ctx, [next], next, asked);
    assert.ok(keys.includes(a) && keys.includes(b));
  });

  it('ignores keys with outcome done', async () => {
    const { fx, ctx, agents } = await stepRig('ctl-done-keys');
    agents.queue('controller', okResult({ outcome: 'done', reply: 'ok', keys: ['FAC-1'] }));
    await controllerStep.run(ctx);
    assert.equal(await readQuestion(fx.home, THREAD), undefined);
  });
});

describe('session tools (FAC-5)', () => {
  const summary = (channel: string, threadTs: string, project = 'fake'): SessionSummary => ({
    thread: { channel, threadTs },
    project,
    model: 'opus',
    startedBy: 'U1',
    startedAt: '2026-01-01T00:00:00.000Z',
    lastActivityAt: '2026-01-01T00:05:00.000Z',
    turns: 2,
    pending: 0,
    busy: false,
  });

  async function toolRig(label: string, sessions: SessionControl | undefined) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tools = createControllerTools(ctx, session, sessions !== undefined ? { sessions } : {});
    return async (name: string, args: Record<string, unknown> = {}) => {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, name);
      const result = (await found.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: result.content.map((x) => x.text).join('\n'), isError: result.isError === true };
    };
  }

  function fake(list: SessionSummary[]): SessionControl & { ended: [unknown, string][] } {
    const ended: [unknown, string][] = [];
    return {
      ended,
      list: () => list,
      terminate: async (thread, by) => {
        ended.push([thread, by]);
        return true;
      },
    };
  }

  it('list_sessions shows thread, model and last activity of this project only', async () => {
    const call = await toolRig('ses-list', fake([summary('C1', '1.1'), summary('C2', '2.2', 'other')]));
    const result = await call('list_sessions');
    assert.equal(result.isError, false);
    const rows = JSON.parse(result.text) as { channel: string; threadTs: string; model: string; lastActivityAt: string; current: boolean }[];
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.channel, rows[0]!.threadTs, rows[0]!.model, rows[0]!.lastActivityAt], ['C1', '1.1', 'opus', '2026-01-01T00:05:00.000Z']);
    assert.equal(rows[0]!.current, false);
  });

  it('list_sessions with none open says so', async () => {
    const call = await toolRig('ses-list-none', fake([]));
    assert.deepEqual(await call('list_sessions'), { text: 'No interactive sessions are open.', isError: false });
  });

  it('terminate_session ends the named session with the requester name', async () => {
    const control = fake([summary('C1', '1.1')]);
    const call = await toolRig('ses-term', control);
    const result = await call('terminate_session', { channel: ' C1 ', threadTs: '1.1 ' });
    assert.equal(result.isError, false);
    assert.deepEqual(control.ended, [[{ channel: 'C1', threadTs: '1.1' }, 'U9']]);
  });

  it('terminate_session on an unopened thread fails and changes nothing', async () => {
    const control = fake([summary('C1', '1.1')]);
    const call = await toolRig('ses-term-none', control);
    const result = await call('terminate_session', { channel: 'C1', threadTs: '9.9' });
    assert.equal(result.isError, true);
    assert.match(result.text, /no interactive session is open in C1\/9\.9; nothing changed/);
    assert.deepEqual(control.ended, []);
  });

  it('terminate_session refuses the session it runs in', async () => {
    const control = fake([summary(THREAD.channel, THREAD.threadTs)]);
    const call = await toolRig('ses-term-self', control);
    const result = await call('terminate_session', { channel: THREAD.channel, threadTs: THREAD.threadTs });
    assert.equal(result.isError, true);
    assert.match(result.text, /close to true/);
    assert.deepEqual(control.ended, []);
  });

  it('both tools fail without a session manager', async () => {
    const call = await toolRig('ses-none', undefined);
    for (const [name, args] of [['list_sessions', {}], ['terminate_session', { channel: 'C1', threadTs: '1.1' }]] as const) {
      const result = await call(name, args);
      assert.equal(result.isError, true);
      assert.match(result.text, /interactive sessions need the Slack listener/);
    }
  });
});

describe('controller — new tools (FAC-14)', () => {
  async function build(label: string, options: ControllerOptions = {}) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session: ControllerSession = { keys: ['FAC-1'], requestedBy: 'U9', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tools = [...createControllerTools(ctx, session, options), fileTaskTool(ctx, session, TS1)];
    const call = async (name: string, args: Record<string, unknown>) => {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, name);
      const result = (await found.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
    };
    return { fx, ctx, session, tools, call };
  }

  it('the session tools have the read tools, file_task, push_branch and open_pull_request, not github or review_pull_request', async () => {
    const { ctx, session } = await build('ctl-session-tools');
    const { createSessionTools } = await import('../../src/session/tools.js');
    const names = createSessionTools(ctx, session, '1.1').map((t) => t.name);
    for (const name of ['list_runs', 'read_run', 'read_task_log', 'read_slack_thread', 'read_github_issue', 'list_feedback', 'read_feedback', 'archive_feedback']) assert.ok(names.includes(name), name);
    for (const n of ['file_task', 'push_branch', 'open_pull_request']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('github'));
    assert.ok(!names.includes('review_pull_request'));
  });

  it('list_runs shows a live run with its step and a waiting task', async () => {
    const t = await build('ctl-list-runs');
    const run = await openRunDir(join(t.fx.home, 'runs', 'FAC-1', '1'));
    await run.appendTimeline({ step: 'plan', result: { kind: 'continue' }, startedAt: '2026-01-01T00:00:00.000Z', ms: 5 });
    activeTasks.add('FAC-1');
    const waiting = await t.fx.tasks.create({ title: 'W', type: 'bug', project: 'fake', source: 'slack:C/1/1', description: 'd' });
    await t.fx.tasks.update(waiting.id, { status: 'waiting' });
    await writeSuspended(createWorkDir(t.fx.home, waiting.id), { step: 'plan-sign-off', waitingFor: 'an approval', postedAt: '1.1' } as never);
    try {
      const out = JSON.parse((await t.call('list_runs', {})).text) as { running: { key: string; step?: string }[]; waiting: { key: string; waitingFor: string }[] };
      assert.deepEqual(out.running.map((r) => [r.key, r.step]), [['FAC-1', 'plan']]);
      assert.deepEqual(out.waiting.map((w) => [w.key, w.waitingFor]), [[waiting.id, 'an approval']]);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });

  it('read_run gives the timeline, an artifact and a transcript tail, and refuses a path', async () => {
    const t = await build('ctl-read-run');
    const run = await openRunDir(join(t.fx.home, 'runs', 'FAC-1', '1'));
    await run.appendTimeline({ step: 'judge', result: { kind: 'continue' }, startedAt: '2026-01-01T00:00:00.000Z', ms: 5 });
    await run.write('judge', { auto: true, marker: 'ARTIFACT-MARK' });
    await writeFile(run.transcriptPath('judge'), Array.from({ length: 60 }, (_, i) => `line-${i}`).join('\n'), 'utf8');
    const overview = await t.call('read_run', { key: 'FAC-1' });
    assert.match(overview.text, /"timeline"/);
    assert.match(overview.text, /"judge"/);
    assert.match((await t.call('read_run', { key: 'FAC-1', artifact: 'judge' })).text, /ARTIFACT-MARK/);
    const tail = (await t.call('read_run', { key: 'FAC-1', artifact: 'transcript:judge' })).text.split('\n');
    assert.equal(tail.length, 40);
    assert.equal(tail.at(-1), 'line-59');
    assert.equal((await t.call('read_run', { key: 'FAC-1', artifact: '../x' })).isError, true);
    assert.equal((await t.call('read_run', { key: 'FAC-1', artifact: 'transcript:../x' })).isError, true);
  });

  it('read_task_log gives more than the 10 lines get_task shows', async () => {
    const t = await build('ctl-read-log');
    for (let i = 0; i < 30; i++) await t.fx.tasks.appendLog('FAC-1', `entry ${i}`);
    assert.ok((await t.call('read_task_log', { key: 'FAC-1' })).text.split('\n').length > 10);
    assert.equal((await t.call('read_task_log', { key: 'FAC-1', lines: 5 })).text.split('\n').length, 5);
  });

  it('read_github_issue reads through the stub and imports nothing', async () => {
    let imported = false;
    const t = await build('ctl-read-issue', {
      readIssue: async (_repo, number) => ({ number, title: 'Bug', body: 'B'.repeat(9000), url: 'u', labels: ['x'], state: 'open' }),
      importIssue: async () => {
        imported = true;
        throw new Error('no');
      },
    });
    const out = await t.call('read_github_issue', { issue: '#7' });
    assert.equal(out.isError, false);
    assert.match(out.text, /"title": "Bug"/);
    assert.ok(out.text.length < 8500);
    assert.equal(imported, false);
    assert.equal((await t.call('read_github_issue', { issue: 'nonsense' })).isError, true);
  });

  it('file_task records without creating, refuses a bad after index and a message that has a task', async () => {
    const t = await build('ctl-file-task');
    const before = (await t.ctx.tasks.list()).length;
    assert.match((await t.call('file_task', { title: 'A', type: 'bug', description: 'd' })).text, /recorded as request #0; filed when you finish with done/);
    assert.equal((await t.ctx.tasks.list()).length, before);
    assert.equal((await t.call('file_task', { title: 'B', type: 'bug', description: 'd', after: [1] })).isError, true);
    assert.equal((await t.call('file_task', { title: '  ', type: 'bug', description: 'd' })).isError, true);
    assert.equal(t.session.files.length, 1);
    await t.fx.tasks.create({ title: 'Existing', type: 'bug', project: 'fake', source: `slack:${THREAD.channel}/${THREAD.threadTs}/${TS1}`, description: 'd' });
    const refused = await t.call('file_task', { title: 'C', type: 'bug', description: 'd' });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /already has the task FAC-\d+/);
  });
});

describe('the config-change flow in the controller (FAC-33)', () => {
  const emptySession = (): ControllerSession => ({ keys: [], requestedBy: 'U9', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] });

  async function factoryRun(label: string): Promise<TaskRunContext> {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    return newRun(fx, { project: fakeProject({ name: 'anthill-factory' }) });
  }

  it('file_task has a flow argument only in the factory project', async () => {
    const inFactory = fileTaskTool(await factoryRun('ctl-flow-arg'), emptySession(), TS1) as unknown as { inputSchema: Record<string, unknown> };
    assert.ok('flow' in inFactory.inputSchema);
    const fx = await makeFixture('ctl-flow-arg-other');
    fixtures.push(fx);
    const other = fileTaskTool(await newRun(fx), emptySession(), TS1) as unknown as { inputSchema: Record<string, unknown> };
    assert.ok(!('flow' in other.inputSchema));
  });

  it('file_task records the flow and applyFile creates the task with it', async () => {
    const ctx = await factoryRun('ctl-flow-file');
    const session = emptySession();
    const tool = fileTaskTool(ctx, session, TS1);
    await tool.handler({ title: 'Reconfigure portal', type: 'tweak', description: 'lint with npm run lint', flow: 'config-change' }, {});
    assert.equal(session.files[0]!.flow, 'config-change');
    const [filed] = await applyFile(ctx, session.files, 'U9', TS1);
    assert.equal((await ctx.tasks.read(filed!.taskId)).flow, 'config-change');
  });

  it('file_task ignores a flow outside the factory project', async () => {
    const fx = await makeFixture('ctl-flow-ignored');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const session = emptySession();
    await fileTaskTool(ctx, session, TS1).handler({ title: 'T', type: 'tweak', description: 'd', flow: 'config-change' }, {});
    assert.equal(session.files[0]!.flow, undefined);
  });

  it('decisionProblems accepts config-change at configure in anthill-factory and refuses it elsewhere', async () => {
    const fx = await makeFixture('ctl-flow-decision');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const task = await fx.tasks.update(ctx.task.id, { flow: 'config-change' });
    const work = createWorkDir(fx.home, task.id);
    assert.deepEqual(await decisionProblems(task, 'configure', work, true, 'anthill-factory'), []);
    assert.deepEqual(await decisionProblems(task, 'configure', work, true, 'portal'), ['config-change exists only in anthill-factory']);
    assert.match((await decisionProblems(task, 'implement', work, true, 'anthill-factory'))[0]!, /not a step of the config-change flow/);
  });

  it('the controller prompt vars list config-change and the config rule only for anthill-factory', async () => {
    assert.match(flowsText(true), /- config-change: judge, survey, prepare, configure, config-check/);
    assert.doesNotMatch(flowsText(false), /config-change/);
    assert.match(configRuleText(true), /flow: config-change/);
    assert.doesNotMatch(configRuleText(false), /flow: config-change/);
    const ctx = await factoryRun('ctl-flow-vars');
    const call = await buildControllerCall(ctx, emptySession(), { message: {}, thread: [], question: undefined, keys: [], sourceTs: TS1 });
    assert.match(call.vars['flows']!, /config-change/);
    assert.match(call.vars['configRule']!, /config-change/);
    const fx = await makeFixture('ctl-flow-vars-other');
    fixtures.push(fx);
    const other = await buildControllerCall(await newRun(fx), emptySession(), { message: {}, thread: [], question: undefined, keys: [], sourceTs: TS1 });
    assert.doesNotMatch(other.vars['flows']!, /config-change/);
    assert.doesNotMatch(other.vars['configRule']!, /flow: config-change/);
  });
});

describe('controller — feedback tools (FAC-31)', () => {
  async function withReport(label: string): Promise<Rig> {
    const r = await rig(label);
    const dir = join(r.fx.home, 'feedback', 'C1-100.3');
    await mkdir(join(dir, 'data'), { recursive: true });
    await writeFile(join(dir, 'report.json'), JSON.stringify({ createdAt: '2026-01-01T00:00:00.000Z', project: 'p', user: 'U1', message: 'bad plan' }));
    await writeFile(join(dir, 'feedback.md'), 'bad plan\n');
    await writeFile(join(dir, 'thread.md'), '- 100.1 Ann: hello\n');
    await mkdir(join(r.fx.home, 'feedback', '.partial-x-1'), { recursive: true });
    return r;
  }

  it('lists, reads and archives a report', async () => {
    const r = await withReport('ctl-fb');
    const listed = JSON.parse((await r.call('list_feedback', {})).text);
    assert.equal(listed.total, 1);
    assert.equal(listed.reports[0].name, 'C1-100.3');
    assert.equal(listed.reports[0].summary, 'bad plan');
    const read = await r.call('read_feedback', { name: 'C1-100.3' });
    assert.ok(!read.isError);
    assert.match(read.text, /bad plan/);
    assert.match(read.text, /Ann: hello/);
    const moved = await r.call('archive_feedback', { name: 'C1-100.3', reason: 'filed' });
    assert.ok(!moved.isError);
    assert.match(moved.text, /feedback\/archive\/C1-100\.3/);
    assert.deepEqual(r.session.updates, ['feedback C1-100.3: archived']);
    assert.equal(JSON.parse((await r.call('list_feedback', {})).text).total, 0);
    assert.match((await r.call('read_feedback', { name: 'C1-100.3' })).text, /"archived": true/);
  });

  it('refuses unknown and path-traversing names', async () => {
    const r = await withReport('ctl-fb-bad');
    await writeFile(join(r.fx.home, 'secret'), 'topsecret');
    for (const name of ['nope', '../tasks', 'a/b', '..', '.partial-x-1', 'archive', '../secret']) {
      for (const tool of ['read_feedback', 'archive_feedback'] as const) {
        const res = await r.call(tool, { name });
        assert.ok(res.isError, `${tool} ${name}`);
        assert.ok(!res.text.includes('topsecret'));
      }
    }
  });

  it('the prompt describes the tools and filing through file_task; no file_feedback tool', async () => {
    const prompt = await readFile(join(process.cwd(), 'src/prompts/controller.md'), 'utf8');
    for (const name of ['list_feedback', 'read_feedback', 'archive_feedback']) assert.match(prompt, new RegExp(name));
    assert.match(prompt, /`read_feedback` and then calling `file_task`/);
    const r = await rig('ctl-fb-prompt');
    assert.ok(!createControllerTools(r.ctx, r.session).some((t) => t.name === 'file_feedback'));
  });
});

describe('controller — read_slack_thread (FAC-55)', () => {
  async function rigThread(label: string, readThread: Channel['readThread']) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const calls: { thread: ThreadRef; options: ReadThreadOptions | undefined }[] = [];
    const channel = {
      ...fx.channel,
      readThread: async (thread: ThreadRef, options?: ReadThreadOptions) => {
        calls.push({ thread, options });
        return readThread(thread, options);
      },
      userName: async (id: string) => {
        if (id === 'U1') return 'ann';
        throw new Error('no name');
      },
    } as unknown as Channel;
    const factory = { ...ctx.factory, slack: { ...ctx.factory.slack, channels: { C0123ABCD: 'fake' } } };
    const session: ControllerSession = { keys: [], requestedBy: 'U9', request: 'r', updates: [], resumes: new Map(), stops: new Map(), files: [] };
    const tool = createControllerTools({ ...ctx, channel, factory } as RunContext, session).find((t) => t.name === 'read_slack_thread')!;
    const call = async (args: Record<string, unknown>) => {
      const result = (await tool.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
    };
    return { call, calls };
  }
  const messages = [
    { ts: '1700000000.000100', user: 'U1', text: 'first' },
    { ts: '1700000000.000200', user: 'UBOT', text: 'second', factory: true },
    { ts: '1700000000.000300', user: 'U2', text: 'third' },
  ];

  it('returns the messages in order with authors, by channel/ts and by link', async () => {
    const r = await rigThread('slack-thread-ok', async () => messages);
    const byTs = await r.call({ channel: 'C0123ABCD', ts: '1700000000.000100' });
    assert.equal(byTs.isError, false);
    const parsed = JSON.parse(byTs.text) as { messages: { ts: string; user: string; text: string; name?: string; factory?: boolean }[] };
    assert.deepEqual(parsed.messages.map((m) => m.text), ['first', 'second', 'third']);
    assert.deepEqual(parsed.messages.map((m) => m.user), ['U1', 'UBOT', 'U2']);
    assert.equal(parsed.messages[0]!.name, 'ann');
    assert.equal(parsed.messages[2]!.name, undefined);
    assert.equal(parsed.messages[1]!.factory, true);
    const byLink = await r.call({ link: 'https://slack.com/archives/C0123ABCD/p1700000000000100' });
    assert.equal(byLink.isError, false);
    assert.deepEqual(r.calls.map((c) => c.thread), [{ channel: 'C0123ABCD', threadTs: '1700000000.000100' }, { channel: 'C0123ABCD', threadTs: '1700000000.000100' }]);
    assert.equal(r.calls[0]!.options, undefined, 'no per-call option: every read returns the factory posts');
  });

  it('a Slack error is a tool error; other channels and missing arguments are refused', async () => {
    const r = await rigThread('slack-thread-err', async () => {
      throw new Error('ratelimited');
    });
    const failed = await r.call({ channel: 'C0123ABCD', ts: '1700000000.000100' });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /ratelimited/);
    const other = await r.call({ channel: 'CZZZ', ts: '1700000000.000100' });
    assert.equal(other.isError, true);
    assert.match(other.text, /not a channel of this factory/);
    assert.equal((await r.call({})).isError, true);
  });
});

describe('controller — escalation sessions (FAC-57)', () => {
  it('resume_task accepts the running escalating task only when the session is the escalation of it', async () => {
    const r = await rig('ctl-esc-resume');
    await setup(r, { status: 'in-progress', auto: true });
    activeTasks.add('FAC-1');
    try {
      const refused = await r.call('resume_task', { key: 'FAC-1', step: 'judge' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /run in flight/);
      r.session.escalating = 'FAC-1';
      const accepted = await r.call('resume_task', { key: 'FAC-1', step: 'judge' });
      assert.equal(accepted.isError, false, accepted.text);
      assert.ok(r.session.resumes.has('FAC-1'));
      r.session.escalating = 'FAC-2';
      r.session.resumes.clear();
      assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge' })).isError, true);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });

  it('stop_task refuses in an escalation: end it with abort or relaunch', async () => {
    const r = await rig('ctl-esc-stop');
    await setup(r, { status: 'in-progress' });
    activeTasks.add('FAC-1');
    try {
      r.session.escalating = 'FAC-1';
      const result = await r.call('stop_task', { key: 'FAC-1' });
      assert.equal(result.isError, true);
      assert.match(result.text, /end the escalation with abort or relaunch instead/);
      assert.equal(r.session.stops.size, 0);
    } finally {
      activeTasks.delete('FAC-1');
    }
  });
});

describe('controller — resume_job_run (FAC-71)', () => {
  const stateOf = (r: Rig, status: JobRunState['status']): JobRunState => ({
    runId: 'fake.check.20260101T0000',
    project: 'fake',
    job: 'check',
    status,
    thread: { channel: r.ctx.thread.channel, threadTs: r.ctx.thread.threadTs },
    branch: 'factory/job-check-x',
    worktree: join(r.fx.home, 'worktrees', 'x'),
    baseSha: 'abc',
    sessionId: 's',
    tokenBudget: 100,
    tokensUsed: 150,
    prs: [],
    tasks: [],
    startedAt: '2026-01-01T00:00:00Z',
  });
  const resume = async (r: Rig, tokenBudget: unknown): Promise<{ text: string; isError: boolean }> => {
    const found = createControllerTools(r.ctx, r.session).find((t) => t.name === 'resume_job_run')!;
    const result = (await found.handler({ tokenBudget }, {})) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };

  it('writes the resume order for the halted run of the thread', async () => {
    const r = await rig('ctl-job-resume');
    await writeRunState(r.fx.home, stateOf(r, 'halted'));
    const result = await resume(r, 5000);
    assert.equal(result.isError, false, result.text);
    const order = JSON.parse(await readFile(join(r.fx.home, 'jobs', 'runs', 'fake.check.20260101T0000', 'resume.json'), 'utf8')) as { tokenBudget: number; requestedBy: string };
    assert.equal(order.tokenBudget, 5000);
    assert.equal(order.requestedBy, 'U9');
    assert.ok(r.session.updates.some((u) => u.includes('resume ordered')));
  });

  it('refuses a run that is not halted and a thread without a run', async () => {
    const r = await rig('ctl-job-resume-refuse');
    assert.match((await resume(r, 5000)).text, /no scheduled job run/);
    await writeRunState(r.fx.home, stateOf(r, 'done'));
    const result = await resume(r, 5000);
    assert.equal(result.isError, true);
    assert.match(result.text, /only a halted run/);
  });
});
