import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import type { ThreadMessage } from '../../src/channel/channel.js';
import { createThreadRunDir } from '../../src/runs/rundir.js';
import { createProductDebugStep, debugContextSection, PRODUCT_DEBUG_NOT_IN_PROJECT } from '../../src/steps/product-debug.js';
import type { ProductDebugArtifact } from '../../src/steps/product-debug.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import type { RunContext, StepResult } from '../../src/types.js';
import { dataBlocks, factoryConfig, fakeProject, makeFixture, okResult, scriptedAgents, THREAD, TS1, TS2, tsPlus, writeThread } from '../fixture.js';
import type { AgentScript, AnyAgentRequest, Fixture } from '../fixture.js';
import type { ProjectConfig } from '../../src/config.js';

let fx: Fixture;
const MESSAGES: ThreadMessage[] = [
  { ts: TS1, user: 'U1', text: 'The export crashes. THREAD-MARKER-31' },
  { ts: TS2, user: 'U2', text: '@bot please debug the export crash MENTION-MARKER-58' },
];
const ANSWER = { diagnosis: 'DIAGNOSIS-TEXT null deref', evidence: ['src/export.ts:40'], nextSteps: ['NEXT-A'] };

before(async () => {
  fx = await makeFixture('product-debug');
  await writeThread(fx, MESSAGES);
});
after(async () => {
  await fx.cleanup();
});

let counter = 0;

async function runStep(script: AgentScript | undefined, options: { project?: ProjectConfig; factoryModel?: string } = {}) {
  counter += 1;
  const mentionTs = tsPlus(TS2, counter);
  const messages = MESSAGES.map((m) => (m.ts === TS2 ? { ...m, ts: mentionTs } : m));
  const run = await createThreadRunDir(fx.home, mentionTs);
  await run.write('thread', { messages } as ThreadArtifact);
  const agents = scriptedAgents();
  let cwd: string | undefined;
  let existed = false;
  if (script !== undefined) {
    agents.queue('product-debug', async (req) => {
      cwd = req.cwd;
      existed = cwd !== undefined && existsSync(cwd);
      return typeof script === 'function' ? script(req) : script;
    });
  }
  const factory = factoryConfig(fx);
  if (options.factoryModel !== undefined) factory.models = { ...factory.models, 'product-debug': options.factoryModel };
  const ctx: RunContext = { factory, project: options.project ?? fakeProject(), channel: fx.channel, thread: THREAD, tasks: fx.tasks, agents, run, rewinds: 0, mentionTs };
  const posted = fx.channel.posts.length;
  const result: StepResult = await createProductDebugStep({ remote: fx.origin }).run(ctx);
  const artifact = (await run.has('product-debug')) ? await run.read<ProductDebugArtifact>('product-debug') : undefined;
  return { ctx, agents, result, artifact, cwd, existed, posts: fx.channel.posts.slice(posted).map((p) => p.text) };
}

describe('product-debug — the step', () => {
  it('aborts in the factory project, with no agent call', async () => {
    const run = await runStep(undefined, { project: fakeProject({ name: 'anthill-factory' }) });
    assert.deepEqual(run.result, { kind: 'abort', reason: PRODUCT_DEBUG_NOT_IN_PROJECT });
    assert.equal(run.agents.calls.length, 0);
  });

  it('asks a read-only agent with the mention and the thread as instructions, and posts the diagnosis', async () => {
    const run = await runStep(okResult(ANSWER));
    const req = run.agents.calls[0] as AnyAgentRequest & { tools?: { name: string }[] };
    assert.equal(run.result.kind, 'continue');
    assert.equal(req.step, 'product-debug');
    assert.equal(req.access, 'read');
    assert.deepEqual(req.tools?.map((t) => t.name), ['git']);
    assert.ok(run.existed);
    assert.match(dataBlocks(req.prompt, 'request').join('\n'), /MENTION-MARKER-58/);
    assert.match(dataBlocks(req.prompt, 'thread').join('\n'), /THREAD-MARKER-31/);
    assert.equal(run.artifact?.diagnosis, ANSWER.diagnosis);
    assert.equal(run.posts.length, 1);
    assert.ok(run.posts[0]!.startsWith('Status: diagnosis found; no fix proposed'));
    assert.match(run.posts[0]!, /DIAGNOSIS-TEXT/);
    assert.match(run.posts[0]!, /src\/export\.ts:40/);
    assert.match(run.posts[0]!, /NEXT-A/);
    assert.equal(existsSync(run.cwd ?? ''), false, 'the worktree is removed');
  });

  it('injects the project debug context, and leaves the section out when absent', async () => {
    const withContext = await runStep(okResult(ANSWER), { project: fakeProject({ debug: { context: '  Read docs/ARCH-MARKER.md first.  ' } }) });
    const prompt = withContext.agents.calls[0]!.prompt;
    assert.match(prompt, /## Project debugging instructions\nRead docs\/ARCH-MARKER\.md first\./);
    const without = await runStep(okResult(ANSWER));
    assert.doesNotMatch(without.agents.calls[0]!.prompt, /Project debugging instructions/);
  });

  it('uses sonnet by default, the factory.yml value, and the project model over both', async () => {
    const modelOf = (r: Awaited<ReturnType<typeof runStep>>) => {
      const req = r.agents.calls[0] as AnyAgentRequest & { readers?: { model: string } };
      return [req.model, req.readers?.model];
    };
    assert.deepEqual(modelOf(await runStep(okResult(ANSWER))), ['sonnet', 'sonnet']);
    assert.deepEqual(modelOf(await runStep(okResult(ANSWER), { factoryModel: 'haiku' })), ['haiku', 'haiku']);
    assert.deepEqual(modelOf(await runStep(okResult(ANSWER), { project: fakeProject({ debug: { model: 'opus' } }), factoryModel: 'haiku' })), ['opus', 'opus']);
  });

  it('aborts on an empty diagnosis', async () => {
    const run = await runStep(okResult({ ...ANSWER, diagnosis: '  ' }));
    assert.deepEqual(run.result, { kind: 'abort', reason: 'product-debug returned no diagnosis' });
    assert.equal(run.posts.length, 0);
  });

  it('passes an agent abort through', async () => {
    const run = await runStep({ kind: 'abort', reason: 'cannot work' } as never);
    assert.equal(run.result.kind, 'abort');
    assert.equal(run.posts.length, 0);
  });

  it('removes the worktree when the call throws', async () => {
    let cwd: string | undefined;
    await assert.rejects(
      runStep((req) => {
        cwd = req.cwd;
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.ok(cwd !== undefined);
    assert.equal(existsSync(cwd), false);
  });
});

describe('debugContextSection', () => {
  it('is empty without context or with a blank one', () => {
    assert.equal(debugContextSection(fakeProject()), '');
    assert.equal(debugContextSection(fakeProject({ debug: { context: '  \n' } })), '');
    assert.equal(debugContextSection(fakeProject({ debug: { model: 'opus' } })), '');
  });
  it('is the heading and the trimmed text', () => {
    assert.equal(debugContextSection(fakeProject({ debug: { context: ' read X ' } })), '## Project debugging instructions\nread X\n\n');
  });
});
