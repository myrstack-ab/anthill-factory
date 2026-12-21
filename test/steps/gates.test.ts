import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ChangedFile, Workspace } from '../../src/git/workspace.js';
import { commitAll } from '../../src/git/workspace.js';
import { runPipeline } from '../../src/pipeline/runner.js';
import { gatesStep, structuralGates } from '../../src/steps/gates.js';
import type { GateResult, StructuralGateInput } from '../../src/steps/gates.js';
import type { CriterionMethod, Step, StepResult } from '../../src/types.js';
import {
  addWorkspace,
  applyChange,
  COMMANDS,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  GREET_SOURCE,
  GREET_TEST,
  lines,
  makeFixture,
  newRun,
  noisyCommand,
  WORLD_SOURCE,
  WORLD_TEST,
} from '../fixture.js';
import type { Change, Fixture, NewRunOptions, TaskRunContext } from '../fixture.js';

const STRUCTURAL = ['change-exists', 'size', 'protected', 'tests-kept', 'tests-added'];
const ALL_GATES = [...STRUCTURAL, 'build', 'lint', 'test'];

const TEST_CRITERION: { method: CriterionMethod; text: string }[] = [{ method: 'test', text: 'greet() returns the new greeting.' }];
const INSPECT_CRITERION: { method: CriterionMethod; text: string }[] = [{ method: 'inspect', text: 'The greeting text is updated.' }];

/** A source-only change: 1 file, 2 lines. */
const SOURCE_ONLY: Change = { write: { 'src/greet.js': WORLD_SOURCE } };

let fx: Fixture;

before(async () => {
  fx = await makeFixture('gates');
});

after(async () => {
  await fx.cleanup();
});

interface GatesRun {
  ctx: TaskRunContext;
  workspace: Workspace;
  result: StepResult;
  artifact: GateResult[];
}

/** A new task and worktree, the change applied uncommitted (as `implement` leaves it), then the `gates` step. */
async function runGates(change: Change, options: NewRunOptions = {}): Promise<GatesRun> {
  const ctx = await newRun(fx, options);
  const workspace = await addWorkspace(fx, ctx);
  await applyChange(workspace.path, change);
  const result = await gatesStep.run(ctx);
  const artifact = await ctx.run.read<GateResult[]>('gates');
  return { ctx, workspace, result, artifact };
}

function names(artifact: GateResult[]): string[] {
  return artifact.map((gate) => gate.name);
}

/** Asserts a rewind to `implement` whose findings name the gate; returns the findings. */
function assertRewind(result: StepResult, gate: string): string {
  assert.equal(result.kind, 'rewind');
  assert.ok(result.kind === 'rewind');
  assert.equal(result.to, 'implement');
  assert.ok(result.findings.includes(gate), `findings name the gate ${gate}: ${result.findings}`);
  return result.findings;
}

/** Asserts the artifact ends in the failed gate `gate`, every earlier gate passed, and the names are a prefix of the §7.2 order. */
function assertStoppedAt(artifact: GateResult[], gate: string, order: string[] = ALL_GATES): GateResult {
  const index = order.indexOf(gate);
  assert.ok(index >= 0);
  assert.deepEqual(names(artifact), order.slice(0, index + 1));
  assert.deepEqual(
    artifact.map((entry) => entry.passed),
    order.slice(0, index + 1).map((name) => name !== gate),
  );
  return artifact[artifact.length - 1]!;
}

