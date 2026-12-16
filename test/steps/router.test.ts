import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { routerStep, taskKeysIn, triggerMessage } from '../../src/steps/router.js';
import type { RouterArtifact } from '../../src/steps/router.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import { dataBlocks, factoryConfig, makeFixture, newRun, okResult, routed, scriptedAgents, TS1, TS2 } from '../fixture.js';
import type { AgentScript, Fixture } from '../fixture.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('router');
});
after(async () => {
  await fx.cleanup();
});

/** A thread whose last message names a task key, so a `controller` answer stands. */
const KEYED = [
  { ts: TS1, user: 'U1', text: 'Please change FAC-1 somehow' },
  { ts: TS2, user: 'U2', text: '@bot force fac-1 from the plan step' },
];

const MESSAGES = [
  { ts: TS1, user: 'U1', text: 'How big is the button? THREAD-MARKER-77' },
  { ts: TS2, user: 'U2', text: '<@BOT> please' },
];

async function route(script: AgentScript | undefined, options: { messages?: typeof MESSAGES; mentionTs?: string } = {}) {
  const ctx = await newRun(fx);
  ctx.factory = factoryConfig(fx);
  const agents = scriptedAgents();
  if (script !== undefined) agents.queue('router', script);
  ctx.agents = agents;
  if (options.mentionTs !== undefined) ctx.mentionTs = options.mentionTs;
  const thread: ThreadArtifact = { messages: options.messages ?? MESSAGES } as ThreadArtifact;
  await ctx.run.write('thread', thread);
  const result = await routerStep.run(ctx);
  return { ctx, agents, result, artifact: await ctx.run.read<RouterArtifact>('router') };
}

describe('router step (FACTORY_SPEC §4.2)', () => {
  for (const type of ['change', 'question', 'controller'] as const) {
    it(`routes a request as ${type}: sets ctx.requestType and writes the artifact`, async () => {
      const run = await route(routed(type, 'because'), { messages: KEYED });
      assert.deepEqual(run.result, { kind: 'continue' });
      assert.equal(run.ctx.requestType, type);
      assert.equal(run.artifact.type, type);
      assert.equal(run.artifact.reason, 'because');
      assert.equal(run.artifact.fallback, false);
    });
  }

  it('calls haiku without tools; the prompt holds the thread, the tasks and the mention ts', async () => {
    const run = await route(routed('question'), { mentionTs: TS2 });
    const call = run.agents.calls[0]!;
    assert.equal(call.step, 'router');
    assert.equal(call.model, 'haiku');
    assert.equal(call.access, 'none');
    assert.match(dataBlocks(call.prompt, 'thread').join('\n'), /THREAD-MARKER-77/);
    assert.equal(dataBlocks(call.prompt, 'tasks').length, 1);
    assert.ok(call.prompt.includes(TS2));
  });

  it('without a mention ts it classifies the thread as a whole', async () => {
    const run = await route(routed('change'));
    assert.match(run.agents.calls[0]!.prompt, /classify the thread as a whole/);
  });

  const fallbacks: [string, AgentScript][] = [
    ['an unknown type', okResult({ type: 'poem', reason: 'x' })],
    ['a malformed output', okResult('nonsense')],
    ['an agent abort', { kind: 'abort', reason: 'cannot say' }],
    ['an agent error', { kind: 'error', message: 'boom' }],
  ];
  for (const [label, script] of fallbacks) {
    it(`falls back to change on ${label}`, async () => {
      const run = await route(script);
      assert.deepEqual(run.result, { kind: 'continue' });
      assert.equal(run.ctx.requestType, 'change');
      assert.equal(run.artifact.type, 'change');
      assert.equal(run.artifact.fallback, true);
      assert.notEqual(run.artifact.reason, '');
    });
  }

  it('the prompt lists the task keys the mentioning message names', async () => {
    const run = await route(routed('controller'), { messages: KEYED, mentionTs: TS2 });
    assert.match(run.agents.calls[0]!.prompt, /task keys the mentioning message names: FAC-1/);
  });

  it('falls back to change when controller is chosen but the mentioning message names no task key', async () => {
    const run = await route(routed('controller'), { mentionTs: TS2 });
    assert.equal(run.ctx.requestType, 'change');
    assert.equal(run.artifact.type, 'change');
    assert.equal(run.artifact.fallback, true);
  });

  it('an empty thread is a change without an agent call', async () => {
    const run = await route(undefined, { messages: [] });
    assert.equal(run.ctx.requestType, 'change');
    assert.equal(run.agents.calls.length, 0);
  });
});

describe('router — task keys and the triggering message (FAC-14)', () => {
  it('taskKeysIn finds keys case-insensitively on word boundaries, normalised and unique', () => {
    assert.deepEqual(taskKeysIn('force fac-12, then FAC-12 and FAC-3.', 'FAC'), ['FAC-12', 'FAC-3']);
    assert.deepEqual(taskKeysIn('XFAC-1 FAC-1x FAC- FAC-', 'FAC'), []);
    assert.deepEqual(taskKeysIn('no key here', 'FAC'), []);
  });

  it('triggerMessage is the message with the mention ts, else the last one', () => {
    assert.equal(triggerMessage(KEYED, TS1)?.user, 'U1');
    assert.equal(triggerMessage(KEYED, undefined)?.user, 'U2');
    assert.equal(triggerMessage(KEYED, 'unknown')?.user, 'U2');
    assert.equal(triggerMessage([], TS1), undefined);
  });
});
