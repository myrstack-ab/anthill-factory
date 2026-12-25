import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { commitAll, repoPath } from '../../src/git/workspace.js';
import type { Workspace } from '../../src/git/workspace.js';
import { runPipeline } from '../../src/pipeline/runner.js';
import { PROVE_FLOW_SKIPPED, PROVE_TEST_ONLY, proveStep } from '../../src/steps/prove.js';
import type { ProveArtifact } from '../../src/steps/prove.js';
import type { CriterionMethod, Step, StepResult } from '../../src/types.js';
import {
  addWorkspace,
  applyChange,
  COMMANDS,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  GREET_TEST,
  makeFixture,
  newRun,
  noisyCommand,
  normPath,
  SLEEP_COMMAND,
  WORLD_SOURCE,
  WORLD_TEST,
} from '../fixture.js';
import type { Change, Fixture, NewRunOptions, TaskRunContext } from '../fixture.js';

const NO_TEST_CRITERIA: { method: CriterionMethod; text: string }[] = [
  { method: 'inspect', text: 'The greeting text is updated.' },
  { method: 'human', text: 'The greeting reads naturally.' },
];

/** A test that passes at the base commit: it does not exercise the change. */
const TRIVIAL_TEST = "const assert = require('node:assert');\nconst greet = require('../src/greet.js');\nassert.equal(greet().slice(0, 5), 'hello');\n";

/** The change plus a test that proves nothing. */
const UNPROVEN_CHANGE: Change = { write: { 'src/greet.js': WORLD_SOURCE, 'tests/trivial.test.js': TRIVIAL_TEST } };

const SHORT_TIMEOUT = { files: 5, lines: 50, rewinds: 2, stepTimeoutMinutes: 0.05 };

let fx: Fixture;

before(async () => {
  fx = await makeFixture('prove');
});

after(async () => {
  await fx.cleanup();
});

/** The worktrees the project clone knows, as normalised paths. */
function worktreeList(): string[] {
  return gitOut(repoPath(fx.home, 'fake'), ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => normPath(line.slice('worktree '.length)))
    .sort();
}

interface ProveRun {
  ctx: TaskRunContext;
  workspace: Workspace;
  result: StepResult;
  artifact: ProveArtifact;
  worktreesBefore: string[];
  headBefore: string;
}

/** A new task and worktree with the change committed (the state `gates` leaves), then the `prove` step. */
async function runProve(change: Change, options: NewRunOptions = {}): Promise<ProveRun> {
  const ctx = await newRun(fx, options);
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, change);
  await commitAll(workspace.path, `${ctx.task.id}: ${ctx.task.title}`);
  const worktreesBefore = worktreeList();
  const headBefore = gitOut(workspace.path, ['rev-parse', 'HEAD']);
  const result = await proveStep.run(ctx);
  const artifact = await ctx.run.read<ProveArtifact>('prove');
  return { ctx, workspace, result, artifact, worktreesBefore, headBefore };
}

/** The second worktree is gone (directory and registration) and the run's own worktree is as it was. */
function assertProofWorktreeRemoved(run: ProveRun): void {
  assert.deepEqual(worktreeList(), run.worktreesBefore, 'the clone lists the same worktrees as before the proof');
  for (const suffix of ['-prove', '-proof', '-red', '-base']) {
    assert.equal(existsSync(`${run.workspace.path}${suffix}`), false);
  }
  assert.ok(existsSync(run.workspace.path), 'the run worktree is kept');
  assert.equal(gitOut(run.workspace.path, ['rev-parse', 'HEAD']), run.headBefore);
  assert.equal(gitOut(run.workspace.path, ['status', '--porcelain']), '');
}

describe('prove — when it runs (spec §7.3)', () => {
  it('no criterion with method test: continues at once without running the test command', async () => {
    // A test command exiting 0 would rewind if it ran.
    const project = fakeProject({ commands: { test: noisyCommand(1, 0) } });
    const run = await runProve(GOOD_CHANGE, { project, criteria: NO_TEST_CRITERIA });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.redExitCode, null);
    assert.doesNotMatch(run.artifact.tail, /out-1/);
    assertProofWorktreeRemoved(run);
  });

  it('no criterion at all: continues without running', async () => {
    const run = await runProve(GOOD_CHANGE, { project: fakeProject({ commands: { test: noisyCommand(1, 0) } }), criteria: [] });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
  });

  it('a project with no test command skips the proof: continue, ran false', async () => {
    const run = await runProve(GOOD_CHANGE, { project: fakeProject({ commands: { build: COMMANDS.build } }) });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.redExitCode, null);
    assertProofWorktreeRemoved(run);
  });

  it('runs when one of several criteria has method test', async () => {
    const run = await runProve(GOOD_CHANGE, {
      criteria: [
        { method: 'inspect', text: 'The greeting text is updated.' },
        { method: 'test', text: 'greet() returns the new greeting.' },
      ],
    });
    assert.equal(run.artifact.ran, true);
  });

  it('throws when prepare has not set a workspace', async () => {
    const ctx = await newRun(fx);
    await assert.rejects(proveStep.run(ctx));
  });
});

