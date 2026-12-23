import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ExecOptions, ExecResult } from '../exec.js';
import { execAsApp, openPullRequest } from '../git/github.js';
import type { OpenPullRequestOptions, OpenPullRequestResult } from '../git/github.js';
import { repoOwner } from '../git/github-app.js';
import { quoteArg } from '../git/workspace.js';
import type { ControllerSession } from '../steps/controller.js';
import type { RunContext, SdkTool } from '../types.js';

/** A session may push and open pull requests only from branches under this prefix (FAC-62). */
export const SESSION_BRANCH_PREFIX = 'session/';

export interface SessionGitHubDeps {
  /** Runs a git command with the App credentials. Default execAsApp. */
  run?: (command: string, options: ExecOptions, owner?: string) => Promise<ExecResult>;
  /** Default openPullRequest. */
  open?: (options: OpenPullRequestOptions) => Promise<OpenPullRequestResult>;
}

const BRANCH_SHAPE = /^session\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const GIT_TIMEOUT_MS = 120_000;

/** Why a branch may not be pushed or used as a PR head by a session, or undefined. Pure. */
export function deniedSessionBranch(branch: string, base: string): string | undefined {
  if (!branch.startsWith(SESSION_BRANCH_PREFIX)) return `only branches named ${SESSION_BRANCH_PREFIX}<name> can be used by a session`;
  if (!BRANCH_SHAPE.test(branch) || /\.\.|\/\/|@\{|:/.test(branch) || /[/.]$/.test(branch) || branch.endsWith('.lock')) {
    return `the branch name ${JSON.stringify(branch)} is not allowed`;
  }
  const lower = branch.toLowerCase();
  if (lower === base.toLowerCase() || lower === 'main' || lower === 'master') return 'a session cannot use the base branch';
  return undefined;
}

/** Why a push request is refused, or undefined. Pure. */
export function deniedSessionPush(input: { branch: string }, base: string): string | undefined {
  return deniedSessionBranch(input.branch, base);
}

/** Why a PR request is refused, or undefined. Pure. */
export function deniedSessionPullRequest(input: { head: string; title: string; body: string }, base: string): string | undefined {
  const head = deniedSessionBranch(input.head, base);
  if (head !== undefined) return head;
  if (input.title.trim() === '') return 'the title is empty';
  if (input.body.trim() === '') return 'the body is empty';
  return undefined;
}

/** `owner/name` of a GitHub remote URL (https or ssh form, optional .git), or undefined. */
function repoOfRemote(url: string): string | undefined {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m === null ? undefined : `${m[1]}/${m[2]}`;
}

const redact = (text: string): string =>
  text.replace(/gh[pousr]_[A-Za-z0-9]{10,}/g, '[redacted]').replace(/github_pat_[A-Za-z0-9_]{10,}/g, '[redacted]').slice(0, 2000);

const reply = (t: string, isError = false): { content: { type: 'text'; text: string }[]; isError?: true } =>
  ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true as const } : {}) });

/**
 * The session's `push_branch` and `open_pull_request` tools. They run in the harness with the GitHub App token,
 * which the agent never sees; there is no merge, base, draft or auto-merge input (FAC-62).
 */
export function createSessionGitHubTools(ctx: RunContext, session: ControllerSession, cwd: string | undefined, deps: SessionGitHubDeps = {}): SdkTool[] {
  const run = deps.run ?? execAsApp;
  const open = deps.open ?? openPullRequest;
  const { repo, base } = ctx.project;

  const push = tool(
    'push_branch',
    `Pushes the local branch session/<name> of the factory checkout to ${repo}. Only session/ branches; never the base branch, no force. Commit on that branch first.`,
    { branch: z.string().describe('The local branch, session/<name>.') },
    async ({ branch }) => {
      const denied = deniedSessionPush({ branch }, base);
      if (denied !== undefined) return reply(`refused: ${denied}`, true);
      if (cwd === undefined) return reply('refused: this session has no checkout', true);
      const opts = { cwd, timeoutMs: GIT_TIMEOUT_MS };
      const origin = await run('git remote get-url origin', opts);
      const found = origin.exitCode === 0 ? repoOfRemote(origin.output) : undefined;
      if (found === undefined || found.toLowerCase() !== repo.toLowerCase()) return reply(`refused: this checkout is not ${repo}`, true);
      const ref = quoteArg(`refs/heads/${branch}`);
      const exists = await run(`git rev-parse --verify --quiet ${ref}`, opts);
      if (exists.exitCode !== 0) return reply(`refused: there is no local branch ${branch}`, true);
      const result = await run(`git push ${quoteArg(`https://github.com/${repo}.git`)} ${ref}:${ref}`, opts, repoOwner(repo));
      if (result.exitCode !== 0) return reply(`push failed (exit ${result.exitCode}): ${redact(result.output)}`, true);
      session.updates.push(`branch ${branch}: pushed to ${repo}`);
      return reply(`pushed ${branch} to ${repo}\n${redact(result.output)}`);
    },
  ) as unknown as SdkTool;

  const pr = tool(
    'open_pull_request',
    `Opens a pull request in ${repo} against ${base} from a pushed session/<name> branch. It cannot merge or enable auto-merge; a person merges.`,
    {
      head: z.string().describe('The pushed branch, session/<name>.'),
      title: z.string().describe('The pull request title.'),
      body: z.string().describe('The pull request description (markdown).'),
    },
    async ({ head, title, body }) => {
      const denied = deniedSessionPullRequest({ head, title, body }, base);
      if (denied !== undefined) return reply(`refused: ${denied}`, true);
      const dir = await mkdtemp(join(tmpdir(), 'session-pr-'));
      try {
        const bodyFile = join(dir, 'body.md');
        await writeFile(bodyFile, body, 'utf8');
        const result = await open({ cwd: dir, repo, base, head, title: title.trim(), bodyFile });
        if (result.exitCode !== 0 || result.url === undefined) return reply(`opening the pull request failed (exit ${result.exitCode}): ${redact(result.output)}`, true);
        session.updates.push(`pull request ${result.url}: opened`);
        return reply(`opened ${result.url}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  ) as unknown as SdkTool;

  return [push, pr];
}