describe('gates — all passing (spec §7.2)', () => {
  it('a change that satisfies every gate continues', async () => {
    const { result } = await runGates(GOOD_CHANGE);
    assert.deepEqual(result, { kind: 'continue' });
  });

  it('the artifact lists every gate in the §7.2 order, all passed', async () => {
    const { artifact } = await runGates(GOOD_CHANGE);
    assert.deepEqual(names(artifact), ALL_GATES);
    assert.ok(artifact.every((gate) => gate.passed === true));
  });

  it('a command gate entry carries the command, exit code 0 and the output tail', async () => {
    const { artifact } = await runGates(GOOD_CHANGE);
    const byName = new Map(artifact.map((gate) => [gate.name as string, gate]));
    for (const name of ['build', 'lint', 'test'] as const) {
      const gate = byName.get(name);
      assert.equal(gate?.command, COMMANDS[name]);
      assert.equal(gate?.exitCode, 0);
      assert.equal(typeof gate?.tail, 'string');
    }
    assert.match(byName.get('build')?.tail ?? '', /ok FAIL_BUILD/);
    assert.match(byName.get('test')?.tail ?? '', /ok world\.test\.js/);
  });

  it('commits all changes in the worktree as `<ID>: <title>` before judging them', async () => {
    const { ctx, workspace } = await runGates(GOOD_CHANGE, { title: 'Greet the "whole" world' });
    assert.equal(gitOut(workspace.path, ['log', '-1', '--format=%s']), `${ctx.task.id}: Greet the "whole" world`);
    assert.equal(gitOut(workspace.path, ['status', '--porcelain']), '');
    assert.equal(gitOut(workspace.path, ['rev-parse', 'HEAD~1']), workspace.baseSha);
    const committed = gitOut(workspace.path, ['show', '--name-only', '--format=', 'HEAD']).split(/\r?\n/).sort();
    assert.deepEqual(committed, ['src/greet.js', 'tests/world.test.js']);
  });

  it('judges the diff from the base commit: a change that is already committed passes too', async () => {
    const ctx = await newRun(fx);
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, GOOD_CHANGE);
    await commitAll(workspace.path, 'committed by the implementer');
    assert.deepEqual(await gatesStep.run(ctx), { kind: 'continue' });
    assert.deepEqual(names(await ctx.run.read<GateResult[]>('gates')), ALL_GATES);
  });

  it('an absent command is skipped: no entry for it, and the step continues', async () => {
    const none = await runGates(GOOD_CHANGE, { project: fakeProject({ commands: {} }) });
    assert.deepEqual(none.result, { kind: 'continue' });
    assert.deepEqual(names(none.artifact), STRUCTURAL);

    const testOnly = await runGates(GOOD_CHANGE, { project: fakeProject({ commands: { test: COMMANDS.test } }) });
    assert.deepEqual(testOnly.result, { kind: 'continue' });
    assert.deepEqual(names(testOnly.artifact), [...STRUCTURAL, 'test']);
  });

  it('throws when prepare has not set a workspace', async () => {
    const ctx = await newRun(fx);
    await assert.rejects(gatesStep.run(ctx));
  });
});

describe('gates — change-exists (spec §7.2)', () => {
  it('fails when the worktree holds no change: rewind to implement, the artifact ends there', async () => {
    const { result, artifact, workspace } = await runGates({});
    assertRewind(result, 'change-exists');
    assertStoppedAt(artifact, 'change-exists');
    assert.equal(gitOut(workspace.path, ['rev-parse', 'HEAD']), workspace.baseSha);
  });

  it('fails when the change nets out to the base content', async () => {
    const ctx = await newRun(fx);
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, GOOD_CHANGE);
    await commitAll(workspace.path, 'first attempt');
    await applyChange(workspace.path, { write: { 'src/greet.js': GREET_SOURCE }, remove: ['tests/world.test.js'] });
    assertRewind(await gatesStep.run(ctx), 'change-exists');
  });
});

describe('gates — size (spec §7.2)', () => {
  const limits = (files: number, lineLimit: number) => ({ files, lines: lineLimit, rewinds: 2, stepTimeoutMinutes: 1 });

  it('fails when more files changed than limits.files', async () => {
    const { result, artifact } = await runGates(GOOD_CHANGE, { project: fakeProject({ limits: limits(1, 400) }) });
    assertRewind(result, 'size');
    assertStoppedAt(artifact, 'size');
  });

  it('fails when lines added + removed exceed limits.lines', async () => {
    // GOOD_CHANGE: 1 added + 1 removed in the source, 3 added in the test = 5.
    const { result, artifact } = await runGates(GOOD_CHANGE, { project: fakeProject({ limits: limits(10, 4) }) });
    assertRewind(result, 'size');
    assertStoppedAt(artifact, 'size');
  });

  it('counts removed lines as well as added ones', async () => {
    // README.md deleted: 0 added, 1 removed; the source: 1 + 1. Limit 2 < 3.
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE }, remove: ['README.md'] };
    const { result } = await runGates(change, { criteria: INSPECT_CRITERION, project: fakeProject({ limits: limits(10, 2) }) });
    assertRewind(result, 'size');
  });

  it('passes when files and lines are exactly at the limits', async () => {
    const { result, artifact } = await runGates(GOOD_CHANGE, { project: fakeProject({ limits: limits(2, 5) }) });
    assert.deepEqual(result, { kind: 'continue' });
    assert.deepEqual(names(artifact), ALL_GATES);
  });

  it('a large added file fails by lines alone', async () => {
    const change: Change = { write: { 'docs/big.md': lines(60) } };
    const { result } = await runGates(change, { criteria: INSPECT_CRITERION });
    assertRewind(result, 'size');
  });
});