describe('prove — a change made only of test files (spec §7.3)', () => {
  // A test command exiting 0 at the base commit would rewind if the proof ran.
  const WOULD_REWIND = fakeProject({ commands: { test: noisyCommand(1, 0) } });

  it('an added test file alone: continues without running the test command', async () => {
    const run = await runProve({ write: { 'tests/extra.test.js': TRIVIAL_TEST } }, { project: WOULD_REWIND });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
    assert.doesNotMatch(run.artifact.tail, /out-1/, 'the test command did not run');
    assertProofWorktreeRemoved(run);
  });

  it('the revision flow skips prove whatever the criteria: no test command, no proof worktree', async () => {
    const run = await runProve(UNPROVEN_CHANGE, { project: WOULD_REWIND, flow: 'revision' });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.reason, PROVE_FLOW_SKIPPED);
    assert.match(run.artifact.tail, /flow skips prove/);
    assertProofWorktreeRemoved(run);
  });

  it('the one-shot and solution flows still run prove with a test criterion', async () => {
    for (const flow of ['one-shot', 'solution'] as const) {
      const run = await runProve(UNPROVEN_CHANGE, { project: WOULD_REWIND, flow });
      assert.equal(run.artifact.ran, true);
    }
  });

  it('the artifact records ran: false with reason `test-only change`', async () => {
    const run = await runProve({ write: { 'tests/extra.test.js': TRIVIAL_TEST } }, { project: WOULD_REWIND });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.reason, 'test-only change');
    assert.equal(PROVE_TEST_ONLY, 'test-only change');
    assert.equal(run.artifact.redExitCode, null);
  });

  it('a modified test file and an added one, nothing else: the proof does not apply either', async () => {
    const change: Change = { write: { 'tests/greet.test.js': `${GREET_TEST}// steadier\n`, 'tests/deep/more.test.js': TRIVIAL_TEST.replace('../src/', '../../src/') } };
    const run = await runProve(change, { project: WOULD_REWIND });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.reason, 'test-only change');
  });

  it('with the real test command too: a test that passes without any production change is not rewound', async () => {
    const run = await runProve({ write: { 'tests/extra.test.js': TRIVIAL_TEST } });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.reason, 'test-only change');
    assert.doesNotMatch(run.artifact.tail, /extra\.test\.js/);
  });

  it('a test file together with a non-test file still runs the proof', async () => {
    const change: Change = { write: { 'tests/extra.test.js': TRIVIAL_TEST, 'README.md': '# fake project\n\nNow with more tests.\n' } };
    const run = await runProve(change, { project: WOULD_REWIND });
    assert.equal(run.artifact.ran, true);
    assert.equal(run.artifact.redExitCode, 0);
    assert.match(run.artifact.tail, /out-1/, 'the test command ran');
    assert.equal(run.artifact.reason, undefined);
    assert.deepEqual(run.result, { kind: 'rewind', to: 'implement', findings: 'the new tests pass without the change' });
    assertProofWorktreeRemoved(run);
  });

  it('a test file together with a source file still runs the proof, and holds when the test needs the change', async () => {
    const run = await runProve(GOOD_CHANGE);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, true);
    assert.equal(run.artifact.redExitCode, 1);
    assert.equal(run.artifact.reason, undefined);
  });

  it('a change with no test file at all is not a test-only change', async () => {
    const run = await runProve({ write: { 'src/greet.js': WORLD_SOURCE } }, { project: WOULD_REWIND });
    assert.equal(run.artifact.ran, true);
    assert.equal(run.artifact.reason, undefined);
  });
});

