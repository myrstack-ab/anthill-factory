import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toolsFor } from '../../src/agents/runner.js';
import { createInvestigateStep, investigateMessage } from '../../src/steps/investigate.js';
import type { InvestigateArtifact } from '../../src/steps/investigate.js';
import { factoryConfig, makeFixture, newRun, okResult, scriptedAgents } from '../fixture.js';
import type { AgentScript, Fixture } from '../fixture.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('investigate');
});
after(async () => {
  await fx.cleanup();
});

async function runStep(script: AgentScript) {
  const ctx = await newRun(fx);
  ctx.factory = factoryConfig(fx);
  const agents = scriptedAgents().queue('investigate', script);
  ctx.agents = agents;
  const result = await createInvestigateStep({ remote: fx.origin }).run(ctx);
  return { ctx, agents, result };
}

describe('investigateMessage', () => {
  it('posts the answer, then the sources when there are any', () => {
    assert.equal(investigateMessage('FAC-1', ' It is 40px. ', []), 'FAC-1: It is 40px.');
    assert.equal(investigateMessage('FAC-1', 'A', ['a.ts:3', 'b.md:9']), 'FAC-1: A\n\nSources: a.ts:3, b.md:9');
  });
});

describe('investigate step (FACTORY_SPEC §4.2)', () => {
  it('asks a read-only Sonnet agent in the clone, writes the artifact and posts the answer', async () => {
    const run = await runStep(okResult({ answer: 'The greeting is hello.', sources: ['greet.js:2'] }));
    assert.deepEqual(run.result, { kind: 'continue' });
    const call = run.agents.calls[0]!;
    assert.equal(call.step, 'investigate');
    assert.equal(call.access, 'read');
    assert.equal(call.model, 'sonnet');
    assert.ok(call.cwd !== undefined && call.cwd !== '');
    assert.equal(call.tools, undefined);
    assert.deepEqual(toolsFor('read'), ['Read', 'Glob', 'Grep']);
    const artifact = await run.ctx.run.read<InvestigateArtifact>('investigate');
    assert.equal(artifact.answer, 'The greeting is hello.');
    assert.deepEqual(artifact.sources, ['greet.js:2']);
    const posted = fx.channel.posts.at(-1)!.text;
    assert.match(posted, new RegExp(`^${run.ctx.task.id}: The greeting is hello\\.\\n\\nSources: greet\\.js:2`));
  });

  it('aborts on an empty answer', async () => {
    const run = await runStep(okResult({ answer: '  ', sources: [] }));
    assert.deepEqual(run.result, { kind: 'abort', reason: 'investigate returned no answer' });
  });

  it('an agent abort aborts the step', async () => {
    const run = await runStep({ kind: 'abort', reason: 'not the project' });
    assert.equal(run.result.kind, 'abort');
    assert.match((run.result as { reason: string }).reason, /investigate gave up/);
  });
});
