import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyStep, taskKeysIn, triggerMessage } from '../../src/steps/classify.js';
import type { ClassifyArtifact } from '../../src/steps/classify.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import {
  dataBlocks,
  makeFixture,
  newRun,
  okResult,
  scriptedAgents,
  THREAD,
  TS1,
  TS2,
} from '../fixture.js';
import type { Fixture, ScriptedAgents } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const MESSAGES = [
  { ts: TS1, user: 'U1', text: 'Please change FAC-1 somehow' },
  { ts: TS2, user: 'U2', text: '@bot force fac-1 from the plan step' },
];

async function rig(label: string, messages = MESSAGES, mentionTs: string | undefined = TS2) {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const ctx = await newRun(fx);
  const agents: ScriptedAgents = scriptedAgents();
  ctx.agents = agents;
  ctx.thread = THREAD;
  if (mentionTs !== undefined) ctx.mentionTs = mentionTs;
  const artifact: ThreadArtifact = { channel: THREAD.channel, threadTs: THREAD.threadTs, messages };
  await ctx.run.write('thread', artifact);
  return { fx, ctx, agents };
}

describe('classify — task keys and the triggering message (FAC-14)', () => {
  it('taskKeysIn finds keys case-insensitively on word boundaries, normalised and unique', () => {
    assert.deepEqual(taskKeysIn('force fac-12, then FAC-12 and FAC-3.', 'FAC'), ['FAC-12', 'FAC-3']);
    assert.deepEqual(taskKeysIn('XFAC-1 FAC-1x FAC- FAC-', 'FAC'), []);
    assert.deepEqual(taskKeysIn('no key here', 'FAC'), []);
  });

  it('triggerMessage is the message with the mention ts, else the last one', () => {
    assert.equal(triggerMessage(MESSAGES, TS1)?.user, 'U1');
    assert.equal(triggerMessage(MESSAGES, undefined)?.user, 'U2');
    assert.equal(triggerMessage(MESSAGES, 'unknown')?.user, 'U2');
    assert.equal(triggerMessage([], TS1), undefined);
  });
});

describe('classify — the step (FAC-14)', () => {
  it('a mention without a task key is a change and calls no agent', async () => {
    const { ctx, agents } = await rig('classify-nokey', [{ ts: TS1, user: 'U1', text: 'Make the greeting bigger' }], TS1);
    const result = await classifyStep.run(ctx);
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(ctx.requestType, 'change');
    assert.equal(agents.calls.length, 0);
    assert.equal(((await ctx.run.read('classify')) as ClassifyArtifact).type, 'change');
  });

  it('a key makes the agent classify the triggering message: controller', async () => {
    const { ctx, agents } = await rig('classify-controller');
    agents.queue('classify', okResult({ type: 'controller', reason: 'asks to force a task' }));
    assert.deepEqual(await classifyStep.run(ctx), { kind: 'continue' });
    assert.equal(ctx.requestType, 'controller');
    const request = agents.callsTo('classify')[0]!;
    assert.equal(request.access, 'none');
    assert.equal(request.tools, undefined);
    assert.match(dataBlocks(request.prompt, 'message')[0] ?? '', /force fac-1/);
    assert.deepEqual(await ctx.run.read('classify'), { type: 'controller', reason: 'asks to force a task', keys: ['FAC-1'] });
  });

  it('a key classified as change stays a change', async () => {
    const { ctx, agents } = await rig('classify-change');
    agents.queue('classify', okResult({ type: 'change', reason: 'a sign-off answer' }));
    await classifyStep.run(ctx);
    assert.equal(ctx.requestType, 'change');
  });

  it('an agent abort aborts the step', async () => {
    const { ctx, agents } = await rig('classify-abort');
    agents.queue('classify', { kind: 'abort', reason: 'unreadable' });
    const result = await classifyStep.run(ctx);
    assert.equal(result.kind, 'abort');
  });
});
