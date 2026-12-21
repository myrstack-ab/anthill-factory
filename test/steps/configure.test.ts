import { projectConfigReference } from '../../src/config-reference.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { renderBrief } from '../../src/steps/brief.js';
import { configureStep } from '../../src/steps/configure.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { addWorkspace, BRIEF_MARKER, factoryConfig, hasPlaceholder, makeFixture, newRun, okResult, scriptedAgents, SURVEY_BRIEF } from '../fixture.js';
import type { Fixture } from '../fixture.js';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('configure');
});
after(async () => {
  await fx.cleanup();
});

async function runConfigure(findings?: { from: string; text: string }) {
  const ctx = await newRun(fx);
  ctx.factory = factoryConfig(fx);
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  const workspace = await addWorkspace(fx, ctx);
  await ctx.work.write('brief', renderBrief(ctx.task.id, workspace.baseSha, new Date(), SURVEY_BRIEF));
  if (findings !== undefined) ctx.findings = findings;
  const agents = scriptedAgents().queue('configure', okResult({ summary: 'changed' }));
  ctx.agents = agents;
  const result = await configureStep.run(ctx);
  return { ctx, agents, result, workspace };
}

describe('configure step (FAC-33)', () => {
  it('calls the configurer with write access, reader agents and the brief', async () => {
    const { agents, result, ctx, workspace } = await runConfigure();
    assert.deepEqual(result, { kind: 'continue' });
    const call = agents.callsTo('configure')[0]!;
    assert.equal(call.access, 'write');
    assert.equal(call.cwd, workspace.path);
    assert.ok(call.readers !== undefined);
    assert.ok(call.prompt.includes(BRIEF_MARKER));
    assert.ok(call.prompt.includes('None. This is the first attempt.'));
    assert.ok(!hasPlaceholder(call.prompt));
    assert.ok(call.system.includes('projects/*.yml'));
    assert.ok(call.prompt.includes(projectConfigReference()));
    assert.ok(call.prompt.includes('`pr-watch.green.workflow`'));
    const artifact = await ctx.run.read<{ summary: string; attempt: number }>('configure');
    assert.equal(artifact.summary, 'changed');
    assert.equal(artifact.attempt, 1);
  });

  it('puts the findings of a rewind into the next prompt', async () => {
    const { agents } = await runConfigure({ from: 'config-check', text: 'FINDINGS-MARKER-9: models.judge' });
    const prompt = agents.callsTo('configure')[0]!.prompt;
    assert.ok(prompt.includes('FINDINGS-MARKER-9'));
    assert.ok(prompt.includes('`config-check` step rejected'));
  });
});
