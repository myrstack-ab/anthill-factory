import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createInteractiveStep, sessionModel } from '../../src/steps/interactive.js';
import type { LaunchInput } from '../../src/session/manager.js';
import { createThreadPipeline } from '../../src/pipeline/thread.js';
import { factoryConfig, makeFixture, okResult, pipelineDeps, scriptedAgents, THREAD, TS1, writeThread } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

describe('sessionModel (FAC-3)', () => {
  it('uses the model the message names, sonnet otherwise', async () => {
    const fx = await makeFixture('session-model-pick');
    fixtures.push(fx);
    const cfg = factoryConfig(fx);
    assert.equal(sessionModel('start a session with opus', cfg), 'opus');
    assert.equal(sessionModel('Interactive please, HAIKU is fine', cfg), 'haiku');
    assert.equal(sessionModel('start an interactive session', cfg), 'sonnet');
    assert.equal(sessionModel('a sonnetist poem', cfg), 'sonnet');
  });
});

describe('the session launch step (FAC-3)', () => {
  it('a router answer session launches a session for the thread with the named model', async () => {
    const fx = await makeFixture('session-step');
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'open an interactive session with opus' }]);
    const agents = scriptedAgents();
    agents.queue('router', okResult({ type: 'session', reason: 'asks for a session' }));
    const launched: LaunchInput[] = [];
    const deps = { ...pipelineDeps(fx, agents), sessions: { launch: async (input: LaunchInput) => (launched.push(input), true) } };
    const result = await createThreadPipeline(deps).run(THREAD, { runTs: TS1 });
    assert.equal(result.ending.kind, 'completed');
    assert.equal(launched.length, 1);
    assert.deepEqual(launched[0]!.thread, THREAD);
    assert.equal(launched[0]!.model, 'opus');
    assert.equal(launched[0]!.requestedBy, 'U1');
    assert.deepEqual(result.filed, []);
    assert.equal(agents.callsTo('extract').length, 0);
  });

  it('stops without a session manager', async () => {
    const fx = await makeFixture('session-step-none');
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'interactive session please' }]);
    const agents = scriptedAgents();
    agents.queue('router', okResult({ type: 'session', reason: 'x' }));
    const result = await createThreadPipeline(pipelineDeps(fx, agents)).run(THREAD, { runTs: TS1 });
    assert.equal(result.ending.kind, 'stopped');
    assert.equal(typeof createInteractiveStep({}).run, 'function');
  });
});