describe('gates — protected (spec §7.2, §6 globs)', () => {
  it('fails when a changed file matches a protected glob; the findings name the path', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, '.github/workflows/ci.yml': 'name: changed\n' } };
    const { result, artifact } = await runGates(change, { criteria: INSPECT_CRITERION });
    const findings = assertRewind(result, 'protected');
    assert.ok(findings.includes('.github/workflows/ci.yml'));
    assert.ok(!findings.includes('src/greet.js'), 'only the offending paths are listed');
    assertStoppedAt(artifact, 'protected');
  });

  it('fails for an added file under a `**/` glob at any depth', async () => {
    const change: Change = { write: { 'config/deploy/.env.local': 'KEY=1\n' } };
    const { result } = await runGates(change, { criteria: INSPECT_CRITERION });
    assert.ok(assertRewind(result, 'protected').includes('config/deploy/.env.local'));
  });

  it('fails for a deleted protected file', async () => {
    const { result } = await runGates({ remove: ['.github/workflows/ci.yml'] }, { criteria: INSPECT_CRITERION });
    assert.ok(assertRewind(result, 'protected').includes('.github/workflows/ci.yml'));
  });

  it('fails for a root-anchored literal glob at the root', async () => {
    const { result } = await runGates({ write: { 'package-lock.json': '{}\n' } }, { criteria: INSPECT_CRITERION });
    assert.ok(assertRewind(result, 'protected').includes('package-lock.json'));
  });

  it('passes for the same file name in a subdirectory (root anchoring)', async () => {
    const { result, artifact } = await runGates({ write: { 'packages/app/package-lock.json': '{}\n' } }, { criteria: INSPECT_CRITERION });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(artifact.find((gate) => gate.name === 'protected')?.passed, true);
  });
});

describe('gates — tests-kept (spec §7.2)', () => {
  it('fails when a file matching a tests glob is deleted; the findings name the path', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE }, remove: ['tests/greet.test.js'] };
    const { result, artifact } = await runGates(change, { criteria: INSPECT_CRITERION });
    const findings = assertRewind(result, 'tests-kept');
    assert.ok(findings.includes('tests/greet.test.js'));
    assertStoppedAt(artifact, 'tests-kept');
  });

  it('passes when a non-test file is deleted', async () => {
    const { result, artifact } = await runGates({ remove: ['README.md'] }, { criteria: INSPECT_CRITERION });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(artifact.find((gate) => gate.name === 'tests-kept')?.passed, true);
  });

  it('passes when a test file is modified rather than deleted', async () => {
    const change: Change = { write: { 'tests/greet.test.js': `${GREET_TEST}// still here\n` } };
    const { result, artifact } = await runGates(change, { criteria: INSPECT_CRITERION });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(artifact.find((gate) => gate.name === 'tests-kept')?.passed, true);
  });
});

