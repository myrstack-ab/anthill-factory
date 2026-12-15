import { basename } from 'node:path';
import { exec } from '../exec.js';
import { branchName, createWorktree, ensureClone, worktreePath } from '../git/workspace.js';
import type { RunContext, Step, StepResult } from '../types.js';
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
}

/** The `baseline` artifact: the configured commands that ran at the base commit, in order. */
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
 * runs the baseline commands in the fresh worktree.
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
      ctx.task = await ctx.tasks.update(id, { status: 'in-progress' });

      const commands: BaselineCommandResult[] = [];
      for (const name of BASELINE_COMMANDS) {
        const command = ctx.project.commands[name];
        if (command === undefined) continue;
        const result = await exec(command, { cwd: workspace.path, timeoutMs });
        commands.push({
          name,
          command,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          tail: tailLines(result.output),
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
      return { kind: 'continue' };
    },
  };
}

/** `prepare` cloning from the project's GitHub repository. */
export const prepareStep: Step = createPrepareStep();
