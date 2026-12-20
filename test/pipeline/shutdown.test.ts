import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createThreadPipeline } from '../../src/pipeline/thread.js';
import { isShutdownConfirmation, SHUTDOWN_CANCELLED_MESSAGE, SHUTDOWN_MESSAGE } from '../../src/pipeline/shutdown.js';
import { readShutdown, writeShutdown } from '../../src/work/order.js';
import { makeFixture, pipelineDeps, postTexts, scriptedAgents, THREAD, TS1, writeThread } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

describe('isShutdownConfirmation (FAC-29)', () => {
  for (const text of ['<@U1> yes', '<@U1> YES', 'Yes <@U1>', '<@U1|factory>  yEs ']) {
    it(`accepts ${JSON.stringify(text)}`, () => assert.equal(isShutdownConfirmation(text), true));
  }
  for (const text of ['yes', '<@U1> yes please', '<@U1> no', '<@U1> yes.', '<@U1>', '']) {
    it(`rejects ${JSON.stringify(text)}`, () => assert.equal(isShutdownConfirmation(text), false));
  }
});

describe('the pipeline checks a pending shutdown (FAC-29)', () => {
  async function rig(label: string, text: string, options: { pending?: boolean; user?: string } = {}) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: options.user ?? 'U1', text }]);
    if (options.pending !== false) await writeShutdown(fx.home, THREAD, { requestedBy: 'U1', askedAt: 'now' });
    const agents = scriptedAgents();
    let calls = 0;
    const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents), shutdown: async () => void calls++ });
    return { fx, agents, pipeline, calls: () => calls };
  }

  it('a "yes" with a mention from the requester shuts down, with no agent call', async () => {
    const r = await rig('shutdown-yes', '<@UBOT> YeS');
    const result = await r.pipeline.run(THREAD, { runTs: TS1 });
    assert.equal(r.calls(), 1);
    assert.deepEqual(postTexts(r.fx), [SHUTDOWN_MESSAGE]);
    assert.equal(r.agents.calls.length, 0);
    assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
  });

  for (const [name, text, user] of [
    ['yes without a mention', 'yes', 'U1'],
    ['a mention with another word', '<@UBOT> stop', 'U1'],
    ['a confirmation from another user', '<@UBOT> yes', 'U2'],
  ] as const) {
    it(`${name} does not shut down and cancels`, async () => {
      const r = await rig(`shutdown-${name.replace(/\W+/g, '-')}`, text, { user });
      r.agents.queue('controller', { ok: false, reason: 'no model in this test' } as never);
      await r.pipeline.run(THREAD, { runTs: TS1 });
      assert.equal(r.calls(), 0);
      assert.ok(postTexts(r.fx).includes(SHUTDOWN_CANCELLED_MESSAGE));
      assert.equal(await readShutdown(r.fx.home, THREAD), undefined);
    });
  }

  it('a "yes" with no pending confirmation does not shut down', async () => {
    const r = await rig('shutdown-none', '<@UBOT> yes', { pending: false });
    await r.pipeline.run(THREAD, { runTs: TS1 });
    assert.equal(r.calls(), 0);
    assert.ok(!postTexts(r.fx).includes(SHUTDOWN_CANCELLED_MESSAGE));
    assert.ok(!postTexts(r.fx).includes(SHUTDOWN_MESSAGE));
  });

  it('a "yes" in a different thread does not shut down', async () => {
    const r = await rig('shutdown-other', '<@UBOT> yes', { pending: false });
    await writeShutdown(r.fx.home, { channel: THREAD.channel, threadTs: '1.000001' }, { requestedBy: 'U1', askedAt: 'now' });
    await r.pipeline.run(THREAD, { runTs: TS1 });
    assert.equal(r.calls(), 0);
  });
});