describe('gates — tests-added (spec §7.2)', () => {
  it('fails when a criterion has method test and the diff touches no test file', async () => {
    const { result, artifact } = await runGates(SOURCE_ONLY, { criteria: TEST_CRITERION });
    assertRewind(result, 'tests-added');
    assertStoppedAt(artifact, 'tests-added');
  });

  it('fails when the added file does not match a tests glob', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, 'tests/world.spec.js': WORLD_TEST } };
    const { result } = await runGates(change, { criteria: TEST_CRITERION });
    assertRewind(result, 'tests-added');
  });

  it('passes when the diff adds a file matching a tests glob', async () => {
    const { result, artifact } = await runGates(GOOD_CHANGE, { criteria: TEST_CRITERION });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(artifact.find((gate) => gate.name === 'tests-added')?.passed, true);
  });

  it('passes when the diff modifies an existing test file', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, 'tests/greet.test.js': WORLD_TEST } };
    const { result, artifact } = await runGates(change, { criteria: TEST_CRITERION });
    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(artifact.find((gate) => gate.name === 'tests-added')?.passed, true);
  });

  it('does not apply when no criterion has method test: a source-only change continues', async () => {
    const { result, artifact } = await runGates(SOURCE_ONLY, {
      criteria: [
        { method: 'inspect', text: 'The greeting text is updated.' },
        { method: 'human', text: 'The greeting reads naturally.' },
      ],
    });
    assert.deepEqual(result, { kind: 'continue' });
    assert.ok(artifact.every((gate) => gate.passed));
    assert.deepEqual(names(artifact).slice(-3), ['build', 'lint', 'test']);
  });

  it('applies when only one of several criteria has method test', async () => {
    const { result } = await runGates(SOURCE_ONLY, {
      criteria: [
        { method: 'inspect', text: 'The greeting text is updated.' },
        { method: 'test', text: 'greet() returns the new greeting.' },
      ],
    });
    assertRewind(result, 'tests-added');
  });
});

describe('gates — build, lint, test commands (spec §7.2)', () => {
  it('a failing build rewinds with the gate name and the command output; lint and test do not run', async () => {
    const change: Change = { write: { ...GOOD_CHANGE.write, FAIL_BUILD: 'x\n' } };
    const { result, artifact } = await runGates(change);
    const findings = assertRewind(result, 'build');
    assert.match(findings, /FAIL_BUILD present/);
    const gate = assertStoppedAt(artifact, 'build');
    assert.equal(gate.command, COMMANDS.build);
    assert.equal(gate.exitCode, 1);
    assert.match(gate.tail ?? '', /FAIL_BUILD present/);
  });

  it('a failing lint rewinds after a passing build; test does not run', async () => {
    const change: Change = { write: { ...GOOD_CHANGE.write, FAIL_LINT: 'x\n' } };
    const { result, artifact } = await runGates(change);
    assert.match(assertRewind(result, 'lint'), /FAIL_LINT present/);
    const gate = assertStoppedAt(artifact, 'lint');
    assert.equal(gate.command, COMMANDS.lint);
    assert.equal(gate.exitCode, 1);
  });

  it('a failing test command rewinds with the failing test in the findings', async () => {
    // The new test expects the new greeting but the source is unchanged.
    const change: Change = { write: { 'tests/world.test.js': WORLD_TEST } };
    const { result, artifact } = await runGates(change);
    assert.match(assertRewind(result, 'test'), /not ok world\.test\.js/);
    const gate = assertStoppedAt(artifact, 'test');
    assert.equal(gate.command, COMMANDS.test);
    assert.equal(gate.exitCode, 1);
    assert.match(gate.tail ?? '', /not ok world\.test\.js/);
  });

  it('the exit code of the failing command is recorded', async () => {
    const project = fakeProject({ commands: { build: noisyCommand(2, 7) } });
    const { artifact } = await runGates(GOOD_CHANGE, { project });
    const gate = assertStoppedAt(artifact, 'build', [...STRUCTURAL, 'build']);
    assert.equal(gate.exitCode, 7);
  });

  it('the findings and the artifact tail hold the last 60 lines of the command output', async () => {
    const project = fakeProject({ commands: { lint: noisyCommand(100, 1) } });
    const { result, artifact } = await runGates(GOOD_CHANGE, { project });
    const findingLines = assertRewind(result, 'lint').split(/\r?\n/);
    assert.ok(findingLines.includes('out-41'));
    assert.ok(findingLines.includes('out-100'));
    assert.ok(!findingLines.includes('out-40'));

    const tail = (assertStoppedAt(artifact, 'lint', [...STRUCTURAL, 'lint']).tail ?? '').split(/\r?\n/);
    assert.equal(tail.length, 60);
    assert.equal(tail[0], 'out-41');
    assert.equal(tail[59], 'out-100');
  });

  it('commands run in the worktree against the committed change', async () => {
    // `node run-tests.js` passes only where both the changed source and the new test are present.
    const { artifact } = await runGates(GOOD_CHANGE, { project: fakeProject({ commands: { test: COMMANDS.test } }) });
    const gate = artifact[artifact.length - 1];
    assert.equal(gate?.name, 'test');
    assert.match(gate?.tail ?? '', /ok greet\.test\.js/);
    assert.match(gate?.tail ?? '', /ok world\.test\.js/);
  });
});

