import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toolsFor } from '../../src/agents/runner.js';
import { createInvestigateStep, investigateMessage, questionBlock } from '../../src/steps/investigate.js';
import type { InvestigateArtifact } from '../../src/steps/investigate.js';
import { dataBlocks, factoryConfig, makeFixture, newRun, okResult, scriptedAgents, TS1, TS2 } from '../fixture.js';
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
    assert.deepEqual(call.readers, { model: 'haiku' }, 'reader agents on models.reader (SURVEY_SPEC.md §5)');
    assert.match(call.prompt, /`reader` agent/);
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

describe('investigate step without a task', () => {
  const MESSAGES = [
    { ts: TS1, user: 'U1', text: 'How big is the button? QUESTION-MARKER-5' },
    { ts: TS2, user: 'U2', text: 'Also, when is it shown?' },
  ];

  async function runNoTask(mentionTs: string | undefined, withThread = true) {
    const ctx = await newRun(fx);
    ctx.factory = factoryConfig(fx);
    delete (ctx as { task?: unknown }).task;
    if (mentionTs !== undefined) ctx.mentionTs = mentionTs;
    if (withThread) await ctx.run.write('thread', { messages: MESSAGES });
    const agents = scriptedAgents().queue('investigate', okResult({ answer: 'It is 40px.', sources: ['a.css:3'] }));
    ctx.agents = agents;
    const before = fx.channel.posts.length;
    const result = await createInvestigateStep({ remote: fx.origin }).run(ctx);
    return { ctx, agents, result, posts: fx.channel.posts.slice(before) };
  }

  it('uses the same call, puts the question in a data block and posts without an id prefix', async () => {
    const run = await runNoTask(TS2);
    assert.deepEqual(run.result, { kind: 'continue' });
    const call = run.agents.calls[0]!;
    assert.equal(call.step, 'investigate');
    assert.equal(call.access, 'read');
    assert.equal(call.model, 'sonnet');
    const block = dataBlocks(call.prompt, 'task').join('\n');
    assert.match(block, /Also, when is it shown\?/);
    assert.match(block, /QUESTION-MARKER-5/);
    assert.equal(run.posts.length, 1);
    assert.match(run.posts[0]!.text, /^It is 40px\.\n\nSources: a\.css:3/);
    assert.equal((await run.ctx.run.read<InvestigateArtifact>('investigate')).answer, 'It is 40px.');
  });

  it('gives only the thread when the mentioned message is not in it', () => {
    const block = questionBlock({ messages: MESSAGES } as never, 'nope');
    assert.doesNotMatch(block, /answer this one/);
    assert.match(block, /QUESTION-MARKER-5/);
  });

  it('throws with neither a task nor a thread artifact', async () => {
    await assert.rejects(runNoTask(TS1, false), /no task/);
  });
});
