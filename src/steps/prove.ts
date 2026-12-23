import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { exec } from '../exec.js';
import { changedFiles, createDetachedWorktree, removeWorktree, repoPath } from '../git/workspace.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { matchesAny, requireTaskAndWorkspace, stepTimeoutMs, tailLines } from './gates.js';

/** The `prove` artifact. */
export interface ProveArtifact {
  /** False when the proof gave no result: no `test` criterion, a test-only change, no test command, failed setup, or a timed-out test command. */
  ran: boolean;
  /** Exit code of the test command at the base commit with the change's test files; null when it did not run. */
  redExitCode: number | null;
  /** The last 60 lines of that command's output, or the reason the proof did not run. */
  tail: string;
  /** `PROVE_TEST_ONLY` when the proof does not apply because the change is made only of test files; absent otherwise. */
  reason?: string;
}

/** The `reason` of a proof that does not apply: every changed file is a test file. */
export const PROVE_TEST_ONLY = 'test-only change';

/** The flows that skip prove: tweak-only flows expect no new failing test. Decided by the flow alone, never by the judge or a criterion. */
export const PROVE_SKIPPING_FLOWS: readonly string[] = ['revision'];
/** The `reason` of a proof skipped because its flow skips it. */
export const PROVE_FLOW_SKIPPED = 'the flow skips prove';

export const PROVE_FINDINGS = 'the new tests pass without the change';
/** Abort reason prefix when the install command fails in the proof worktree; followed by `: <command>`. */
export const PROOF_SETUP_FAILED = 'proof setup failed';
/** Abort reason when the test command times out in the proof worktree. */
export const PROOF_TIMED_OUT = 'proof inconclusive: test command timed out';

/** The second worktree of a run: the run's worktree path with `-prove` appended. */
export function proveWorktreePath(workspacePath: string): string {
  return `${workspacePath}-prove`;
}

/**
 * The `prove` step: copies the change's test files onto the base commit in a
 * second worktree, runs the install command there when configured, then the
 * test command, and expects the test command to fail. A change made only of
 * test files has no production change whose absence could turn its tests red:
 * the proof does not apply and the step continues at once (spec §7.3).
 */
export const proveStep: Step = {
  name: 'prove',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'prove');

    const skip = async (reason: string): Promise<StepResult> => {
      const artifact: ProveArtifact = { ran: false, redExitCode: null, tail: reason };
      await ctx.run.write('prove', artifact);
      return { kind: 'continue' };
    };

    if (task.flow !== undefined && PROVE_SKIPPING_FLOWS.includes(task.flow)) {
      const artifact: ProveArtifact = { ran: false, redExitCode: null, tail: `not applicable: ${PROVE_FLOW_SKIPPED} (${task.flow})`, reason: PROVE_FLOW_SKIPPED };
      await ctx.run.write('prove', artifact);
      return { kind: 'continue' };
    }
    if (!task.acceptance.some((criterion) => criterion.method === 'test')) {
      return skip('not required: no criterion has method test');
    }
    const changed = await changedFiles(workspace.path, workspace.baseSha);
    if (changed.length > 0 && changed.every((file) => matchesAny(ctx.project.tests, file.path))) {
      const artifact: ProveArtifact = {
        ran: false,
        redExitCode: null,
        tail: 'not applicable: the change is made only of test files',
        reason: PROVE_TEST_ONLY,
      };
      await ctx.run.write('prove', artifact);
      return { kind: 'continue' };
    }

    const command = ctx.project.commands.test;
    if (command === undefined) return skip('not run: the project has no test command');

    const testFiles = changed
      .filter((file) => file.status !== 'deleted' && matchesAny(ctx.project.tests, file.path))
      .map((file) => file.path);

    const repo = repoPath(ctx.factory.home, ctx.project.name);
    const redPath = proveWorktreePath(workspace.path);
    const timeoutMs = stepTimeoutMs(ctx);
    const inconclusive = async (reason: string, tail: string): Promise<StepResult> => {
      const artifact: ProveArtifact = { ran: false, redExitCode: null, tail };
      await ctx.run.write('prove', artifact);
      return { kind: 'abort', reason, detail: tail };
    };

    let artifact: ProveArtifact;
    try {
      await createDetachedWorktree(repo, redPath, workspace.baseSha);
      for (const file of testFiles) {
        const target = join(redPath, file);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(workspace.path, file), target);
      }

      const install = ctx.project.commands.install;
      if (install !== undefined) {
        const setup = await exec(install, { cwd: redPath, timeoutMs });
        if (setup.exitCode !== 0 || setup.timedOut) {
          const why = setup.timedOut ? 'install timed out' : `install exited ${setup.exitCode}`;
          return await inconclusive(`${PROOF_SETUP_FAILED}: ${install}`, `${why}\n${tailLines(setup.output)}`.trimEnd());
        }
      }

      const result = await exec(command, { cwd: redPath, timeoutMs });
      const tail = tailLines(result.output);
      if (result.timedOut) return await inconclusive(PROOF_TIMED_OUT, `${tail}\n(timed out)`.trimStart());
      artifact = { ran: true, redExitCode: result.exitCode, tail };
    } finally {
      await removeWorktree(repo, redPath);
    }

    await ctx.run.write('prove', artifact);
    if (artifact.redExitCode === 0) return { kind: 'rewind', to: 'implement', findings: PROVE_FINDINGS };
    return { kind: 'continue' };
  },
};
