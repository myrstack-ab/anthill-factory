import { basename, dirname, join } from 'node:path';
import { exec } from '../exec.js';
import { branchName, createWorktree, ensureClone, mergeBranch, worktreePath } from '../git/workspace.js';
import type { WorkspaceArtifact } from '../runs/diagnosis.js';
import { openRunDir } from '../runs/rundir.js';
import type { RunContext, RunEnding, Step, StepResult } from '../types.js';
import { readOrder, writeOrder } from '../work/order.js';
import { stepTimeoutMs, tailLines } from './gates.js';

export const BASELINE_COMMANDS = ['install', 'build', 'lint', 'test'] as const;
export type BaselineCommandName = (typeof BASELINE_COMMANDS)[number];

export interface BaselineCommandResult {
  name: BaselineCommandName;
  command: string;
  exitCode: number;
  timedOut: boolean;
  /** The last 60 lines of the command output. */
  tail: string;
  /** True when the command failed on its first attempt and passed when run once more. */
  flaky?: boolean;
}

/**
 * The `baseline` artifact: the configured commands that ran at the base commit, in order. Each
 * entry is the command's last attempt: a command that fails is run once more.
 */
export interface BaselineArtifact {
  passed: boolean;
  baseSha: string;
  commands: BaselineCommandResult[];
}

export interface PrepareOptions {
  /**
   * Clone source used when the factory has no clone of the project yet: any
   * URL or local path git can clone from. Default `git@github.com:<repo>.git`.
   */
  remote?: string;
}

/**
 * The `prepare` step: brings the project clone up to date, creates the run's
 * worktree and branch from `origin/<base>`, marks the task `in-progress` and
 * runs the baseline commands in the fresh worktree. A baseline command that
 * fails is run once more: a pass on the second attempt passes the baseline and
 * marks the command `flaky`; a second failure aborts the run (spec §7.2).
 * With `ctx.order.continueFrom` the earlier run's branch is merged in after the baseline, so the
 * diff from the base is that run's change; a conflict aborts the run.
 */
export function createPrepareStep(options: PrepareOptions = {}): Step {
  return {
    name: 'prepare',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('prepare: no task in the run context');
      const { id, title } = ctx.task;
      const timeoutMs = stepTimeoutMs(ctx);

      const cloneOptions = {
        home: ctx.factory.home,
        project: ctx.project.name,
        repo: ctx.project.repo,
        timeoutMs,
      };
      const repo = await ensureClone(options.remote === undefined ? cloneOptions : { ...cloneOptions, remote: options.remote });

      const runName = basename(ctx.run.path);
      const runNumber = /^\d+$/.test(runName) ? Number(runName) : 1;
      const workspace = await createWorktree({
        repo,
        path: worktreePath(ctx.factory.home, id, runName),
        branch: branchName(id, title, runNumber),
        base: ctx.project.base,
      });
      ctx.workspace = workspace;
      await ctx.run.write('workspace', { branch: workspace.branch, baseSha: workspace.baseSha } satisfies WorkspaceArtifact);
      ctx.task = await ctx.tasks.update(id, { status: 'in-progress' });

      const commands: BaselineCommandResult[] = [];
      for (const name of BASELINE_COMMANDS) {
        const command = ctx.project.commands[name];
        if (command === undefined) continue;
        let result = await exec(command, { cwd: workspace.path, timeoutMs });
        let flaky = false;
        if (result.exitCode !== 0) {
          result = await exec(command, { cwd: workspace.path, timeoutMs });
          flaky = result.exitCode === 0;
        }
        commands.push({
          name,
          command,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          tail: tailLines(result.output),
          ...(flaky ? { flaky: true } : {}),
        });
        if (result.exitCode !== 0) {
          const artifact: BaselineArtifact = { passed: false, baseSha: workspace.baseSha, commands };
          await ctx.run.write('baseline', artifact);
          const detail = `${name} exited ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}\n${tailLines(result.output)}`;
          return { kind: 'abort', reason: `baseline failed: ${command}`, detail: detail.trimEnd() };
        }
      }

      const artifact: BaselineArtifact = { passed: true, baseSha: workspace.baseSha, commands };
      await ctx.run.write('baseline', artifact);
      return ctx.order?.continueFrom === undefined ? { kind: 'continue' } : bringIn(ctx, workspace.path, ctx.order.continueFrom, timeoutMs);
    },
  };
}

/** Brings an earlier run's code into the fresh worktree and tells `implement` how that run ended. */
async function bringIn(ctx: RunContext, worktree: string, from: { run: number; branch: string }, timeoutMs: number): Promise<StepResult> {
  if (!(await mergeBranch(worktree, from.branch))) {
    return {
      kind: 'abort',
      reason: `the code of run ${from.run} conflicts with the current ${ctx.project.base}; resume with fresh code instead`,
      detail: `branch: ${from.branch}`,
    };
  }
  const install = ctx.project.commands.install;
  if (install !== undefined) {
    const result = await exec(install, { cwd: worktree, timeoutMs });
    if (result.exitCode !== 0) {
      return { kind: 'abort', reason: `install failed with the code of run ${from.run}: ${install}`, detail: tailLines(result.output) };
    }
  }
  const earlier = await openRunDir(join(dirname(ctx.run.path), String(from.run)));
  const ending = (await earlier.has('ending')) ? await earlier.read<RunEnding>('ending') : undefined;
  ctx.continued = {
    run: from.run,
    findings:
      ending === undefined
        ? { from: 'run', text: 'The factory stopped in the middle of the attempt; the change may be incomplete.' }
        : { from: ending.step, text: [ending.reason, ending.detail].filter((t) => t !== undefined).join('\n') },
  };
  // The code is on this run's branch now: a later run must not go back to the older one.
  if (ctx.work !== undefined) {
    const order = await readOrder(ctx.work);
    if (order !== undefined) {
      const { continueFrom: _done, ...rest } = order;
      await writeOrder(ctx.work, rest);
    }
  }
  return { kind: 'continue' };
}

/** `prepare` cloning from the project's GitHub repository. */
export const prepareStep: Step = createPrepareStep();
