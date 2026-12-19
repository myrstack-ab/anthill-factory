import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { planButtons, shutdownButtons, SHUTDOWN_CANCEL, SHUTDOWN_CONFIRM } from '../../src/channel/buttons.js';
import { clickFrom } from '../../src/channel/slack.js';
import type { ButtonClick } from '../../src/channel/slack.js';
import { handleButton } from '../../src/pipeline/buttons.js';
import { SHUTDOWN_MESSAGE } from '../../src/pipeline/shutdown.js';
import { readShutdown, writeShutdown } from '../../src/work/order.js';
import { readSignOffClick } from '../../src/steps/sign-off.js';
import { createWorkDir, writeSuspended } from '../../src/work/workdir.js';
import type { TaskJob } from '../../src/dispatch/dispatcher.js';
import { factoryConfig, fakeProject, makeFixture, newRun, recordingChannel, scriptedAgents, THREAD, writeThread } from '../fixture.js';
import type { Fixture } from '../fixture.js';
import type { PipelineDeps } from '../../src/pipeline/task.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const SOURCE_TS = '1734251033.004500';
const POSTED_AT = '1734251100.000100';
const CHANNELS = new Set([THREAD.channel]);

/** A fake Slack `block_actions` body. */
function body(actionId: string, user: string, value: string, actionTs = '1734251200.000100'): unknown {
  return {
    type: 'block_actions',
    user: { id: user },
    channel: { id: THREAD.channel },
    container: { message_ts: '1734251110.000100' },
    message: { ts: '1734251110.000100', thread_ts: THREAD.threadTs },
    actions: [{ action_id: actionId, value, action_ts: actionTs }],
  };
}

function clickOf(actionId: string, user: string, value: string, actionTs?: string): ButtonClick {
  const click = clickFrom(body(actionId, user, value, actionTs), CHANNELS);
  assert.ok(click !== undefined);
  return click;
}

async function planRig(label: string, status: 'waiting' | 'triaged' = 'waiting', step = 'plan-sign-off') {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  await writeThread(fx, [{ ts: SOURCE_TS, user: 'U1', text: 'greet the world' }]);
  const run = await newRun(fx);
  const taskId = run.task.id;
  await fx.tasks.update(taskId, { status });
  const work = createWorkDir(fx.home, taskId);
  await writeSuspended(work, { step, waitingFor: 'sign-off of plan round 1', postedAt: POSTED_AT, round: 1 });
  const channel = recordingChannel(fx.channel);
  const deps: PipelineDeps = { factory: factoryConfig(fx), project: fakeProject(), channel, agents: scriptedAgents(), tasks: fx.tasks, remote: fx.origin };
  const jobs: TaskJob[] = [];
  const dispatch = (job: TaskJob) => {
    jobs.push(job);
    return 'started' as never;
  };
  const value = planButtons(taskId, POSTED_AT)[0]!.value!;
  return { fx, taskId, work, channel, deps, jobs, dispatch, value };
}

describe('plan Go / Abandon clicks (FAC-33)', () => {
  it('Go by the requester writes the click record, updates the message and dispatches the task', async () => {
    const r = await planRig('btn-go');
    const outcome = await handleButton(r.deps, clickOf('factory.plan.go', 'U1', r.value), { dispatch: r.dispatch });
    assert.equal(outcome, 'applied');
    const record = await readSignOffClick(r.work);
    assert.equal(record?.decision, 'approve');
    assert.equal(record?.by, 'U1');
    assert.equal(record?.postedAt, POSTED_AT);
    assert.equal(r.channel.updates.length, 1);
    assert.match(r.channel.updates[0]!.text, /Go — approved by <@U1>/);
    assert.deepEqual(r.jobs.map((j) => j.taskId), [r.taskId]);
  });

  it('Abandon by the requester records a reject and dispatches the task', async () => {
    const r = await planRig('btn-abandon');
    const outcome = await handleButton(r.deps, clickOf('factory.plan.abandon', 'U1', r.value), { dispatch: r.dispatch });
    assert.equal(outcome, 'applied');
    assert.equal((await readSignOffClick(r.work))?.decision, 'reject');
    assert.match(r.channel.updates[0]!.text, /Abandon — closed by <@U1>/);
    assert.equal(r.jobs.length, 1);
  });

  it('a click by another user is ignored: no record, no update, no dispatch', async () => {
    const r = await planRig('btn-other');
    const outcome = await handleButton(r.deps, clickOf('factory.plan.go', 'U2', r.value), { dispatch: r.dispatch });
    assert.equal(outcome, 'ignored');
    assert.equal(await readSignOffClick(r.work), undefined);
    assert.equal(r.channel.updates.length, 0);
    assert.equal(r.jobs.length, 0);
  });

  it('a second click after the first is stale and dispatches nothing more', async () => {
    const r = await planRig('btn-twice');
    await handleButton(r.deps, clickOf('factory.plan.go', 'U1', r.value), { dispatch: r.dispatch });
    const again = await handleButton(r.deps, clickOf('factory.plan.go', 'U1', r.value), { dispatch: r.dispatch });
    assert.equal(again, 'stale');
    assert.equal(r.jobs.length, 1);
  });

  it('a task that is not waiting, or another postedAt, is stale', async () => {
    const notWaiting = await planRig('btn-stale-status', 'triaged');
    assert.equal(await handleButton(notWaiting.deps, clickOf('factory.plan.go', 'U1', notWaiting.value), { dispatch: notWaiting.dispatch }), 'stale');
    assert.equal(notWaiting.jobs.length, 0);
    assert.match(notWaiting.channel.updates[0]!.text, /already answered/);
    const other = await planRig('btn-stale-ts');
    const value = planButtons(other.taskId, '1734251999.000100')[0]!.value!;
    assert.equal(await handleButton(other.deps, clickOf('factory.plan.go', 'U1', value), { dispatch: other.dispatch }), 'stale');
    assert.equal(other.jobs.length, 0);
  });
});

