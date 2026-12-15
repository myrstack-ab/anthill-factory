import { exec } from '../exec.js';
import type { ExecResult } from '../exec.js';
import { DEFAULT_GIT_TIMEOUT_MS, quoteArg } from './workspace.js';

/** Pushes the branch to `origin` and sets its upstream: `git push -u origin <branch>`, run in the worktree. */
export function pushBranch(
  worktree: string,
  branch: string,
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  return exec(`git push -u origin ${quoteArg(branch)}`, { cwd: worktree, timeoutMs });
}

export interface OpenPullRequestOptions {
  /** Directory `gh` runs in (the worktree). */
  cwd: string;
  /** GitHub `owner/name`. */
  repo: string;
  base: string;
  /** The pushed branch. */
  head: string;
  title: string;
  /** Path of the markdown file used as the pull request body. */
  bodyFile: string;
  timeoutMs?: number;
}

export interface OpenPullRequestResult {
  exitCode: number;
  output: string;
  /** The pull request URL printed by `gh`; undefined when the command failed or printed none. */
  url?: string;
}

/** The exact `gh pr create` command line for a pull request. */
export function pullRequestCommand(options: OpenPullRequestOptions): string {
  return [
    'gh pr create',
    `--repo ${quoteArg(options.repo)}`,
    `--base ${quoteArg(options.base)}`,
    `--head ${quoteArg(options.head)}`,
    `--title ${quoteArg(options.title)}`,
    `--body-file ${quoteArg(options.bodyFile)}`,
  ].join(' ');
}

/** The last pull request URL in `gh` output. */
export function parsePullRequestUrl(output: string): string | undefined {
  const matches = output.match(/https?:\/\/\S+\/pull\/\d+/g);
  return matches?.[matches.length - 1];
}

/** Opens a pull request with `gh pr create`. Never throws on a non-zero exit. */
export async function openPullRequest(options: OpenPullRequestOptions): Promise<OpenPullRequestResult> {
  const result = await exec(pullRequestCommand(options), {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
  });
  const url = result.exitCode === 0 ? parsePullRequestUrl(result.output) : undefined;
  return url === undefined
    ? { exitCode: result.exitCode, output: result.output }
    : { exitCode: result.exitCode, output: result.output, url };
}
