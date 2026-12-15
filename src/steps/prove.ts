import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { exec } from '../exec.js';
import { changedFiles, createDetachedWorktree, removeWorktree, repoPath } from '../git/workspace.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { matchesAny, requireTaskAndWorkspace, stepTimeoutMs, tailLines } from './gates.js';

/** The `prove` artifact. */
export interface ProveArtifact {
  /** False when the proof did not run (no `test` criterion, or nothing to run). */
  ran: boolean;
  /** Exit code of the test command at the base commit with the change's test files; null when it did not run. */
  redExitCode: number | null;
  /** The last 60 lines of that command's output, or the reason the proof did not run. */
  tail: string;
}

export const PROVE_FINDINGS = 'the new tests pass without the change';

/** The second worktree of a run: the run's worktree path with `-prove` appended. */
export function proveWorktreePath(workspacePath: string): string {
  return `${workspacePath}-prove`;
}

/**
 * The `prove` step: runs the change's test files against the base commit and
 * expects the test command to fail there.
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

    if (!task.acceptance.some((criterion) => criterion.method === 'test')) {
      return skip('not required: no criterion has method test');
    }
    const command = ctx.project.commands.test;
    if (command === undefined) return skip('not run: the project has no test command');

    const testFiles = (await changedFiles(workspace.path, workspace.baseSha))
      .filter((file) => file.status !== 'deleted' && matchesAny(ctx.project.tests, file.path))
      .map((file) => file.path);

    const repo = repoPath(ctx.factory.home, ctx.project.name);
    const redPath = proveWorktreePath(workspace.path);
    let artifact: ProveArtifact;
    try {
      await createDetachedWorktree(repo, redPath, workspace.baseSha);
      for (const file of testFiles) {
        const target = join(redPath, file);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(workspace.path, file), target);
      }
      const result = await exec(command, { cwd: redPath, timeoutMs: stepTimeoutMs(ctx) });
      const tail = tailLines(result.output);
      artifact = {
        ran: true,
        redExitCode: result.exitCode,
        tail: result.timedOut ? `${tail}\n(timed out)`.trimStart() : tail,
      };
    } finally {
      await removeWorktree(repo, redPath);
    }

    await ctx.run.write('prove', artifact);
    if (artifact.redExitCode === 0) return { kind: 'rewind', to: 'implement', findings: PROVE_FINDINGS };
    return { kind: 'continue' };
  },
};
