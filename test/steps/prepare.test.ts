import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { branchName, repoPath, worktreePath } from '../../src/git/workspace.js';
import { runPipeline } from '../../src/pipeline/runner.js';
import { createPrepareStep } from '../../src/steps/prepare.js';
import type { BaselineArtifact } from '../../src/steps/prepare.js';
import type { RunContext } from '../../src/types.js';
import {
  COMMANDS,
  commitToOrigin,
  countingCommand,
  executions,
  fakeProject,
  gitOut,
  GREET_SOURCE,
  makeFixture,
  newRun,
  noisyCommand,
  originHead,
  SLEEP_COMMAND,
} from '../fixture.js';
import type { Fixture } from '../fixture.js';

let fx: Fixture;

before(async () => {
  fx = await makeFixture('prepare');
});

after(async () => {
  await fx.cleanup();
});

describe('prepare — workspace (spec §4.2, §6)', () => {
  it('clones the project, creates the run worktree and branch from the base, and sets ctx.workspace', async () => {
    const ctx = await newRun(fx, { title: 'Greet the whole world' });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);

    assert.deepEqual(result, { kind: 'continue' });
    assert.ok(existsSync(join(repoPath(fx.home, 'fake'), '.git')), 'the clone is <home>/repos/<project>');
    assert.deepEqual(ctx.workspace, {
      path: worktreePath(fx.home, ctx.task.id, 1),
      branch: `factory/${ctx.task.id}-greet-the-whole-world`,
      baseSha: originHead(fx),
    });
    const workspace = ctx.workspace!;
    assert.equal(await readFile(join(workspace.path, 'src', 'greet.js'), 'utf8'), GREET_SOURCE);
    assert.equal(gitOut(workspace.path, ['rev-parse', 'HEAD']), originHead(fx));
    assert.equal(gitOut(workspace.path, ['rev-parse', '--abbrev-ref', 'HEAD']), workspace.branch);
  });

  it('a second run of the task gets worktree <ID>-2 and branch factory/<ID>-<slug>-2; the run 1 branch is kept', async () => {
    const step = createPrepareStep({ remote: fx.origin });
    const first = await newRun(fx, { title: 'Run twice' });
    assert.deepEqual(await step.run(first), { kind: 'continue' });
    const second = await newRun(fx, { taskId: first.task.id });
    assert.deepEqual(await step.run(second), { kind: 'continue' });

    const id = first.task.id;
    assert.equal(first.workspace?.branch, `factory/${id}-run-twice`);
    assert.equal(second.workspace?.branch, `factory/${id}-run-twice-2`);
    assert.equal(second.workspace?.branch, branchName(id, 'Run twice', 2));
    assert.equal(second.workspace?.path, worktreePath(fx.home, id, 2));
    assert.notEqual(second.workspace?.path, first.workspace?.path);
    const repo = repoPath(fx.home, 'fake');
    assert.equal(gitOut(repo, ['rev-parse', `factory/${id}-run-twice`]), originHead(fx));
    assert.equal(gitOut(repo, ['rev-parse', `factory/${id}-run-twice-2`]), originHead(fx));
  });

  it('fetches an existing clone: the worktree starts at the newest commit of the base branch', async () => {
    const own = await makeFixture('prepare-fetch');
    try {
      const step = createPrepareStep({ remote: own.origin });
      const first = await newRun(own);
      await step.run(first);
      const sha = await commitToOrigin(own, { write: { 'NEWS.md': 'news\n' } }, 'Add news');
      assert.notEqual(first.workspace?.baseSha, sha);

      const second = await newRun(own);
      assert.deepEqual(await step.run(second), { kind: 'continue' });
      assert.equal(second.workspace?.baseSha, sha);
      assert.ok(existsSync(join(second.workspace!.path, 'NEWS.md')));
    } finally {
      await own.cleanup();
    }
  });

  it('uses the configured base branch', async () => {
    const own = await makeFixture('prepare-base');
    try {
      gitOut(own.origin, ['checkout', '-b', 'release']);
      const releaseSha = await commitToOrigin(own, { write: { 'RELEASE.md': 'r\n' } }, 'Release note');
      gitOut(own.origin, ['checkout', 'main']);
      const ctx = await newRun(own, { project: fakeProject({ base: 'release' }) });
      assert.deepEqual(await createPrepareStep({ remote: own.origin }).run(ctx), { kind: 'continue' });
      assert.equal(ctx.workspace?.baseSha, releaseSha);
      assert.notEqual(releaseSha, gitOut(own.origin, ['rev-parse', 'main']));
    } finally {
      await own.cleanup();
    }
  });
});