describe('shutdown Confirm / Cancel clicks (FAC-33)', () => {
  async function shutdownRig(label: string) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    await writeShutdown(fx.home, THREAD, { requestedBy: 'U1', askedAt: 'now' });
    const channel = recordingChannel(fx.channel);
    let calls = 0;
    const deps: PipelineDeps = { factory: factoryConfig(fx), project: fakeProject(), channel, agents: scriptedAgents(), tasks: fx.tasks, remote: fx.origin, shutdown: async () => void calls++ };
    return { fx, channel, deps, calls: () => calls };
  }

  it('shutdownButtons: distinct confirm and cancel ids', () => {
    assert.deepEqual(shutdownButtons().map((b) => b.actionId), [SHUTDOWN_CONFIRM, SHUTDOWN_CANCEL]);
  });

  it('Confirm by the requester shuts down once, posts the message and replaces the buttons', async () => {
    const r = await shutdownRig('btn-sd-confirm');
    assert.equal(await handleButton(r.deps, clickOf(SHUTDOWN_CONFIRM, 'U1', '')), 'applied');
    assert.equal(r.calls(), 1);
    assert.deepEqual(r.fx.channel.posts.map((p) => p.text), [SHUTDOWN_MESSAGE]);
    assert.match(r.channel.updates[0]!.text, /Shutdown confirmed by <@U1>/);
    assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
    assert.equal(await handleButton(r.deps, clickOf(SHUTDOWN_CONFIRM, 'U1', '', '1734251300.000100')), 'stale');
    assert.equal(r.calls(), 1);
  });

  it('Cancel clears the request without shutting down', async () => {
    const r = await shutdownRig('btn-sd-cancel');
    assert.equal(await handleButton(r.deps, clickOf(SHUTDOWN_CANCEL, 'U1', '')), 'applied');
    assert.equal(r.calls(), 0);
    assert.match(r.channel.updates[0]!.text, /Shutdown cancelled by <@U1>/);
    assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
  });

  it('a click by another user does nothing and keeps the request', async () => {
    const r = await shutdownRig('btn-sd-other');
    assert.equal(await handleButton(r.deps, clickOf(SHUTDOWN_CONFIRM, 'U2', '')), 'ignored');
    assert.equal(r.calls(), 0);
    assert.equal(r.channel.updates.length, 0);
    assert.equal((await readShutdown(r.fx.home, THREAD))?.requestedBy, 'U1');
  });
});

describe('Go / Abandon on the intent gate (FAC-39)', () => {
  it('Go by the requester writes a click record for intent-sign-off and dispatches the task', async () => {
    const r = await planRig('btn-intent-go', 'waiting', 'intent-sign-off');
    const outcome = await handleButton(r.deps, clickOf('factory.plan.go', 'U1', r.value), { dispatch: r.dispatch });
    assert.equal(outcome, 'applied');
    const record = await readSignOffClick(r.work);
    assert.equal(record?.step, 'intent-sign-off');
    assert.equal(record?.decision, 'approve');
    assert.deepEqual(r.jobs.map((j) => j.taskId), [r.taskId]);
  });
});