describe('prove — red: the new tests fail without the change (spec §7.3)', () => {
  it('continues, with the non-zero exit code and the output tail in the artifact', async () => {
    const run = await runProve(GOOD_CHANGE);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, true);
    assert.equal(run.artifact.redExitCode, 1);
    assert.match(run.artifact.tail, /not ok world\.test\.js/);
    assertProofWorktreeRemoved(run);
  });

  it('runs at the base commit: the existing tests still pass there, only the new one fails', async () => {
    const run = await runProve(GOOD_CHANGE);
    assert.match(run.artifact.tail, /^ok greet\.test\.js$/m);
    assert.match(run.artifact.tail, /^not ok world\.test\.js/m);
  });

  it('copies only files matching a tests glob: a test needing a source file of the change fails to load, which holds', async () => {
    const change: Change = {
      write: {
        'src/farewell.js': "module.exports = function farewell() {\n  return 'bye';\n};\n",
        'tests/farewell.test.js': "const assert = require('node:assert');\nconst farewell = require('../src/farewell.js');\nassert.equal(farewell(), 'bye');\n",
      },
    };
    const run = await runProve(change);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, true);
    assert.notEqual(run.artifact.redExitCode, 0);
    assert.match(run.artifact.tail, /not ok farewell\.test\.js/);
    assertProofWorktreeRemoved(run);
  });

  it('copies a modified test file as well as an added one', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, 'tests/greet.test.js': WORLD_TEST } };
    const run = await runProve(change);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.match(run.artifact.tail, /not ok greet\.test\.js/);
  });

  it('copies a test file into a directory the base commit does not have', async () => {
    const nested = WORLD_TEST.replace('../src/greet.js', '../../../src/greet.js');
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, 'tests/deep/nested/world.test.js': nested } };
    const run = await runProve(change);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.match(run.artifact.tail, /not ok world\.test\.js/);
    assertProofWorktreeRemoved(run);
  });

  it('a test file the change deleted is not copied and does not break the proof', async () => {
    const change: Change = { write: { ...GOOD_CHANGE.write }, remove: ['tests/greet.test.js'] };
    const run = await runProve(change);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.ran, true);
    assert.match(run.artifact.tail, /^ok greet\.test\.js$/m, 'the base commit still has the deleted test');
  });
});

describe('prove — green without the change (spec §7.3)', () => {
  it('rewinds to implement with findings `the new tests pass without the change`', async () => {
    const run = await runProve(UNPROVEN_CHANGE);
    assert.deepEqual(run.result, { kind: 'rewind', to: 'implement', findings: 'the new tests pass without the change' });
    assertProofWorktreeRemoved(run);
  });

  it('records ran true and exit code 0', async () => {
    const run = await runProve(UNPROVEN_CHANGE);
    assert.equal(run.artifact.ran, true);
    assert.equal(run.artifact.redExitCode, 0);
    assert.match(run.artifact.tail, /^ok trivial\.test\.js$/m);
  });

  it('a change whose test criterion comes with no test file at all rewinds too', async () => {
    const run = await runProve({ write: { 'src/greet.js': WORLD_SOURCE } });
    assert.equal(run.result.kind, 'rewind');
    assert.equal(run.artifact.redExitCode, 0);
  });

  it('through the runner: implement receives the findings from prove and a real test then holds', async () => {
    const ctx = await newRun(fx);
    const workspace = await addWorkspace(fx, ctx);
    const attempts: Change[] = [UNPROVEN_CHANGE, { write: { 'tests/world.test.js': WORLD_TEST }, remove: ['tests/trivial.test.js'] }];
    const seen: TaskRunContext['findings'][] = [];
    let call = 0;
    const implement: Step = {
      name: 'implement',
      async run(runCtx) {
        seen.push(runCtx.findings ? { ...runCtx.findings } : undefined);
        await applyChange(workspace.path, attempts[call] ?? {});
        call += 1;
        await commitAll(workspace.path, 'attempt');
        return { kind: 'continue' };
      },
    };

    const ending = await runPipeline([implement, proveStep], ctx);

    assert.equal(ending.kind, 'completed');
    assert.equal(ctx.rewinds, 1);
    assert.deepEqual(seen, [undefined, { from: 'prove', text: 'the new tests pass without the change' }]);
    const artifact = await ctx.run.read<ProveArtifact>('prove');
    assert.equal(artifact.ran, true);
    assert.notEqual(artifact.redExitCode, 0);
  });
});

