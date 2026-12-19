import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { routerSchemaFor, routerStep, taskKeysIn, triggerMessage } from '../../src/steps/router.js';
import type { RouterArtifact } from '../../src/steps/router.js';
import { readQuestion, writeQuestion } from '../../src/work/order.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import { dataBlocks, factoryConfig, fakeProject, makeFixture, newRun, okResult, routed, scriptedAgents, TS1, TS2 } from '../fixture.js';
import type { AgentScript, Fixture } from '../fixture.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('router');
});
after(async () => {
  await fx.cleanup();
});

/** A thread no task was filed from. */
const ELSEWHERE = { channel: 'C0123ABCD', threadTs: '1734999999.000100' };

/** A thread whose last message names a task key, so a `controller` answer stands. */
const KEYED = [
  { ts: TS1, user: 'U1', text: 'Please change FAC-1 somehow' },
  { ts: TS2, user: 'U2', text: '@bot force fac-1 from the plan step' },
];

const MESSAGES = [
  { ts: TS1, user: 'U1', text: 'How big is the button? THREAD-MARKER-77' },
  { ts: TS2, user: 'U2', text: '<@BOT> please' },
];

async function route(script: AgentScript | undefined, options: { messages?: typeof MESSAGES; mentionTs?: string; thread?: typeof ELSEWHERE; project?: string } = {}) {
  const ctx = await newRun(fx, options.project !== undefined ? { project: fakeProject({ name: options.project }) } : {});
  ctx.factory = factoryConfig(fx);
  if (options.thread !== undefined) ctx.thread = options.thread;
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

  it('the prompt says what the factory knows of each task the mentioning message names', async () => {
    const run = await route(routed('controller'), { messages: KEYED, mentionTs: TS2 });
    const named = JSON.parse(dataBlocks(run.agents.calls[0]!.prompt, 'named')[0]!) as Record<string, unknown>[];
    assert.equal(named.length, 1);
    assert.equal(named[0]!.id, 'FAC-1');
    assert.equal(named[0]!.found, true);
    assert.equal(named[0]!.title, 'Greet the whole world');
    assert.equal(named[0]!.status, 'triaged');
    assert.equal(named[0]!.fromThisThread, true);
  });

  it('controller stands without a key in a thread that has tasks, and in one that has none', async () => {
    assert.equal((await route(routed('controller'), { mentionTs: TS2 })).ctx.requestType, 'controller');
    const run = await route(routed('controller'), { mentionTs: TS2, thread: ELSEWHERE });
    assert.equal(run.ctx.requestType, 'controller');
    assert.equal(run.artifact.fallback, false);
  });

  it('a failed router falls back to controller when the message names a filed task of another thread', async () => {
    const failed: AgentScript = { kind: 'error', message: 'boom' };
    assert.equal((await route(failed, { messages: KEYED, thread: ELSEWHERE })).ctx.requestType, 'controller');
    assert.equal((await route(failed, { messages: KEYED })).ctx.requestType, 'change');
    const unknown = [{ ts: TS1, user: 'U1', text: 'implement FAC-999' }];
    assert.equal((await route(failed, { messages: unknown, thread: ELSEWHERE })).ctx.requestType, 'change');
  });

  it('the prompt carries the open question of the controller; any other request type drops it', async () => {
    await writeQuestion(fx.home, ELSEWHERE, { question: 'Force it? QUESTION-MARKER', keys: ['FAC-1'] });
    const answered = await route(routed('controller'), { mentionTs: TS2, thread: ELSEWHERE });
    assert.match(dataBlocks(answered.agents.calls[0]!.prompt, 'question').join(), /QUESTION-MARKER/);
    assert.equal(answered.ctx.requestType, 'controller');
    assert.notEqual(await readQuestion(fx.home, ELSEWHERE), undefined);
    assert.equal((await route({ kind: 'error', message: 'boom' }, { mentionTs: TS2, thread: ELSEWHERE })).ctx.requestType, 'controller');
    assert.notEqual(await readQuestion(fx.home, ELSEWHERE), undefined, 'a failed router keeps the question');
    await route(routed('change'), { mentionTs: TS2, thread: ELSEWHERE });
    assert.equal(await readQuestion(fx.home, ELSEWHERE), undefined);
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

describe('router — the debug request type (FACTORY_DEBUG_SPEC.md §2, §3)', () => {
  const DEBUG_RULE = /`debug` \(this project only\)/;

  it('in anthill-factory the schema accepts debug, the prompt has its rule and a debug answer stands', async () => {
    assert.equal(routerSchemaFor(true).safeParse({ type: 'debug', reason: 'r' }).success, true);
    const run = await route(routed('debug', 'diagnose'), { project: 'anthill-factory', mentionTs: TS2 });
    assert.match(run.agents.calls[0]!.prompt, DEBUG_RULE);
    assert.equal(run.ctx.requestType, 'debug');
    assert.deepEqual({ type: run.artifact.type, fallback: run.artifact.fallback }, { type: 'debug', fallback: false });
  });

  it('elsewhere the schema rejects debug, the prompt lacks its rule and a debug answer falls back', async () => {
    assert.equal(routerSchemaFor(false).safeParse({ type: 'debug', reason: 'r' }).success, false);
    const run = await route(routed('debug'), { mentionTs: TS2 });
    assert.doesNotMatch(run.agents.calls[0]!.prompt, /`debug`/);
    assert.equal(run.ctx.requestType, 'change');
    assert.equal(run.artifact.fallback, true);
  });
});

describe('router — the product-debug request type (mutually exclusive with debug)', () => {
  const RULE = /`product-debug`/;

  it('outside the factory the schema accepts product-debug, the prompt has its rule and the answer stands', async () => {
    assert.equal(routerSchemaFor(false).safeParse({ type: 'product-debug', reason: 'r' }).success, true);
    const run = await route(routed('product-debug', 'diagnose'), { mentionTs: TS2 });
    assert.match(run.agents.calls[0]!.prompt, RULE);
    assert.equal(run.ctx.requestType, 'product-debug');
    assert.equal(run.artifact.fallback, false);
  });

  it('in anthill-factory the schema rejects product-debug, the prompt lacks its rule and the answer falls back', async () => {
    assert.equal(routerSchemaFor(true).safeParse({ type: 'product-debug', reason: 'r' }).success, false);
    const run = await route(routed('product-debug'), { project: 'anthill-factory', mentionTs: TS2 });
    assert.doesNotMatch(run.agents.calls[0]!.prompt, RULE);
    assert.equal(run.ctx.requestType, 'change');
    assert.equal(run.artifact.fallback, true);
  });
});

describe('router step — trigger rule workflow (FAC-43)', () => {
  it('uses ctx.workflow without calling the agent', async () => {
    const ctx = await newRun(fx);
    ctx.factory = factoryConfig(fx);
    const agents = scriptedAgents();
    ctx.agents = agents;
    ctx.workflow = 'product-debug';
    await ctx.run.write('thread', { messages: MESSAGES } as ThreadArtifact);
    const result = await routerStep.run(ctx);
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(ctx.requestType, 'product-debug');
    assert.deepEqual(await ctx.run.read<RouterArtifact>('router'), { type: 'product-debug', reason: 'trigger rule', fallback: false, costUsd: 0 });
    assert.equal(agents.calls.length, 0);
  });
});
