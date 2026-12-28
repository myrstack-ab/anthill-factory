import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { ReviewArtifact } from '../../src/report.js';
import { commitAll, repoPath } from '../../src/git/workspace.js';
import type { Workspace } from '../../src/git/workspace.js';
import type { GateResult } from '../../src/steps/gates.js';
import { openPrStep } from '../../src/steps/open-pr.js';
import type { ProveArtifact } from '../../src/steps/prove.js';
import type { StepResult } from '../../src/types.js';
import { renderIntentSlot, renderSignoffSlot, renderSpecSlot } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { addWorkspace, applyChange, COMMANDS, GOOD_CHANGE, gitOut, makeFixture, newRun } from '../fixture.js';
import type { Fixture, TaskRunContext } from '../fixture.js';

// Every context in this file comes from `newRun`, which sets `factory.dryRun`
// to true; `open-pr` is never run with `dryRun` false (it would push and call `gh`).

const GATES: GateResult[] = [
  { name: 'change-exists', passed: true },
  { name: 'size', passed: true },
  { name: 'protected', passed: true },
  { name: 'tests-kept', passed: true },
  { name: 'tests-added', passed: true },
  { name: 'build', passed: true, command: COMMANDS.build, exitCode: 0, tail: 'ok FAIL_BUILD' },
  { name: 'lint', passed: true, command: COMMANDS.lint, exitCode: 0, tail: 'ok FAIL_LINT' },
  { name: 'test', passed: true, command: COMMANDS.test, exitCode: 0, tail: 'ok greet.test.js\nok world.test.js' },
];

const PROVE: ProveArtifact = { ran: true, redExitCode: 1, tail: 'not ok world.test.js' };

const REVIEW: ReviewArtifact = {
  criteria: [
    { n: 1, verdict: 'met', evidence: 'tests/world.test.js' },
    { n: 2, verdict: 'cannot-tell', evidence: '', manualSteps: 'Run the program and read the greeting aloud.' },
  ],
  scopeFindings: [],
  summary: 'The greeting now addresses the world; a test covers it.',
};

let fx: Fixture;

before(async () => {
  fx = await makeFixture('open-pr');
});

after(async () => {
  await fx.cleanup();
});

interface PrRun {
  ctx: TaskRunContext;
  workspace: Workspace;
  result: StepResult;
}

/** A task whose change is committed in its worktree, with the `gates`, `prove` and `review` artifacts written. */
async function readyRun(title?: string): Promise<{ ctx: TaskRunContext; workspace: Workspace }> {
  const ctx = await newRun(fx, title === undefined ? {} : { title });
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, GOOD_CHANGE);
  await commitAll(workspace.path, `${ctx.task.id}: ${ctx.task.title}`);
  await ctx.run.write('gates', GATES);
  await ctx.run.write('prove', PROVE);
  await ctx.run.write('review', REVIEW);
  await ctx.run.write('classify', { changeTypes: ['ui', 'feature'], proposedTypes: [], reason: 'x', costUsd: 0 });
  await ctx.run.write('proof-report', {
    changeTypes: ['ui', 'feature'],
    proposedTypes: [],
    kinds: [{ kind: 'screenshots', changeType: 'ui', files: [{ path: '.factory/proof/x/screenshots/a.png', url: 'https://github.com/o/r/blob/abc/a.png?raw=true' }], report: 'SHOWN-REPORT' }],
    costUsd: 0,
  });
  return { ctx, workspace };
}

async function runOpenPr(title?: string): Promise<PrRun> {
  const { ctx, workspace } = await readyRun(title);
  assert.equal(ctx.factory.dryRun, true, 'open-pr tests run in dry-run only');
  const result = await openPrStep.run(ctx);
  return { ctx, workspace, result };
}

/** Every ref of a repository, one `<sha> <refname>` per line. */
function refs(repo: string): string {
  return gitOut(repo, ['for-each-ref', '--format=%(objectname) %(refname)']);
}