describe('prepare — task status (spec §4.2, §5)', () => {
  it('marks the task in-progress in the store and in the context', async () => {
    const ctx = await newRun(fx);
    assert.equal(ctx.task.status, 'triaged');
    await createPrepareStep({ remote: fx.origin }).run(ctx);
    assert.equal((await fx.tasks.read(ctx.task.id)).status, 'in-progress');
    assert.equal(ctx.task.status, 'in-progress');
  });

  it('leaves the acceptance criteria and the title of the task untouched', async () => {
    const ctx = await newRun(fx, { title: 'Keep my fields' });
    const prior = await fx.tasks.read(ctx.task.id);
    await createPrepareStep({ remote: fx.origin }).run(ctx);
    const later = await fx.tasks.read(ctx.task.id);
    assert.equal(later.title, prior.title);
    assert.deepEqual(later.acceptance, prior.acceptance);
  });

  it('throws without a task in the context', async () => {
    const ctx: RunContext = await newRun(fx);
    delete ctx.task;
    await assert.rejects(createPrepareStep({ remote: fx.origin }).run(ctx));
  });
});

describe('prepare — baseline (spec §7.2)', () => {
  it('a passing baseline continues and records the configured commands in the order install, build, lint, test', async () => {
    const project = fakeProject({ commands: { test: COMMANDS.test, lint: COMMANDS.lint, build: COMMANDS.build, install: noisyCommand(1, 0) } });
    const ctx = await newRun(fx, { project });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);

    assert.deepEqual(result, { kind: 'continue' });
    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, true);
    assert.equal(baseline.baseSha, originHead(fx));
    assert.deepEqual(baseline.commands.map((command) => command.name), ['install', 'build', 'lint', 'test']);
    assert.deepEqual(baseline.commands.map((command) => command.command), [noisyCommand(1, 0), COMMANDS.build, COMMANDS.lint, COMMANDS.test]);
    assert.ok(baseline.commands.every((command) => command.exitCode === 0));
  });

  it('runs the commands in the fresh worktree at the base commit', async () => {
    // `node run-tests.js` only finds the project's files when its working directory is the worktree.
    const ctx = await newRun(fx, { project: fakeProject({ commands: { test: COMMANDS.test } }) });
    assert.deepEqual(await createPrepareStep({ remote: fx.origin }).run(ctx), { kind: 'continue' });
    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.match(baseline.commands[0]?.tail ?? '', /ok greet\.test\.js/);
    assert.equal(gitOut(ctx.workspace!.path, ['rev-parse', 'HEAD']), ctx.workspace!.baseSha);
  });

  it('a project with no commands has a passing baseline', async () => {
    const ctx = await newRun(fx, { project: fakeProject({ commands: {} }) });
    assert.deepEqual(await createPrepareStep({ remote: fx.origin }).run(ctx), { kind: 'continue' });
    assert.ok(ctx.workspace);
  });

  it('a failing command aborts with reason `baseline failed: <command>`', async () => {
    const failing = noisyCommand(3, 1);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: COMMANDS.build, lint: failing, test: COMMANDS.test } }) });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);

    assert.equal(result.kind, 'abort');
    assert.ok(result.kind === 'abort');
    assert.equal(result.reason, `baseline failed: ${failing}`);
    assert.match(result.detail ?? '', /out-3/, 'the detail carries the command output');
  });

  it('a failing baseline stops at the failing command: later commands do not run', async () => {
    const failing = noisyCommand(1, 2);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: failing, lint: COMMANDS.lint, test: COMMANDS.test } }) });
    await createPrepareStep({ remote: fx.origin }).run(ctx);
    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, false);
    assert.deepEqual(baseline.commands.map((command) => command.name), ['build']);
    assert.equal(baseline.commands[0]?.exitCode, 2);
    assert.equal(baseline.commands[0]?.flaky, undefined, 'a command that is red twice is not flaky');
  });

  it('each of install, build, lint and test failing aborts with that command', async () => {
    for (const name of ['install', 'build', 'lint', 'test'] as const) {
      const failing = noisyCommand(1, 1);
      const ctx = await newRun(fx, { project: fakeProject({ commands: { [name]: failing } }) });
      const result = await createPrepareStep({ remote: fx.origin }).run(ctx);
      assert.deepEqual(
        { kind: result.kind, reason: result.kind === 'abort' ? result.reason : undefined },
        { kind: 'abort', reason: `baseline failed: ${failing}` },
        `baseline command ${name}`,
      );
    }
  });

  it('a baseline command that times out aborts with `baseline failed: <command>`', async () => {
    const project = fakeProject({
      commands: { test: SLEEP_COMMAND },
      limits: { files: 5, lines: 50, rewinds: 2, stepTimeoutMinutes: 0.1 },
    });
    const ctx = await newRun(fx, { project });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);
    assert.equal(result.kind, 'abort');
    assert.ok(result.kind === 'abort');
    assert.equal(result.reason, `baseline failed: ${SLEEP_COMMAND}`);
  });

  it('a red baseline is an abort, never a rewind, and ends the pipeline at prepare', async () => {
    const failing = noisyCommand(1, 1);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { test: failing } }) });
    let implementRan = false;
    const ending = await runPipeline(
      [
        createPrepareStep({ remote: fx.origin }),
        {
          name: 'implement',
          async run() {
            implementRan = true;
            return { kind: 'continue' };
          },
        },
      ],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'prepare');
    assert.equal(ending.reason, `baseline failed: ${failing}`);
    assert.equal(implementRan, false);
    assert.equal(ctx.rewinds, 0);
  });
});