describe('prove — install in the proof worktree (spec §7.3 step 3)', () => {
  it('runs the install command in the second worktree before the test command', async () => {
    // The test command exits 1 only when `installed.txt` exists in its working directory.
    const install = `node -e "require('node:fs').writeFileSync('installed.txt', '1')"`;
    const project = fakeProject({ commands: { install, test: 'node check.js installed.txt' } });
    const run = await runProve(GOOD_CHANGE, { project });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.redExitCode, 1);
    assert.match(run.artifact.tail, /installed\.txt present/);
    assert.equal(existsSync(`${run.workspace.path}/installed.txt`), false, 'install did not run in the run worktree');
    assertProofWorktreeRemoved(run);
  });

  it('a failing install aborts with reason `proof setup failed: <command>`', async () => {
    const install = noisyCommand(2, 7);
    const project = fakeProject({ commands: { install, test: COMMANDS.test } });
    const run = await runProve(GOOD_CHANGE, { project });
    assert.equal(run.result.kind, 'abort');
    assert.ok(run.result.kind === 'abort');
    assert.equal(run.result.reason, `proof setup failed: ${install}`);
    assertProofWorktreeRemoved(run);
  });

  it('a failing install proves nothing: no red exit code, no rewind, even when the tests would pass', async () => {
    const project = fakeProject({ commands: { install: noisyCommand(1, 1), test: COMMANDS.test } });
    const run = await runProve(UNPROVEN_CHANGE, { project });
    assert.equal(run.result.kind, 'abort');
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.redExitCode, null);
    assert.doesNotMatch(run.artifact.tail, /trivial\.test\.js/, 'the test command did not run');
  });

  it('an install that times out aborts with reason `proof setup failed: <command>`', async () => {
    const project = fakeProject({ commands: { install: SLEEP_COMMAND, test: COMMANDS.test }, limits: SHORT_TIMEOUT });
    const run = await runProve(GOOD_CHANGE, { project });
    assert.equal(run.result.kind, 'abort');
    assert.ok(run.result.kind === 'abort');
    assert.equal(run.result.reason, `proof setup failed: ${SLEEP_COMMAND}`);
    assert.equal(run.artifact.ran, false);
    assertProofWorktreeRemoved(run);
  });
});

describe('prove — test command timeout (spec §7.3)', () => {
  it('aborts with reason `proof inconclusive: test command timed out`', async () => {
    const project = fakeProject({ commands: { test: SLEEP_COMMAND }, limits: SHORT_TIMEOUT });
    const run = await runProve(GOOD_CHANGE, { project });
    assert.equal(run.result.kind, 'abort');
    assert.ok(run.result.kind === 'abort');
    assert.equal(run.result.reason, 'proof inconclusive: test command timed out');
    assertProofWorktreeRemoved(run);
  });

  it('a timeout is not a red result: the artifact records no exit code', async () => {
    const project = fakeProject({ commands: { test: SLEEP_COMMAND }, limits: SHORT_TIMEOUT });
    const run = await runProve(GOOD_CHANGE, { project });
    assert.equal(run.artifact.ran, false);
    assert.equal(run.artifact.redExitCode, null);
  });

  it('through the runner the run ends aborted at prove', async () => {
    const project = fakeProject({ commands: { test: SLEEP_COMMAND }, limits: SHORT_TIMEOUT });
    const ctx = await newRun(fx, { project });
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, GOOD_CHANGE);
    await commitAll(workspace.path, 'change');
    const ending = await runPipeline([proveStep], ctx);
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'prove');
    assert.equal(ending.reason, 'proof inconclusive: test command timed out');
    assert.equal(ctx.rewinds, 0);
  });
});

describe('prove — the artifact (spec §7.3)', () => {
  it('has exactly ran, redExitCode and tail', async () => {
    const run = await runProve(GOOD_CHANGE);
    assert.deepEqual(Object.keys(run.artifact).sort(), ['ran', 'redExitCode', 'tail']);
    assert.equal(typeof run.artifact.ran, 'boolean');
    assert.equal(typeof run.artifact.redExitCode, 'number');
    assert.equal(typeof run.artifact.tail, 'string');
  });

  it('the tail holds at most the last 60 lines of the test command output', async () => {
    const run = await runProve(GOOD_CHANGE, { project: fakeProject({ commands: { test: noisyCommand(100, 3) } }) });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.artifact.redExitCode, 3);
    const tail = run.artifact.tail.split(/\r?\n/);
    assert.equal(tail.length, 60);
    assert.equal(tail[0], 'out-41');
    assert.equal(tail[59], 'out-100');
  });

  it('is written when the proof did not run', async () => {
    const run = await runProve(GOOD_CHANGE, { criteria: NO_TEST_CRITERIA });
    assert.equal(await run.ctx.run.has('prove'), true);
    assert.deepEqual(Object.keys(run.artifact).sort(), ['ran', 'redExitCode', 'tail']);
  });

  it('leaves the base test file content of the run worktree alone', async () => {
    const run = await runProve(GOOD_CHANGE);
    assert.equal(gitOut(run.workspace.path, ['show', 'HEAD:tests/greet.test.js']) + '\n', GREET_TEST);
  });
});