describe('gates — order and stop at the first failure (spec §7.2)', () => {
  it('several violations: only the first gate in order fails and nothing after it runs', async () => {
    // Too many files, a protected path, a deleted test, no test added, a failing build.
    const change: Change = {
      write: { 'src/greet.js': WORLD_SOURCE, '.github/workflows/ci.yml': 'name: changed\n', FAIL_BUILD: 'x\n' },
      remove: ['tests/greet.test.js'],
    };
    const project = fakeProject({ limits: { files: 2, lines: 400, rewinds: 2, stepTimeoutMinutes: 1 } });
    const { result, artifact } = await runGates(change, { project, criteria: TEST_CRITERION });
    assertRewind(result, 'size');
    assertStoppedAt(artifact, 'size');
  });

  it('protected is judged before tests-kept', async () => {
    const change: Change = { write: { '.github/workflows/ci.yml': 'name: changed\n' }, remove: ['tests/greet.test.js'] };
    const { result, artifact } = await runGates(change, { criteria: TEST_CRITERION });
    assertRewind(result, 'protected');
    assertStoppedAt(artifact, 'protected');
  });

  it('tests-kept is judged before tests-added', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE }, remove: ['tests/greet.test.js'] };
    const { result, artifact } = await runGates(change, { criteria: TEST_CRITERION });
    assertRewind(result, 'tests-kept');
    assertStoppedAt(artifact, 'tests-kept');
  });

  it('the structural gates are judged before any command runs', async () => {
    const change: Change = { write: { 'src/greet.js': WORLD_SOURCE, FAIL_BUILD: 'x\n' } };
    const { result, artifact } = await runGates(change, { criteria: TEST_CRITERION });
    assertRewind(result, 'tests-added');
    assertStoppedAt(artifact, 'tests-added');
    assert.ok(artifact.every((gate) => gate.command === undefined));
  });

  it('build is run before lint, lint before test', async () => {
    const change: Change = { write: { 'tests/world.test.js': WORLD_TEST, FAIL_BUILD: 'x\n', FAIL_LINT: 'x\n' } };
    const both = await runGates(change);
    assertRewind(both.result, 'build');
    assertStoppedAt(both.artifact, 'build');

    const lintAndTest = await runGates({ write: { 'tests/world.test.js': WORLD_TEST, FAIL_LINT: 'x\n' } });
    assertRewind(lintAndTest.result, 'lint');
    assertStoppedAt(lintAndTest.artifact, 'lint');
  });
});

describe('gates — the artifact (spec §7.2)', () => {
  it('every entry has a gate name and a boolean passed; only command gates carry command, exitCode and tail', async () => {
    const { artifact } = await runGates(GOOD_CHANGE);
    assert.ok(Array.isArray(artifact));
    for (const gate of artifact) {
      assert.ok(ALL_GATES.includes(gate.name), `gate name ${gate.name}`);
      assert.equal(typeof gate.passed, 'boolean');
      if (STRUCTURAL.includes(gate.name)) {
        assert.equal(gate.command, undefined);
        assert.equal(gate.exitCode, undefined);
        assert.equal(gate.tail, undefined);
      } else {
        assert.equal(typeof gate.command, 'string');
        assert.equal(typeof gate.exitCode, 'number');
        assert.equal(typeof gate.tail, 'string');
      }
    }
  });

  it('is written on failure as well, with the failed gate last', async () => {
    const { ctx, artifact } = await runGates({});
    assert.equal(await ctx.run.has('gates'), true);
    assert.equal(artifact[artifact.length - 1]?.passed, false);
  });
});

