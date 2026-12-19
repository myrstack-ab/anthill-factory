import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { commitAll, isClean } from '../../src/git/workspace.js';
import {
  COMMENTS_FILE,
  createPrCheckoutStep,
  createReviseStep,
  DESCRIPTION_FILE,
  openPullRequestUrl,
  pushRevisionStep,
  revisionChecksStep,
} from '../../src/steps/revision.js';
import type { RevisionArtifact } from '../../src/steps/revision.js';
import type { GateResult } from '../../src/steps/gates.js';
import type { StepResult } from '../../src/types.js';
import {
  applyChange,
  commitToOrigin,
  defaultThread,
  fakePullRequest,
  fakeProject,
  gitOut,
  makeFixture,
  newRun,
  openPrBranch,
  postTexts,
  PR_URL,
  revised,
  scriptedAgents,
  WORLD_SOURCE,
  writeThread,
} from '../fixture.js';
import type { Change, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';
import type { PullRequestInfo } from '../../src/git/github.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const PR_CHANGE: Change = { write: { 'src/greet.js': WORLD_SOURCE } };
const CONFLICTING_BASE: Change = { write: { 'src/greet.js': "module.exports = function greet() {\n  return 'hello there';\n};\n" } };

interface Rig {
  fx: Fixture;
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  branch: string;
  checkout: StepResult;
}

/** A task with an open pull request branch in the origin, checked out by `pr-checkout`. */
async function checkedOut(label: string, options: { base?: Change; pr?: Partial<PullRequestInfo>; dryRun?: boolean } = {}): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const ctx = await newRun(fx);
  const branch = await openPrBranch(fx, ctx.task, PR_CHANGE);
  if (options.base !== undefined) await commitToOrigin(fx, options.base, 'the base moves');
  await writeThread(fx, defaultThread());
  const agents = scriptedAgents();
  ctx.agents = agents;
  if (options.dryRun === false) ctx.factory = { ...ctx.factory, dryRun: false };
  const checkout = await createPrCheckoutStep({ remote: fx.origin, pullRequests: fakePullRequest(branch, options.pr) }).run(ctx);
  return { fx, ctx, agents, branch, checkout };
}

const read = (ctx: TaskRunContext, name: string): Promise<string> => readFile(join(ctx.workspace!.path, name), 'utf8');

describe('openPullRequestUrl (FAC-24)', () => {
  it('is the first non-null url of a pr artifact, newest run first; undefined without one', async () => {
    const fx = await makeFixture('rev-url');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    assert.equal(await openPullRequestUrl(fx.home, ctx.task.id), undefined);
    await openPrBranch(fx, ctx.task, PR_CHANGE);
    assert.equal(await openPullRequestUrl(fx.home, ctx.task.id), PR_URL);
    const later = await newRun(fx, { taskId: ctx.task.id });
    await later.run.write('pr', { url: null, dryRun: true });
    assert.equal(await openPullRequestUrl(fx.home, ctx.task.id), PR_URL);
  });
});