describe('open-pr with dry-run — the report (spec §7.5, §8 dry-run)', () => {
  it('continues', async () => {
    const { result } = await runOpenPr();
    assert.deepEqual(result, { kind: 'continue' });
  });

  it('writes report.md in the run directory', async () => {
    const { ctx } = await runOpenPr();
    assert.equal(ctx.run.reportPath, join(ctx.run.path, 'report.md'));
    assert.ok(existsSync(ctx.run.reportPath));
  });

  it('the report holds the task, its criteria with verdicts, the manual steps, the gates and the proof', async () => {
    const { ctx } = await runOpenPr('Greet the whole world, politely');
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes(ctx.task.id));
    assert.ok(report.includes('Greet the whole world, politely'));
    assert.match(report, /\btweak\b/);
    assert.ok(report.includes('C0123ABCD'), 'the Slack thread link names the channel of the task source');
    assert.ok(report.includes('greet() returns the new greeting.'));
    assert.ok(report.includes('tests/world.test.js'));
    assert.match(report, /^\s*- \[ \].*Run the program and read the greeting aloud\./m);
    assert.ok(report.includes(COMMANDS.build));
    assert.ok(report.includes(COMMANDS.lint));
    assert.ok(report.includes(COMMANDS.test));
    assert.match(report, /rewinds[^\n]*\b0\b/i);
  });

  it('the report counts the rewinds of the run timeline and quotes the first line of their findings', async () => {
    const { ctx } = await readyRun();
    const at = '2026-12-15T10:00:00.000Z';
    await ctx.run.appendTimeline({ step: 'implement', result: { kind: 'continue' }, startedAt: at, ms: 1 });
    await ctx.run.appendTimeline({
      step: 'gates',
      result: { kind: 'rewind', to: 'implement', findings: 'gate tests-added failed\nno test file touched' },
      startedAt: at,
      ms: 1,
    });
    await ctx.run.appendTimeline({ step: 'implement', result: { kind: 'continue' }, startedAt: at, ms: 1 });
    await ctx.run.appendTimeline({ step: 'gates', result: { kind: 'continue' }, startedAt: at, ms: 1 });

    assert.deepEqual(await openPrStep.run(ctx), { kind: 'continue' });
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.match(report, /rewinds[^\n]*\b1\b/i);
    assert.ok(report.includes('gate tests-added failed'));
    assert.ok(!report.includes('no test file touched'));
  });

  it('the report uses the acceptance criteria stored in the task file', async () => {
    const { ctx } = await readyRun();
    await fx.tasks.setAcceptance(ctx.task.id, [
      { method: 'test', text: 'greet() addresses the world.' },
      { method: 'human', text: 'The tone is friendly.' },
    ]);
    await openPrStep.run(ctx);
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('greet() addresses the world.'));
    assert.ok(report.includes('The tone is friendly.'));
  });
});