describe('gates — rewind to implement through the runner (spec §4.1, §7.2)', () => {
  /** An `implement` stand-in: applies `attempts[i]` on its i-th call and records the findings it was handed. */
  function implementStep(workspacePath: () => string, attempts: Change[], seen: (TaskRunContext['findings'])[]): Step {
    let call = 0;
    return {
      name: 'implement',
      async run(ctx) {
        seen.push(ctx.findings ? { ...ctx.findings } : undefined);
        const change = attempts[Math.min(call, attempts.length - 1)] ?? {};
        call += 1;
        await applyChange(workspacePath(), change);
        return { kind: 'continue' };
      },
    };
  }

  it('a failed gate hands its findings to implement; the fixed change then passes', async () => {
    const ctx = await newRun(fx, { criteria: TEST_CRITERION });
    const workspace = await addWorkspace(fx, ctx);
    const seen: (TaskRunContext['findings'])[] = [];
    const implement = implementStep(() => workspace.path, [SOURCE_ONLY, { write: { 'tests/world.test.js': WORLD_TEST } }], seen);

    const ending = await runPipeline([implement, gatesStep], ctx);

    assert.equal(ending.kind, 'completed');
    assert.equal(ctx.rewinds, 1);
    assert.equal(seen.length, 2);
    assert.equal(seen[0], undefined);
    assert.equal(seen[1]?.from, 'gates');
    assert.match(seen[1]?.text ?? '', /tests-added/);

    const timeline = await ctx.run.timeline();
    assert.deepEqual(
      timeline.map((entry) => `${entry.step}:${entry.result.kind}`),
      ['implement:continue', 'gates:rewind', 'implement:continue', 'gates:continue'],
    );
    assert.deepEqual(names(await ctx.run.read<GateResult[]>('gates')), ALL_GATES);
  });

  it('a failing command hands the output tail to implement', async () => {
    const ctx = await newRun(fx);
    const workspace = await addWorkspace(fx, ctx);
    const seen: (TaskRunContext['findings'])[] = [];
    const implement = implementStep(
      () => workspace.path,
      [{ write: { ...GOOD_CHANGE.write, FAIL_LINT: 'x\n' } }, { remove: ['FAIL_LINT'] }],
      seen,
    );

    const ending = await runPipeline([implement, gatesStep], ctx);

    assert.equal(ending.kind, 'completed');
    assert.equal(seen[1]?.from, 'gates');
    assert.match(seen[1]?.text ?? '', /lint/);
    assert.match(seen[1]?.text ?? '', /FAIL_LINT present/);
  });

  it('a gate that keeps failing aborts once the rewind budget is used, carrying the findings', async () => {
    const project = fakeProject({ limits: { files: 5, lines: 50, rewinds: 1, stepTimeoutMinutes: 1 } });
    const ctx = await newRun(fx, { project });
    const workspace = await addWorkspace(fx, ctx);
    const seen: (TaskRunContext['findings'])[] = [];

    const ending = await runPipeline([implementStep(() => workspace.path, [{}], seen), gatesStep], ctx);

    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'gates');
    assert.match(ending.detail ?? '', /change-exists/);
    assert.equal(seen.length, 2);
    assert.equal(ctx.rewinds, 1);
  });
});