describe('pr-checkout (FAC-24)', () => {
  it('checks out the PR branch with the base merged, and writes the description and comments files', async () => {
    const { fx, ctx, branch, checkout } = await checkedOut('rev-checkout', { base: { write: { 'NOTES.md': 'base notes\n' } } });
    assert.equal(checkout.kind, 'continue', JSON.stringify(checkout));
    const path = ctx.workspace!.path;
    assert.equal(ctx.workspace!.branch, branch);
    assert.equal(gitOut(path, ['rev-parse', '--abbrev-ref', 'HEAD']), branch);
    assert.equal(ctx.workspace!.baseSha, gitOut(fx.origin, ['rev-parse', branch]));
    assert.equal(await read(ctx, 'NOTES.md'), 'base notes\n');
    assert.equal(await read(ctx, 'src/greet.js'), WORLD_SOURCE);
    const description = await read(ctx, DESCRIPTION_FILE);
    assert.match(description, /PR-BODY-MARKER/);
    assert.match(description, new RegExp(branch));
    const comments = await read(ctx, COMMENTS_FILE);
    assert.match(comments, /COMMENT-ONE/);
    assert.match(comments, /alice/);
    assert.match(comments, /COMMENT-TWO/);
    assert.match(comments, /src\/greet\.js:2/);
    assert.equal(await isClean(path), true, 'the pull request files are not dirt');
    const artifact = await ctx.run.read<RevisionArtifact>('revision');
    assert.deepEqual({ conflicts: artifact.conflicts, baseMerged: artifact.baseMerged, url: artifact.url }, { conflicts: [], baseMerged: true, url: PR_URL });
  });

  it('leaves a conflicting merge in place and lists the conflicted paths', async () => {
    const { ctx, checkout } = await checkedOut('rev-conflict', { base: CONFLICTING_BASE });
    assert.equal(checkout.kind, 'continue', JSON.stringify(checkout));
    const artifact = await ctx.run.read<RevisionArtifact>('revision');
    assert.deepEqual(artifact.conflicts, ['src/greet.js']);
    assert.equal(artifact.baseMerged, false);
    assert.match(await read(ctx, 'src/greet.js'), /^<<<<<<< /m);
  });

  it('aborts for a task without a pull request', async () => {
    const fx = await makeFixture('rev-nopr');
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const result = await createPrCheckoutStep({ remote: fx.origin, pullRequests: fakePullRequest('x') }).run(ctx);
    assert.deepEqual(result, { kind: 'abort', reason: 'no open pull request to revise' });
  });

  it('aborts for a closed, cross-repository or foreign-branch pull request', async () => {
    for (const [name, pr, reason] of [
      ['closed', { state: 'MERGED' }, /not open/],
      ['cross', { isCrossRepository: true }, /another repository/],
      ['foreign', { headRefName: 'someone/else' }, /not a factory\/FAC-1- branch/],
    ] as const) {
      const { checkout, ctx } = await checkedOut(`rev-refuse-${name}`, { pr });
      assert.equal(checkout.kind, 'abort', name);
      assert.match((checkout as { reason: string }).reason, reason, name);
      assert.equal(ctx.workspace, undefined, `${name}: no worktree`);
    }
  });
});

describe('revise (FAC-24)', () => {
  it('asks a Sonnet write agent with read-only git, in the PR worktree, as one step', async () => {
    const rig = await checkedOut('rev-request', { base: CONFLICTING_BASE });
    rig.agents.queue('revise', async (req) => {
      await applyChange(req.cwd!, { write: { 'src/greet.js': WORLD_SOURCE } });
      return revised('Resolved the conflict.');
    });
    const result = await createReviseStep().run(rig.ctx);
    assert.equal(result.kind, 'continue', JSON.stringify(result));
    const [request] = rig.agents.callsTo('revise');
    assert.equal(request?.model, 'sonnet');
    assert.equal(request?.access, 'write');
    assert.equal(request?.gitReadOnly, true);
    assert.equal(request?.cwd, rig.ctx.workspace!.path);
    assert.match(request?.prompt ?? '', /pr-comments\.md/);
    assert.match(request?.prompt ?? '', /src\/greet\.js/);
    assert.equal(rig.agents.callsTo('revise').length, 1);
  });

  it('done when clean: a resolved conflict is committed, the merge concluded, the workspace clean', async () => {
    const rig = await checkedOut('rev-clean', { base: CONFLICTING_BASE });
    rig.agents.queue('revise', async (req) => {
      await applyChange(req.cwd!, { write: { 'src/greet.js': WORLD_SOURCE } });
      return revised();
    });
    const result = await createReviseStep().run(rig.ctx);
    assert.equal(result.kind, 'continue');
    const path = rig.ctx.workspace!.path;
    assert.equal(await isClean(path), true);
    assert.equal(gitOut(path, ['log', '-1', '--format=%s']).includes('revision') || gitOut(path, ['log', '-1', '--format=%p']).split(' ').length === 2, true);
    assert.equal((await rig.ctx.run.read<{ attempt: number }>('revise')).attempt, 1);
  });

  it('leftover conflict markers or an unresolved conflict send the step back to itself', async () => {
    const rig = await checkedOut('rev-markers', { base: CONFLICTING_BASE });
    rig.agents.queue('revise', revised('Did nothing useful.'));
    const result = await createReviseStep().run(rig.ctx);
    assert.equal(result.kind, 'rewind');
    assert.equal((result as { to: string }).to, 'revise');
    assert.match((result as { findings: string }).findings, /src\/greet\.js:\d+/);
  });

  it('an agent that changes nothing, with nothing to merge, stops with status validation', async () => {
    const rig = await checkedOut('rev-nothing');
    rig.agents.queue('revise', revised('Nothing to do.'));
    const result = await createReviseStep().run(rig.ctx);
    assert.deepEqual(result, { kind: 'stop', reason: 'the revision changed nothing', status: 'validation' });
  });

  it('an agent that commits or switches branch aborts the run', async () => {
    for (const action of [
      (cwd: string) => {
        gitOut(cwd, ['add', '-A']);
        gitOut(cwd, ['commit', '-q', '-m', 'sneaky']);
      },
      (cwd: string) => gitOut(cwd, ['checkout', '-q', '-b', 'other']),
    ]) {
      const rig = await checkedOut('rev-sneaky');
      rig.agents.queue('revise', async (req) => {
        await applyChange(req.cwd!, { write: { 'NEW.md': 'x\n' } });
        action(req.cwd!);
        return revised();
      });
      const result = await createReviseStep().run(rig.ctx);
      assert.equal(result.kind, 'abort');
      assert.equal((result as { reason: string }).reason, 'the revision agent changed git state');
    }
  });
});

