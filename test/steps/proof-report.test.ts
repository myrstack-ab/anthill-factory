import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { commitAll } from '../../src/git/workspace.js';
import { DEFAULT_PROOF } from '../../src/proof.js';
import { PROOF_DEFECT, PROOF_MISSING, PROOF_OUTSIDE_DIR, proofReportStep } from '../../src/steps/proof-report.js';
import type { ProofReportArtifact } from '../../src/steps/proof-report.js';
import type { ChangeType } from '../../src/types.js';
import { addWorkspace, applyChange, fakeProject, gitOut, GOOD_CHANGE, makeFixture, newRun, okResult, scriptedAgents } from '../fixture.js';
import type { AgentScript, Fixture } from '../fixture.js';

let fx: Fixture;
before(async () => {
  fx = await makeFixture('proof-report');
});
after(async () => {
  await fx.cleanup();
});

const DIR = (id: string, kind: string): string => `.factory/proof/${id}/${kind}`;

/** A run with the change committed (the state `gates` leaves) and a `classify` artifact. */
async function ready(types: ChangeType[], project = fakeProject()) {
  const ctx = await newRun(fx, { project });
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, GOOD_CHANGE);
  await commitAll(workspace.path, `${ctx.task.id}: ${ctx.task.title}`);
  await ctx.run.write('classify', { changeTypes: types, proposedTypes: ['telemetry'], reason: 'x', costUsd: 0 });
  return { ctx, workspace };
}

/** A stubbed proof agent that writes `files` (relative to the worktree) and answers `outcomes`. */
function writing(workspace: string, files: Record<string, string>, outcome = 'produced'): AgentScript {
  return async () => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(workspace, path)), { recursive: true });
      await writeFile(join(workspace, path), text);
    }
    return okResult({ kinds: [{ kind: 'screenshots', outcome, note: 'a note' }] });
  };
}

describe('proof-report step (FACTORY_SPEC §7.6)', () => {
  it('no required proof: continues without an agent call and writes an empty artifact', async () => {
    const { ctx } = await ready(['docs']);
    const agents = scriptedAgents();
    ctx.agents = agents;
    assert.deepEqual(await proofReportStep.run(ctx), { kind: 'continue' });
    assert.equal(agents.calls.length, 0);
    const artifact = await ctx.run.read<ProofReportArtifact>('proof-report');
    assert.deepEqual(artifact.kinds, []);
    assert.deepEqual(artifact.proposedTypes, ['telemetry']);
  });

  it('a run without a classify artifact counts as unclassified', async () => {
    const ctx = await newRun(fx);
    await addWorkspace(fx, ctx);
    ctx.agents = scriptedAgents();
    assert.deepEqual(await proofReportStep.run(ctx), { kind: 'continue' });
    assert.deepEqual((await ctx.run.read<ProofReportArtifact>('proof-report')).changeTypes, []);
  });

  it('ui with screenshots proof off continues without an agent call', async () => {
    const project = fakeProject({ proof: { ...DEFAULT_PROOF, kinds: { ...DEFAULT_PROOF.kinds, screenshots: { proof: false, report: true } } } });
    const { ctx } = await ready(['ui'], project);
    const agents = scriptedAgents();
    ctx.agents = agents;
    assert.deepEqual(await proofReportStep.run(ctx), { kind: 'continue' });
    assert.equal(agents.calls.length, 0);
  });

  it('ui and no image produced: aborts naming the missing material', async () => {
    const { ctx, workspace } = await ready(['ui']);
    const dir = DIR(ctx.task.id, 'screenshots');
    ctx.agents = scriptedAgents().queue('proof-report', writing(workspace.path, { [`${dir}/REPORT.md`]: 'report' }));
    const result = await proofReportStep.run(ctx);
    assert.equal(result.kind, 'abort');
    if (result.kind === 'abort') {
      assert.ok(result.reason.startsWith(PROOF_MISSING), result.reason);
      assert.ok(result.reason.includes(`screenshots (ui): no image under ${dir}/`), result.reason);
    }
  });

  it('a non-image file does not satisfy screenshots', async () => {
    const { ctx, workspace } = await ready(['ui']);
    const dir = DIR(ctx.task.id, 'screenshots');
    ctx.agents = scriptedAgents().queue('proof-report', writing(workspace.path, { [`${dir}/notes.txt`]: 'x', [`${dir}/REPORT.md`]: 'r' }));
    assert.equal((await proofReportStep.run(ctx)).kind, 'abort');
  });

  it('an image and a report: commits them and records SHA links', async () => {
    const { ctx, workspace } = await ready(['ui']);
    const dir = DIR(ctx.task.id, 'screenshots');
    const agents = scriptedAgents().queue('proof-report', writing(workspace.path, { [`${dir}/home.png`]: 'png', [`${dir}/REPORT.md`]: 'The page now shows a button.' }));
    ctx.agents = agents;
    assert.deepEqual(await proofReportStep.run(ctx), { kind: 'continue' });
    const call = agents.callsTo('proof-report')[0]!;
    assert.equal(call.access, 'write');
    assert.equal(call.gitReadOnly, true);
    assert.deepEqual(call.writeRoots, [join(workspace.path, dir)]);
    const sha = gitOut(workspace.path, ['rev-parse', 'HEAD']);
    assert.equal(gitOut(workspace.path, ['log', '-1', '--format=%s']), `proof: ${ctx.task.id}`);
    assert.equal(gitOut(workspace.path, ['status', '--porcelain']), '');
    const artifact = await ctx.run.read<ProofReportArtifact>('proof-report');
    assert.equal(artifact.kinds.length, 1);
    assert.equal(artifact.kinds[0]!.report, 'The page now shows a button.');
    assert.deepEqual(artifact.kinds[0]!.files, [{ path: `${dir}/home.png`, url: `https://github.com/${ctx.project.repo}/blob/${sha}/${dir}/home.png?raw=true` }]);
  });

  it('a change-defect outcome rewinds to implement with the notes', async () => {
    const { ctx, workspace } = await ready(['ui']);
    const dir = DIR(ctx.task.id, 'screenshots');
    ctx.agents = scriptedAgents().queue('proof-report', writing(workspace.path, { [`${dir}/a.png`]: 'x' }, 'change-defect'));
    const result = await proofReportStep.run(ctx);
    assert.equal(result.kind, 'rewind');
    if (result.kind === 'rewind') {
      assert.equal(result.to, 'implement');
      assert.ok(result.findings.startsWith(PROOF_DEFECT));
      assert.ok(result.findings.includes('a note'));
    }
  });

  it('a file written outside the material directory aborts', async () => {
    const { ctx, workspace } = await ready(['ui']);
    const dir = DIR(ctx.task.id, 'screenshots');
    ctx.agents = scriptedAgents().queue('proof-report', writing(workspace.path, { [`${dir}/a.png`]: 'x', [`${dir}/REPORT.md`]: 'r', 'src/greet.js': '// tampered\n' }));
    const result = await proofReportStep.run(ctx);
    assert.equal(result.kind, 'abort');
    if (result.kind === 'abort') assert.equal(result.reason, PROOF_OUTSIDE_DIR);
  });
});