describe('structuralGates — the gates that need no command (spec §7.2)', () => {
  const file = (path: string, status: ChangedFile['status'] = 'modified', added = 1, removed = 0): ChangedFile => ({
    path,
    status,
    added,
    removed,
  });
  const input = (overrides: Partial<StructuralGateInput>): StructuralGateInput => ({
    files: [file('src/a.go'), file('src/a_test.go', 'added', 3)],
    limits: { files: 10, lines: 400 },
    tests: ['**/*_test.go'],
    protected: ['.github/**', '**/.env*', 'go.sum'],
    hasTestCriterion: true,
    ...overrides,
  });
  const last = (results: GateResult[]): GateResult => results[results.length - 1]!;

  it('all five pass, in order, for a change within bounds', () => {
    const results = structuralGates(input({}));
    assert.deepEqual(names(results), STRUCTURAL);
    assert.ok(results.every((gate) => gate.passed));
  });

  it('change-exists fails on an empty file list and nothing else is judged', () => {
    const results = structuralGates(input({ files: [] }));
    assert.deepEqual(names(results), ['change-exists']);
    assert.equal(last(results).passed, false);
  });

  it('size: files changed <= limits.files passes at the limit and fails one above', () => {
    const three = [file('a'), file('b'), file('c_test.go')];
    assert.ok(structuralGates(input({ files: three, limits: { files: 3, lines: 400 } })).every((gate) => gate.passed));
    const over = structuralGates(input({ files: three, limits: { files: 2, lines: 400 } }));
    assert.deepEqual(names(over), ['change-exists', 'size']);
    assert.equal(last(over).passed, false);
  });

  it('size: lines added + removed <= limits.lines passes at the limit and fails one above', () => {
    const files = [file('a.go', 'modified', 6, 3), file('a_test.go', 'added', 1, 0)];
    assert.ok(structuralGates(input({ files, limits: { files: 10, lines: 10 } })).every((gate) => gate.passed));
    const over = structuralGates(input({ files, limits: { files: 10, lines: 9 } }));
    assert.deepEqual(names(over), ['change-exists', 'size']);
    assert.equal(last(over).passed, false);
  });

  it('protected fails for each kind of glob and passes for an unanchored look-alike', () => {
    for (const path of ['.github/workflows/ci.yml', 'svc/.env.local', 'go.sum']) {
      const results = structuralGates(input({ files: [file(path), file('a_test.go')] }));
      assert.deepEqual(names(results), ['change-exists', 'size', 'protected'], path);
      assert.equal(last(results).passed, false, path);
    }
    assert.ok(structuralGates(input({ files: [file('vendor/go.sum'), file('a_test.go')] })).every((gate) => gate.passed));
  });

  it('tests-kept fails for a deleted test file and passes for a deleted non-test file', () => {
    const deleted = structuralGates(input({ files: [file('pkg/a_test.go', 'deleted', 0, 9), file('b_test.go', 'added')] }));
    assert.deepEqual(names(deleted), ['change-exists', 'size', 'protected', 'tests-kept']);
    assert.equal(last(deleted).passed, false);
    assert.ok(structuralGates(input({ files: [file('pkg/a.go', 'deleted', 0, 9), file('b_test.go', 'added')] })).every((gate) => gate.passed));
  });

  it('tests-added: an added or a modified test file satisfies it; a source-only diff does not', () => {
    assert.ok(structuralGates(input({ files: [file('a_test.go', 'added')] })).every((gate) => gate.passed));
    assert.ok(structuralGates(input({ files: [file('a_test.go', 'modified')] })).every((gate) => gate.passed));
    const none = structuralGates(input({ files: [file('a.go')] }));
    assert.deepEqual(names(none), STRUCTURAL);
    assert.equal(last(none).passed, false);
  });

  it('tests-added is not required without a test criterion', () => {
    const results = structuralGates(input({ files: [file('a.go')], hasTestCriterion: false }));
    assert.ok(results.every((gate) => gate.passed));
  });
});

describe('gates — the config-change flow (FAC-33)', () => {
  const PROTECTED = ['.github/**', '**/.env*', 'factory.yml', 'projects/**'];
  const CONFIG = { write: { 'projects/portal.yml': 'name: portal\n' } };

  async function runIn(flow: 'config-change' | 'solution' | 'one-shot', change: Change): Promise<StepResult> {
    const ctx = await newRun(fx, { criteria: INSPECT_CRITERION, project: fakeProject({ protected: PROTECTED }) });
    ctx.task = await fx.tasks.update(ctx.task.id, { flow });
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, change);
    return gatesStep.run(ctx);
  }

  it('a projects/*.yml change passes `protected` in config-change and fails in the other flows', async () => {
    assert.deepEqual(await runIn('config-change', CONFIG), { kind: 'continue' });
    for (const flow of ['solution', 'one-shot'] as const) {
      const result = await runIn(flow, CONFIG);
      assert.equal(result.kind, 'rewind');
      assert.ok(result.kind === 'rewind' && result.findings.includes('projects/portal.yml'));
    }
  });

  it('factory.yml and nested project paths still fail in config-change, and the rewind goes to configure', async () => {
    for (const path of ['factory.yml', 'projects/sub/x.yml']) {
      const result = await runIn('config-change', { write: { [path]: 'x: 1\n' } });
      assert.equal(result.kind, 'rewind');
      assert.ok(result.kind === 'rewind' && result.to === 'configure' && result.findings.includes(path));
    }
  });

  it('other flows still rewind to implement', async () => {
    const result = await runIn('solution', { write: { 'factory.yml': 'x: 1\n' } });
    assert.ok(result.kind === 'rewind' && result.to === 'implement');
  });

  it('config-change needs no added test', async () => {
    const ctx = await newRun(fx, { criteria: TEST_CRITERION, project: fakeProject({ protected: PROTECTED }) });
    ctx.task = await fx.tasks.update(ctx.task.id, { flow: 'config-change' });
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, CONFIG);
    assert.deepEqual(await gatesStep.run(ctx), { kind: 'continue' });
  });
});