describe('revision-checks and push-revision (FAC-24)', () => {
  it('a failing test command rewinds to revise with the output; passing checks continue', async () => {
    const rig = await checkedOut('rev-checks');
    const checks = revisionChecksStep;
    assert.equal((await checks.run(rig.ctx)).kind, 'continue');
    await applyChange(rig.ctx.workspace!.path, { write: { 'tests/bad.test.js': "throw new Error('BROKEN-TEST');\n" } });
    await commitAll(rig.ctx.workspace!.path, 'break it');
    const result = await checks.run(rig.ctx);
    assert.equal(result.kind, 'rewind');
    assert.equal((result as { to: string }).to, 'revise');
    assert.match((result as { findings: string }).findings, /BROKEN-TEST/);
    const gates = await rig.ctx.run.read<GateResult[]>('gates');
    assert.equal(gates.at(-1)?.name, 'test');
  });

  it('a protected path the agent changed fails; one the base branch changed itself does not', async () => {
    const rig = await checkedOut('rev-protected', { base: { write: { 'package-lock.json': '{}\n' } } });
    assert.equal((await revisionChecksStep.run(rig.ctx)).kind, 'continue');
    await applyChange(rig.ctx.workspace!.path, { write: { '.github/other.yml': 'x\n' } });
    await commitAll(rig.ctx.workspace!.path, 'touch protected');
    const result = await revisionChecksStep.run(rig.ctx);
    assert.equal(result.kind, 'rewind');
    assert.match((result as { findings: string }).findings, /\.github\/other\.yml/);
  });

  it('pushes the PR branch without force and posts the update; a dry run pushes nothing', async () => {
    const dry = await checkedOut('rev-push-dry');
    await applyChange(dry.ctx.workspace!.path, { write: { 'NEW.md': 'x\n' } });
    await commitAll(dry.ctx.workspace!.path, 'change');
    const before = gitOut(dry.fx.origin, ['rev-parse', dry.branch]);
    assert.equal((await pushRevisionStep.run(dry.ctx)).kind, 'continue');
    assert.equal(gitOut(dry.fx.origin, ['rev-parse', dry.branch]), before);
    assert.deepEqual(await dry.ctx.run.read('pr'), { url: null, dryRun: true });

    const live = await checkedOut('rev-push', { dryRun: false });
    await applyChange(live.ctx.workspace!.path, { write: { 'NEW.md': 'x\n' } });
    await commitAll(live.ctx.workspace!.path, 'change');
    const first = gitOut(live.fx.origin, ['rev-parse', live.branch]);
    const result = await pushRevisionStep.run(live.ctx);
    assert.equal(result.kind, 'continue', JSON.stringify(result));
    const head = gitOut(live.ctx.workspace!.path, ['rev-parse', 'HEAD']);
    assert.equal(gitOut(live.fx.origin, ['rev-parse', live.branch]), head);
    assert.notEqual(head, first);
    gitOut(live.fx.origin, ['merge-base', '--is-ancestor', first, head]);
    assert.deepEqual(await live.ctx.run.read('pr'), { url: PR_URL });
    assert.match(postTexts(live.fx).at(-1) ?? '', /FAC-1: pull request updated — https:\/\/github\.com\/owner\/fake\/pull\/7/);
    assert.match((await live.fx.tasks.read('FAC-1')).evidence, /revision pushed — /);
  });

  it('a project without build or test commands still checks protected paths', async () => {
    const rig = await checkedOut('rev-nocmd');
    rig.ctx.project = fakeProject({ commands: {} });
    assert.equal((await revisionChecksStep.run(rig.ctx)).kind, 'continue');
  });
});