describe('open-pr — the sign-off in the report (FACTORY_SPEC §4.5, §7.5)', () => {
  it('a filled signoff slot puts a Sign-off section with the approver, option and quote into report.md', async () => {
    const { ctx } = await readyRun();
    ctx.work = createWorkDir(fx.home, ctx.task.id);
    await ctx.work.write(
      'signoff-sketches',
      renderSignoffSlot({
        subject: 'sketches',
        round: 1,
        option: 2,
        title: 'Button beside',
        source: 'sketches/round-1/2.md',
        by: 'U0APPROVER',
        when: '2026-12-16T10:02:11Z',
        link: 'https://slack.com/archives/C0123ABCD/p1734343331000100',
        quote: 'OPEN-PR-QUOTE-MARKER option 2',
      }),
    );
    assert.deepEqual(await openPrStep.run(ctx), { kind: 'continue' });
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('## Sign-off'), report);
    assert.ok(report.includes('Approved by Slack user U0APPROVER on 2026-12-16T10:02:11Z: option 2 "Button beside" of sketch round 1'), report);
    assert.ok(report.includes('> OPEN-PR-QUOTE-MARKER option 2'), report);
  });

  it('the intent slot puts an Intent section before the Spec in report.md, with the intent sign-off line (FAC-39)', async () => {
    const { ctx } = await readyRun();
    ctx.work = createWorkDir(fx.home, ctx.task.id);
    await ctx.work.write('intent', renderIntentSlot(ctx.task.id, { round: 2, source: 'ideation', body: 'OPEN-PR-INTENT-MARKER what and why' }));
    await ctx.work.write(
      'signoff-intent',
      renderSignoffSlot({ subject: 'intent', round: 2, by: 'U0INTENT', when: '2026-12-16T08:00:00Z', link: 'https://slack.com/archives/C0123ABCD/p2', quote: 'go' }),
    );
    assert.deepEqual(await openPrStep.run(ctx), { kind: 'continue' });
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('## Intent\n\nOPEN-PR-INTENT-MARKER what and why'), report);
    assert.ok(report.includes('Approved by Slack user U0INTENT on 2026-12-16T08:00:00Z: the intent (round 2)'), report);
  });

  it('an empty work directory: no Intent, Spec and Sign-off section', async () => {
    const { ctx } = await readyRun();
    ctx.work = createWorkDir(fx.home, ctx.task.id);
    await openPrStep.run(ctx);
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.doesNotMatch(report, /## Sign-off/);
    assert.doesNotMatch(report, /## Spec/);
    assert.doesNotMatch(report, /## Intent/);
  });

  it('the spec summary and both sign-offs: the plan line (with its round) before the sketch line', async () => {
    const { ctx } = await readyRun();
    ctx.work = createWorkDir(fx.home, ctx.task.id);
    await ctx.work.write(
      'spec',
      renderSpecSlot({
        id: ctx.task.id,
        round: 2,
        summary: 'OPEN-PR-SPEC-SUMMARY-MARKER',
        design: 'OPEN-PR-SPEC-DESIGN-MARKER',
        changes: [],
        implications: 'none',
        risks: 'none',
        alternatives: 'none',
        testing: 'none',
      }),
    );
    await ctx.work.write(
      'signoff-plan',
      renderSignoffSlot({ subject: 'plan', round: 2, by: 'U0PLANNER', when: '2026-12-16T09:00:00Z', link: 'https://slack.com/archives/C0123ABCD/p1', quote: 'PLAN-QUOTE-MARKER go' }),
    );
    await ctx.work.write(
      'signoff-sketches',
      renderSignoffSlot({
        subject: 'sketches',
        round: 1,
        option: 2,
        title: 'Button beside',
        source: 'sketches/round-1/2.md',
        by: 'U0APPROVER',
        when: '2026-12-16T10:02:11Z',
        link: 'https://slack.com/archives/C0123ABCD/p2',
        quote: 'SKETCH-QUOTE-MARKER option 2',
      }),
    );
    assert.deepEqual(await openPrStep.run(ctx), { kind: 'continue' });
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.match(report, /## Spec\r?\n\r?\nOPEN-PR-SPEC-SUMMARY-MARKER/);
    assert.ok(!report.includes('OPEN-PR-SPEC-DESIGN-MARKER'), 'only the summary goes into the report');
    const planLine = 'Approved by Slack user U0PLANNER on 2026-12-16T09:00:00Z: the plan (round 2) — https://slack.com/archives/C0123ABCD/p1';
    const sketchLine = 'Approved by Slack user U0APPROVER on 2026-12-16T10:02:11Z: option 2 "Button beside" of sketch round 1 — https://slack.com/archives/C0123ABCD/p2';
    assert.ok(report.includes(planLine), report);
    assert.ok(report.includes(sketchLine), report);
    assert.ok(report.indexOf(planLine) < report.indexOf(sketchLine));
    assert.ok(report.indexOf('## Spec') < report.indexOf('## Sign-off'));
    assert.ok(report.includes('> PLAN-QUOTE-MARKER go'));
    assert.ok(report.includes('> SKETCH-QUOTE-MARKER option 2'));
  });

  it('an attached spec without a Summary section: no Spec section', async () => {
    const { ctx } = await readyRun();
    ctx.work = createWorkDir(fx.home, ctx.task.id);
    await ctx.work.write('spec', '# Our design\n\nJust prose.\n');
    await openPrStep.run(ctx);
    assert.doesNotMatch(await readFile(ctx.run.reportPath, 'utf8'), /## Spec/);
  });
});

describe('open-pr with dry-run — evidence and the pr artifact (spec §5 Evidence, §7.5, §8)', () => {
  it('sets the Evidence of the task to point at the report as runs/<ID>/<n>/report.md', async () => {
    const { ctx } = await runOpenPr();
    const stored = await fx.tasks.read(ctx.task.id);
    const n = basename(ctx.run.path);
    assert.equal(n, '1');
    assert.ok(stored.evidence.includes(`runs/${ctx.task.id}/1/report.md`), `evidence: ${stored.evidence}`);
    assert.ok(existsSync(join(fx.home, 'runs', ctx.task.id, '1', 'report.md')));
  });

  it('the Evidence names no pull request URL', async () => {
    const { ctx } = await runOpenPr();
    const stored = await fx.tasks.read(ctx.task.id);
    assert.doesNotMatch(stored.evidence, /https?:\/\//);
  });

  it('refreshes ctx.task with the evidence', async () => {
    const { ctx } = await runOpenPr();
    assert.equal(ctx.task.evidence, (await fx.tasks.read(ctx.task.id)).evidence);
    assert.notEqual(ctx.task.evidence, '');
  });

  it('a second run of the task points the Evidence at its own run directory', async () => {
    const first = await runOpenPr();
    const second = await newRun(fx, { taskId: first.ctx.task.id });
    await addWorkspace(fx, second);
    await second.run.write('gates', GATES);
    await second.run.write('prove', PROVE);
    await second.run.write('review', REVIEW);
    assert.deepEqual(await openPrStep.run(second), { kind: 'continue' });
    const stored = await fx.tasks.read(first.ctx.task.id);
    assert.ok(stored.evidence.includes(`runs/${first.ctx.task.id}/2/report.md`), `evidence: ${stored.evidence}`);
    assert.ok(existsSync(second.run.reportPath));
  });

  it('writes the artifact pr with no URL, marked as a dry run', async () => {
    const { ctx } = await runOpenPr();
    assert.deepEqual(await ctx.run.read('pr'), { url: null, dryRun: true });
  });

  it('leaves the task status alone', async () => {
    const { ctx } = await readyRun();
    await fx.tasks.update(ctx.task.id, { status: 'in-progress' });
    await openPrStep.run(ctx);
    assert.equal((await fx.tasks.read(ctx.task.id)).status, 'in-progress');
  });
});

describe('open-pr with dry-run — no push (spec §8 dry-run, §2 principle 2)', () => {
  it('the remote gains no branch and no ref', async () => {
    const refsBefore = refs(fx.origin);
    const { workspace } = await runOpenPr();
    assert.equal(refs(fx.origin), refsBefore);
    assert.equal(gitOut(fx.origin, ['branch', '--list', workspace.branch]), '');
    assert.equal(gitOut(fx.origin, ['branch', '--list', 'factory/*']), '');
  });

  it('the clone has no remote-tracking ref for the run branch and the branch has no upstream', async () => {
    const { workspace } = await runOpenPr();
    const repo = repoPath(fx.home, 'fake');
    assert.equal(gitOut(repo, ['for-each-ref', `refs/remotes/origin/${workspace.branch}`]), '');
    assert.equal(gitOut(repo, ['for-each-ref', '--format=%(upstream)', `refs/heads/${workspace.branch}`]), '');
  });

  it('the worktree and its commit are left as they were', async () => {
    const { ctx, workspace } = await readyRun();
    const head = gitOut(workspace.path, ['rev-parse', 'HEAD']);
    await openPrStep.run(ctx);
    assert.equal(gitOut(workspace.path, ['rev-parse', 'HEAD']), head);
    assert.equal(gitOut(workspace.path, ['status', '--porcelain']), '');
    assert.equal(existsSync(join(workspace.path, 'report.md')), false, 'the report is not written into the worktree');
  });
});

describe('open-pr — change types and proof (FACTORY_SPEC §7.6)', () => {
  it('the report lists the change types and the screenshot section', async () => {
    const { ctx } = await runOpenPr();
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('- Change types: ui, feature'), report);
    assert.ok(report.includes('## Proof and report'), report);
    assert.ok(report.includes('![.factory/proof/x/screenshots/a.png](https://github.com/o/r/blob/abc/a.png?raw=true)'), report);
    assert.ok(report.includes('SHOWN-REPORT'), report);
  });

  it('config-change shows config and no proof section', async () => {
    const ctx = await newRun(fx, { flow: 'config-change' });
    await addWorkspace(fx, ctx);
    await ctx.run.write('gates', GATES);
    await ctx.run.write('review', REVIEW);
    await openPrStep.run(ctx);
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('- Change types: config'), report);
    assert.ok(!report.includes('## Proof and report'), report);
  });
});

describe('open-pr — missing inputs (spec §4.1: a throwing step is a harness error)', () => {
  for (const missing of ['gates', 'prove', 'review'] as const) {
    it(`throws when the ${missing} artifact is missing`, async () => {
      const ctx = await newRun(fx);
      await addWorkspace(fx, ctx);
      for (const [name, data] of [['gates', GATES], ['prove', PROVE], ['review', REVIEW]] as const) {
        if (name !== missing) await ctx.run.write(name, data);
      }
      await assert.rejects(openPrStep.run(ctx));
      assert.equal(await ctx.run.has('pr'), false);
    });
  }

  it('config-change flow: runs without a prove artifact and reports the proof as not applicable', async () => {
    const ctx = await newRun(fx, { flow: 'config-change' });
    await addWorkspace(fx, ctx);
    await ctx.run.write('gates', GATES);
    await ctx.run.write('review', REVIEW);
    assert.deepEqual(await openPrStep.run(ctx), { kind: 'continue' });
    const report = await readFile(ctx.run.reportPath, 'utf8');
    assert.ok(report.includes('this flow (config-change) has no prove step'), report);
  });

  it('throws when prepare has not set a workspace', async () => {
    const ctx = await newRun(fx);
    await ctx.run.write('gates', GATES);
    await ctx.run.write('prove', PROVE);
    await ctx.run.write('review', REVIEW);
    await assert.rejects(openPrStep.run(ctx));
  });
});