describe('prepare — a failing baseline command is run once more (spec §7.2)', () => {
  let counters = 0;

  /** A counter file in the fixture root: the parent of the temp repo, outside every worktree. */
  function counterFile(): string {
    counters += 1;
    return join(fx.root, `baseline-count-${counters}`);
  }

  it('a command that fails once and then passes: the baseline passes and the step continues', async () => {
    const counter = counterFile();
    const flaky = countingCommand(counter, 1);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: flaky } }) });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);

    assert.deepEqual(result, { kind: 'continue' });
    assert.equal(executions(counter), 2, 'the command ran twice: the failure and one more attempt');
    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, true);
    assert.ok(ctx.workspace, 'the run keeps its workspace');
  });

  it('the baseline artifact records flaky: true for that command, with the passing second attempt', async () => {
    const counter = counterFile();
    const flaky = countingCommand(counter, 1);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: flaky } }) });
    await createPrepareStep({ remote: fx.origin }).run(ctx);

    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.commands.length, 1, 'one entry per command, not per attempt');
    const entry = baseline.commands[0];
    assert.ok(entry);
    assert.equal(entry.name, 'build');
    assert.equal(entry.command, flaky);
    assert.equal(entry.flaky, true);
    assert.equal(entry.exitCode, 0);
    assert.match(entry.tail, /attempt 2/);
  });

  it('only the command that failed once is flagged; the commands after it still run', async () => {
    const counter = counterFile();
    const flaky = countingCommand(counter, 1);
    const project = fakeProject({ commands: { install: noisyCommand(1, 0), build: flaky, lint: COMMANDS.lint, test: COMMANDS.test } });
    const ctx = await newRun(fx, { project });
    assert.deepEqual(await createPrepareStep({ remote: fx.origin }).run(ctx), { kind: 'continue' });

    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, true);
    assert.deepEqual(
      baseline.commands.map((command) => ({ name: command.name, flaky: command.flaky === true, exitCode: command.exitCode })),
      [
        { name: 'install', flaky: false, exitCode: 0 },
        { name: 'build', flaky: true, exitCode: 0 },
        { name: 'lint', flaky: false, exitCode: 0 },
        { name: 'test', flaky: false, exitCode: 0 },
      ],
    );
    for (const command of baseline.commands.filter((entry) => entry.name !== 'build')) {
      assert.equal('flaky' in command, false, `${command.name} has no flaky field`);
    }
  });

  it('a command that passes first time runs once and has no flaky flag', async () => {
    const counter = counterFile();
    const passing = countingCommand(counter, 0);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: passing } }) });
    assert.deepEqual(await createPrepareStep({ remote: fx.origin }).run(ctx), { kind: 'continue' });

    assert.equal(executions(counter), 1, 'a passing command is not run again');
    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, true);
    const entry = baseline.commands[0];
    assert.ok(entry);
    assert.equal(entry.exitCode, 0);
    assert.equal('flaky' in entry, false, JSON.stringify(entry));
  });

  it('a command that fails twice aborts with `baseline failed: <command>` after exactly two attempts', async () => {
    const counter = counterFile();
    const red = countingCommand(counter, 2);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { build: red, test: COMMANDS.test } }) });
    const result = await createPrepareStep({ remote: fx.origin }).run(ctx);

    assert.equal(result.kind, 'abort');
    assert.ok(result.kind === 'abort');
    assert.equal(result.reason, `baseline failed: ${red}`);
    assert.match(result.detail ?? '', /attempt 2/, 'the detail carries the output of the last attempt');
    assert.equal(executions(counter), 2, 'no third attempt');

    const baseline = await ctx.run.read<BaselineArtifact>('baseline');
    assert.equal(baseline.passed, false);
    assert.deepEqual(baseline.commands.map((command) => command.name), ['build'], 'the commands after it do not run');
    const entry = baseline.commands[0];
    assert.ok(entry);
    assert.notEqual(entry.exitCode, 0);
    assert.equal('flaky' in entry, false, JSON.stringify(entry));
  });

  it('a command that would pass on a third attempt still aborts: one retry only', async () => {
    const counter = counterFile();
    const red = countingCommand(counter, 2);
    const ctx = await newRun(fx, { project: fakeProject({ commands: { lint: red } }) });
    const ending = await runPipeline([createPrepareStep({ remote: fx.origin })], ctx);
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'prepare');
    assert.equal(ending.reason, `baseline failed: ${red}`);
    assert.equal(ctx.rewinds, 0, 'a red baseline is never a rewind');
    assert.equal(executions(counter), 2);
  });
});
