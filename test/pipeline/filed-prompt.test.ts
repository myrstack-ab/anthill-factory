import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { TASK_OK, TASK_REMOVE, TASK_SUSPEND, filedButtons, parseTaskValue } from '../../src/channel/buttons.js';
import { clickFrom } from '../../src/channel/slack.js';
import type { ButtonClick } from '../../src/channel/slack.js';
import { handleButton } from '../../src/pipeline/buttons.js';
import { filedPromptText, postFiledPrompt } from '../../src/pipeline/filed-prompt.js';
import { closeRunSignal, openRunSignal } from '../../src/runs/stop.js';
import type { PipelineDeps } from '../../src/pipeline/task.js';
import type { TaskStatus } from '../../src/types.js';
import { factoryConfig, fakeProject, makeFixture, recordingChannel, scriptedAgents, THREAD } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const CHANNELS = new Set([THREAD.channel]);

function clickOf(actionId: string, taskId: string, user = 'U2'): ButtonClick {
  const body = {
    type: 'block_actions',
    user: { id: user },
    channel: { id: THREAD.channel },
    container: { message_ts: '1734251110.000100' },
    message: { ts: '1734251110.000100', thread_ts: THREAD.threadTs },
    actions: [{ action_id: actionId, value: JSON.stringify({ task: taskId }), action_ts: '1734251200.000100' }],
  };
  const click = clickFrom(body, CHANNELS);
  assert.ok(click !== undefined);
  return click;
}

async function rig(label: string, status: TaskStatus) {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const task = await fx.tasks.create({ title: 'Greet', type: 'feature', project: 'anthill-factory', source: 'slack:C/1/1', description: 'd', status });
  const channel = recordingChannel(fx.channel);
  const deps: PipelineDeps = { factory: factoryConfig(fx), project: fakeProject(), channel, agents: scriptedAgents(), tasks: fx.tasks, remote: fx.origin };
  const cancelled: string[] = [];
  const cancel = (id: string): boolean => (cancelled.push(id), true);
  return { fx, id: task.id, channel, deps, cancelled, cancel };
}

describe('filed-task prompt (FAC-54)', () => {
  it('posts one message with exactly Suspend, Remove and OK, each carrying the task', async () => {
    const r = await rig('fp-post', 'triaged');
    await postFiledPrompt(r.channel, THREAD, { id: 'FAC-3', type: 'bug', title: 'Fix', after: ['FAC-1', 'FAC-2'] });
    assert.equal(r.channel.sent.length, 1);
    const sent = r.channel.sent[0]!;
    assert.ok(sent.text.startsWith('Filed FAC-3 (bug): Fix — after FAC-1, FAC-2\n'));
    assert.equal(sent.text, filedPromptText({ id: 'FAC-3', type: 'bug', title: 'Fix', after: ['FAC-1', 'FAC-2'] }));
    assert.deepEqual(sent.options?.buttons?.map((b) => [b.actionId, b.label, b.value]), [
      [TASK_SUSPEND, 'Suspend', '{"task":"FAC-3"}'],
      [TASK_REMOVE, 'Remove', '{"task":"FAC-3"}'],
      [TASK_OK, 'OK', '{"task":"FAC-3"}'],
    ]);
    assert.deepEqual(filedButtons('FAC-3'), sent.options?.buttons);
  });

  it('parseTaskValue rejects a malformed value', () => {
    assert.equal(parseTaskValue('nope'), undefined);
    assert.equal(parseTaskValue('{"task":3}'), undefined);
    assert.deepEqual(parseTaskValue('{"task":"FAC-1"}'), { task: 'FAC-1' });
  });

  it('Suspend on a triaged task cancels the queued job, writes the stop marker and blocks it', async () => {
    const r = await rig('fp-suspend', 'triaged');
    const outcome = await handleButton(r.deps, clickOf(TASK_SUSPEND, r.id), { cancel: r.cancel });
    assert.equal(outcome, 'applied');
    assert.deepEqual(r.cancelled, [r.id]);
    const task = await r.fx.tasks.read(r.id);
    assert.equal(task.status, 'blocked');
    assert.ok(task.log.some((l) => l.includes('suspended by U2') && l.includes('pending run cancelled')));
    assert.ok(existsSync(join(r.fx.home, 'work', r.id, 'stopped.json')));
    assert.match(r.channel.updates[0]!.text, /suspended by <@U2>/);
  });

  it('Suspend on a running task aborts its run signal', async () => {
    const r = await rig('fp-suspend-run', 'in-progress');
    const signal = openRunSignal(r.id);
    try {
      await handleButton(r.deps, clickOf(TASK_SUSPEND, r.id), { cancel: r.cancel });
      assert.equal(signal.aborted, true);
      assert.equal((await r.fx.tasks.read(r.id)).status, 'blocked');
    } finally {
      closeRunSignal(r.id);
    }
  });

  it('Suspend on a done task is stale and changes nothing', async () => {
    const r = await rig('fp-suspend-done', 'done');
    assert.equal(await handleButton(r.deps, clickOf(TASK_SUSPEND, r.id), { cancel: r.cancel }), 'stale');
    assert.equal((await r.fx.tasks.read(r.id)).status, 'done');
    assert.deepEqual(r.cancelled, []);
  });

  it('Remove cancels the job and discards the task', async () => {
    const r = await rig('fp-remove', 'triaged');
    assert.equal(await handleButton(r.deps, clickOf(TASK_REMOVE, r.id), { cancel: r.cancel }), 'applied');
    assert.deepEqual(r.cancelled, [r.id]);
    const task = await r.fx.tasks.read(r.id);
    assert.equal(task.status, 'discarded');
    assert.ok(task.log.some((l) => l.includes('removed by U2')));
    assert.match(r.channel.updates[0]!.text, /removed by <@U2>/);
  });

  it('Remove on a task with a live run stops that run first', async () => {
    const r = await rig('fp-remove-run', 'in-progress');
    const signal = openRunSignal(r.id);
    try {
      await handleButton(r.deps, clickOf(TASK_REMOVE, r.id), { cancel: r.cancel });
      assert.equal(signal.aborted, true);
      assert.equal((await r.fx.tasks.read(r.id)).status, 'discarded');
    } finally {
      closeRunSignal(r.id);
    }
  });

  it('Remove in validation is refused', async () => {
    const r = await rig('fp-remove-val', 'validation');
    assert.equal(await handleButton(r.deps, clickOf(TASK_REMOVE, r.id), { cancel: r.cancel }), 'stale');
    assert.equal((await r.fx.tasks.read(r.id)).status, 'validation');
    assert.match(r.channel.updates[0]!.text, /open pull request/);
    assert.deepEqual(r.cancelled, []);
  });

  it('OK hides the buttons and changes nothing', async () => {
    const r = await rig('fp-ok', 'in-progress');
    const signal = openRunSignal(r.id);
    try {
      const before = await r.fx.tasks.read(r.id);
      assert.equal(await handleButton(r.deps, clickOf(TASK_OK, r.id), { cancel: r.cancel }), 'applied');
      assert.deepEqual(await r.fx.tasks.read(r.id), before);
      assert.deepEqual(r.cancelled, []);
      assert.equal(signal.aborted, false);
      assert.equal(r.channel.updates.length, 1);
      assert.ok(!existsSync(join(r.fx.home, 'work', r.id, 'stopped.json')));
    } finally {
      closeRunSignal(r.id);
    }
  });

  it('a click for a missing task is stale', async () => {
    const r = await rig('fp-missing', 'triaged');
    assert.equal(await handleButton(r.deps, clickOf(TASK_OK, 'FAC-99'), {}), 'stale');
  });
});
