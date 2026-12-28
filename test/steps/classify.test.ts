import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifySchema } from '../../src/steps/classify.js';
import type { ClassifyArtifact } from '../../src/steps/classify.js';
import { classifyStep } from '../../src/steps/classify.js';
import { addWorkspace, applyChange, GOOD_CHANGE, makeFixture, newRun, okResult, scriptedAgents } from '../fixture.js';
import { outputJsonSchema } from '../../src/agents/runner.js';
import type { Fixture } from '../fixture.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('classify');
});
after(async () => {
  await fx.cleanup();
});

async function ready() {
  const ctx = await newRun(fx);
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, GOOD_CHANGE);
  await ctx.run.write('implement', { summary: 'Changed the greeting.', attempt: 1, findingsFrom: null, costUsd: 0 });
  return ctx;
}

describe('classify step (FACTORY_SPEC §7.6)', () => {
  it('its schema accepts several types and rejects an unknown one', () => {
    assert.equal(classifySchema.safeParse({ changeTypes: ['ui', 'feature'], reason: 'x' }).success, true);
    assert.equal(classifySchema.safeParse({ changeTypes: ['ui', 'performance'], reason: 'x' }).success, false);
  });

  it('its schema can be sent to the SDK as JSON Schema', () => {
    assert.doesNotThrow(() => outputJsonSchema(classifySchema));
  });

  it('writes a multi-type classification with a proposal', async () => {
    const ctx = await ready();
    ctx.agents = scriptedAgents().queue('classify', okResult({ changeTypes: ['ui', 'feature', 'ui'], proposedTypes: ['telemetry'], reason: 'x' }));
    const result = await classifyStep.run(ctx);
    assert.deepEqual(result, { kind: 'continue' });
    const artifact = await ctx.run.read<ClassifyArtifact>('classify');
    assert.deepEqual(artifact.changeTypes, ['ui', 'feature']);
    assert.deepEqual(artifact.proposedTypes, ['telemetry']);
  });

  it('the agent is read-only with git read-only, and sees the changed files and the summary', async () => {
    const ctx = await ready();
    const agents = scriptedAgents().queue('classify', okResult({ changeTypes: ['fix'], reason: 'x' }));
    ctx.agents = agents;
    await classifyStep.run(ctx);
    const call = agents.callsTo('classify')[0]!;
    assert.equal(call.access, 'read');
    assert.equal(call.gitReadOnly, true);
    assert.ok(call.prompt.includes('src/greet.js'));
    assert.ok(call.prompt.includes('Changed the greeting.'));
  });
});
