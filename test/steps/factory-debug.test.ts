import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { toolsFor } from '../../src/agents/runner.js';
import { dataBlocks, makeFixture, newRun, addWorkspace, okResult, scriptedAgents, writeThread, defaultThread, fakeProject, factoryConfig } from '../fixture.js';
import type { AnyAgentRequest, Fixture, TaskRunContext } from '../fixture.js';
import { FACTORY_DEBUG_TOOLS, createFactoryDebugStep } from '../../src/steps/factory-debug.js';
import type { FactoryDebugArtifact } from '../../src/steps/factory-debug.js';
import type { StepResult } from '../../src/types.js';
import { FLOWS, fixStep } from '../../src/types.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('factory-debug');
  await writeThread(fx, defaultThread());
});
after(async () => {
  await fx.cleanup();
});

const ANSWER = (outcome: 'fix' | 'file') =>
  okResult({
    outcome,
    diagnosis: 'DIAGNOSIS-TEXT the judge picked the wrong flow',
    evidence: ['runs/FAC-1/1/judge.json'],
    change: outcome === 'fix' ? 'CHANGE-TEXT' : 'two fixes are possible',
    nextSteps: outcome === 'file' ? ['NEXT-A', 'NEXT-B'] : [],
  });

async function runStep(script: Parameters<ReturnType<typeof scriptedAgents>['queue']>[1] | undefined, project = 'anthill-factory') {
  const ctx: TaskRunContext = await newRun(fx, { project: fakeProject({ name: project }), title: 'Debug the thread' });
  ctx.factory = factoryConfig(fx);
  await ctx.run.write('factory', { commit: 'cur-sha' });
  await addWorkspace(fx, ctx);
  const agents = scriptedAgents();
  if (script !== undefined) agents.queue('factory-debug', script);
  ctx.agents = agents;
  const result: StepResult = await createFactoryDebugStep({ remote: fx.origin }).run(ctx);
  return { ctx, agents, result };
}

describe('factory-debug — the tool configuration (FAC-23)', () => {
  it('has file tools, subagents and the read-only git tool; no shell, no Slack', async () => {
    const run = await runStep(ANSWER('file'));
    const req = run.agents.calls[0] as AnyAgentRequest & { tools?: { name: string }[]; readers?: { model: string }; readRoots?: string[] };
    assert.equal(req.step, 'factory-debug');
    assert.equal(req.access, FACTORY_DEBUG_TOOLS.access);
    assert.equal(req.access, 'files');
    const builtIn = toolsFor(req.access);
    for (const t of ['Read', 'Glob', 'Grep', 'Write', 'Edit']) assert.ok(builtIn.includes(t), t);
    assert.equal(builtIn.includes('Bash'), false);
    assert.deepEqual(req.tools?.map((t) => t.name), ['git']);
    assert.ok(req.readers !== undefined);
    assert.equal(req.tools?.some((t) => /slack/i.test(t.name)), false);
    assert.equal(req.readRoots?.length, 1);
    assert.ok(FACTORY_DEBUG_TOOLS.builtIn.includes('Agent'));
    assert.equal(FACTORY_DEBUG_TOOLS.builtIn.includes('Bash'), false);
  });

  it('runs the analysis and its readers on opus by default', async () => {
    const run = await runStep(ANSWER('file'));
    const req = run.agents.calls[0] as AnyAgentRequest & { readers?: { model: string } };
    assert.equal(req.model, 'opus');
    assert.equal(req.readers?.model, 'opus');
  });

  it('the package index is in the prompt as a data block', async () => {
    const run = await runStep(ANSWER('file'));
    const req = run.agents.calls[0] as AnyAgentRequest;
    assert.match(dataBlocks(req.prompt, 'package').join('\n'), /cur-sha|current commit: cur-sha/);
  });
});

describe('factory-debug — the two outcomes (FAC-23)', () => {
  it('fix: the change stays in the worktree, the run continues, the findings are on the task', async () => {
    const run = await runStep(async (req) => {
      await writeFile(join((req as AnyAgentRequest).cwd!, 'fixed.txt'), 'x\n');
      return ANSWER('fix') as never;
    });
    assert.deepEqual(run.result, { kind: 'continue' });
    const artifact = JSON.parse(await readFile(join(run.ctx.run.path, 'factory-debug.json'), 'utf8')) as FactoryDebugArtifact;
    assert.equal(artifact.outcome, 'fix');
    assert.match(artifact.diagnosis, /DIAGNOSIS-TEXT/);
    const task = await fx.tasks.read(run.ctx.task.id);
    assert.match(task.description, /Diagnosis \(factory-debug\): DIAGNOSIS-TEXT/);
    assert.ok(task.log.some((l) => l.includes('factory-debug: fix')));
  });

  it('fix with no change in the worktree aborts', async () => {
    const run = await runStep(ANSWER('fix'));
    assert.equal(run.result.kind, 'abort');
    assert.match((run.result as { reason: string }).reason, /no change/);
  });

  it('file: the run stops with the diagnosis and next steps, and the task holds them', async () => {
    const run = await runStep(ANSWER('file'));
    assert.equal(run.result.kind, 'stop');
    const reason = (run.result as { reason: string }).reason;
    assert.match(reason, /DIAGNOSIS-TEXT/);
    assert.match(reason, /NEXT-A/);
    assert.match(reason, /NEXT-B/);
    const task = await fx.tasks.read(run.ctx.task.id);
    assert.match(task.description, /Suggested next steps:\n- NEXT-A\n- NEXT-B/);
  });

  it('a rewind puts the findings in the prompt', async () => {
    const ctx: TaskRunContext = await newRun(fx, { project: fakeProject({ name: 'anthill-factory' }) });
    ctx.factory = factoryConfig(fx);
    await addWorkspace(fx, ctx);
    ctx.findings = { from: 'review', text: 'REVIEW-FINDING-XYZ' };
    const agents = scriptedAgents().queue('factory-debug', ANSWER('file'));
    ctx.agents = agents;
    await createFactoryDebugStep({ remote: fx.origin }).run(ctx);
    assert.match(dataBlocks(agents.calls[0]!.prompt, 'findings').join('\n'), /REVIEW-FINDING-XYZ/);
  });

  it('aborts in another project, with no agent call', async () => {
    const run = await runStep(undefined, 'fake');
    assert.equal(run.result.kind, 'abort');
    assert.equal(run.agents.calls.length, 0);
    assert.doesNotMatch((run.result as { reason: string }).reason, /anthill/);
  });

  it('a rejected fix rewinds to factory-debug, not implement', () => {
    assert.equal(fixStep('factory-debug'), 'factory-debug');
    for (const flow of ['one-shot', 'solution', 'investigate', undefined] as const) assert.equal(fixStep(flow), 'implement');
    assert.ok(FLOWS['factory-debug'].includes(fixStep('factory-debug')));
  });
});
