import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { configCheckStep } from '../../src/steps/config-check.js';
import type { ConfigCheckArtifact } from '../../src/steps/config-check.js';
import type { StepResult } from '../../src/types.js';
import { addWorkspace, applyChange, commitToOrigin, makeFixture, newRun } from '../fixture.js';
import type { Change, Fixture } from '../fixture.js';

const FACTORY_YML = 'task-prefix: FAC\nslack:\n  channels:\n    C1: portal\nmodels:\n  extract: haiku\n  judge: sonnet\n  review: sonnet\n';
const PROJECT = (name: string, extra = ''): string =>
  `name: ${name}\nrepo: acme/portal\nbase: main\nlimits:\n  files: 10\n  lines: 400\n  rewinds: 2\n  step-timeout-minutes: 20\n${extra}`;

let fx: Fixture;

before(async () => {
  fx = await makeFixture('config-check-step');
  await commitToOrigin(fx, { write: { 'factory.yml': FACTORY_YML, 'projects/portal.yml': PROJECT('portal') } }, 'config');
});
after(async () => {
  await fx.cleanup();
});

async function check(change: Change): Promise<{ result: StepResult; artifact: ConfigCheckArtifact }> {
  const ctx = await newRun(fx);
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, change);
  const result = await configCheckStep.run(ctx);
  return { result, artifact: await ctx.run.read<ConfigCheckArtifact>('config-check') };
}

function rewindFindings(result: StepResult): string {
  assert.equal(result.kind, 'rewind');
  assert.ok(result.kind === 'rewind' && result.to === 'configure');
  return result.kind === 'rewind' ? result.findings : '';
}

describe('config-check step (FAC-33)', () => {
  it('a valid change to a project file continues', async () => {
    const { result, artifact } = await check({ write: { 'projects/portal.yml': PROJECT('portal', 'tests: ["test/**"]\n') } });
    assert.deepEqual(result, { kind: 'continue' });
    assert.deepEqual(artifact, { passed: true, files: ['projects/portal.yml'], problems: [] });
  });

  it('a malformed project file rewinds to configure with the key in the findings', async () => {
    const { result, artifact } = await check({ write: { 'projects/portal.yml': PROJECT('portal', 'limit: 3\n') } });
    assert.ok(rewindFindings(result).includes('limit'));
    assert.equal(artifact.passed, false);
  });

  it('an unknown model in a new project file is named', async () => {
    const { result } = await check({ write: { 'projects/portal.yml': PROJECT('portal', 'debug:\n  model: sonet\n') } });
    assert.ok(rewindFindings(result).includes('debug.model'));
  });

  it('a change outside projects/*.yml rewinds', async () => {
    const { result } = await check({ write: { 'projects/portal.yml': PROJECT('portal', 'tests: ["a"]\n'), 'src/greet.js': 'x\n' } });
    assert.ok(rewindFindings(result).includes('src/greet.js'));
  });

  it('a change to no project file rewinds', async () => {
    const { result } = await check({ write: { 'README.md': 'changed\n' } });
    assert.ok(rewindFindings(result).includes('no projects/*.yml file changed'));
  });
});
