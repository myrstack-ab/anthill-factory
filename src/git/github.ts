import { z } from 'zod';
import { exec } from '../exec.js';
import type { PrReviewGitHub } from '../pr-review/gate.js';
import type { ChangedFile } from '../pr-review/rules.js';
import type { ExecOptions, ExecResult } from '../exec.js';
import { githubEnv, repoOwner } from './github-app.js';
import { DEFAULT_GIT_TIMEOUT_MS, quoteArg } from './workspace.js';

/**
 * Runs a command that talks to GitHub with the registered GitHub App's credentials (docs/specs/github-app.md),
 * `GH_TOKEN` for `owner` included. Never throws: a failure to get the credentials is exit code -1.
 */
export async function execAsApp(command: string, options: ExecOptions, owner?: string): Promise<ExecResult> {
  let env: Record<string, string>;
  try {
    env = await githubEnv(owner);
  } catch (err) {
    return { exitCode: -1, output: `${err instanceof Error ? err.message : String(err)}\n`, timedOut: false };
  }
  return exec(command, { ...options, env: { ...options.env, ...env } });
}

/** Pushes the branch to `origin` and sets its upstream: `git push -u origin <branch>`, run in the worktree. */
export function pushBranch(
  worktree: string,
  branch: string,
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  return execAsApp(`git push -u origin ${quoteArg(branch)}`, { cwd: worktree, timeoutMs });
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
  const result = await execAsApp(
    pullRequestCommand(options),
    { cwd: options.cwd, timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS },
    repoOwner(options.repo),
  );
  const url = result.exitCode === 0 ? parsePullRequestUrl(result.output) : undefined;
  return url === undefined
    ? { exitCode: result.exitCode, output: result.output }
    : { exitCode: result.exitCode, output: result.output, url };
}

// ---- Reading a pull request (FAC-24) ----

const author = z.object({ login: z.string().optional() }).nullish();

const prViewSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  state: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  isCrossRepository: z.boolean(),
  comments: z.array(z.object({ author, body: z.string().nullish(), createdAt: z.string().nullish() })).default([]),
  reviews: z.array(z.object({ author, body: z.string().nullish(), state: z.string().nullish(), submittedAt: z.string().nullish() })).default([]),
});

const inlineCommentsSchema = z.array(
  z.object({
    user: author,
    body: z.string().nullish(),
    path: z.string().nullish(),
    line: z.number().nullish(),
    original_line: z.number().nullish(),
    created_at: z.string().nullish(),
  }),
);

/** One comment of a pull request: a conversation comment, a review body or an inline review comment. */
export interface PullRequestComment {
  kind: 'comment' | 'review' | 'inline';
  author: string;
  date: string;
  body: string;
  /** Inline comments: `path:line`. */
  location?: string;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  isCrossRepository: boolean;
  comments: PullRequestComment[];
}

/** Reads a pull request by URL: its fields, and every comment. Tests replace it with a fake. */
export type PullRequestReader = (url: string, cwd: string, timeoutMs: number) => Promise<PullRequestInfo>;

/** Reads a pull request with two GitHub CLI calls (`pr view`, and `api` for the inline review comments). Throws on failure. */
export function createPullRequestReader(repo: string): PullRequestReader {
  return async (url, cwd, timeoutMs) => {
    const fields = 'number,url,state,title,body,headRefName,headRefOid,baseRefName,isCrossRepository,comments,reviews';
    const view = await execAsApp(`gh pr view ${quoteArg(url)} --repo ${quoteArg(repo)} --json ${fields}`, { cwd, timeoutMs }, repoOwner(repo));
    if (view.exitCode !== 0) throw new Error(`gh pr view failed (exit ${view.exitCode}): ${view.output.trim().slice(-500)}`);
    const pr = prViewSchema.parse(JSON.parse(view.output));
    const api = await execAsApp(`gh api ${quoteArg(`repos/${repo}/pulls/${pr.number}/comments`)} --paginate`, { cwd, timeoutMs }, repoOwner(repo));
    if (api.exitCode !== 0) throw new Error(`gh api failed (exit ${api.exitCode}): ${api.output.trim().slice(-500)}`);
    // `--paginate` prints one JSON array per page, back to back.
    const text = api.output.trim().replace(/\]\s*\[/g, ',');
    const inline = inlineCommentsSchema.parse(text === '' ? [] : JSON.parse(text));
    const name = (a: { login?: string | undefined } | null | undefined): string => a?.login ?? 'unknown';
    const comments: PullRequestComment[] = [
      ...pr.comments.map((c): PullRequestComment => ({ kind: 'comment', author: name(c.author), date: c.createdAt ?? '', body: c.body ?? '' })),
      ...pr.reviews
        .filter((r) => (r.body ?? '').trim() !== '')
        .map((r): PullRequestComment => ({ kind: 'review', author: name(r.author), date: r.submittedAt ?? '', body: `[${r.state ?? 'REVIEW'}] ${r.body ?? ''}` })),
      ...inline.map(
        (c): PullRequestComment => ({
          kind: 'inline',
          author: name(c.user),
          date: c.created_at ?? '',
          body: c.body ?? '',
          location: `${c.path ?? '(unknown file)'}:${c.line ?? c.original_line ?? '?'}`,
        }),
      ),
    ];
    return {
      number: pr.number,
      url: pr.url,
      state: pr.state,
      title: pr.title,
      body: pr.body ?? '',
      headRefName: pr.headRefName,
      headSha: pr.headRefOid,
      baseRefName: pr.baseRefName,
      isCrossRepository: pr.isCrossRepository,
      comments,
    };
  };
}

/** A pull request's state for a status report: checks and mergeability, read-only. */
export interface PullRequestStatus {
  url: string;
  number: number;
  state: string;
  draft: boolean;
  /** `CONFLICTING` is true, `MERGEABLE` is false, anything else (often `UNKNOWN` right after a push) is `unknown`. */
  conflicts: boolean | 'unknown';
  mergeState: string;
  reviewDecision: string | null;
  /** Check names. */
  checks: { failing: string[]; pending: string[]; passed: number };
}

/** Reads a pull request's checks and mergeability. Tests replace it with a fake. */
export type PullRequestStatusReader = (url: string, cwd: string, timeoutMs: number) => Promise<PullRequestStatus>;

export const PULL_REQUEST_STATUS_FIELDS = 'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup';

const statusViewSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean().nullish(),
  mergeable: z.string().nullish(),
  mergeStateStatus: z.string().nullish(),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z
    .array(
      z.object({
        name: z.string().nullish(),
        context: z.string().nullish(),
        status: z.string().nullish(),
        conclusion: z.string().nullish(),
        state: z.string().nullish(),
      }),
    )
    .nullish(),
});

const FAILING_CONCLUSIONS = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];

/** Classifies the JSON of a `pr view --json PULL_REQUEST_STATUS_FIELDS` read. Pure. */
export function summarizePullRequestStatus(raw: unknown): PullRequestStatus {
  const pr = statusViewSchema.parse(raw);
  const checks = { failing: [] as string[], pending: [] as string[], passed: 0 };
  for (const check of pr.statusCheckRollup ?? []) {
    const name = check.name ?? check.context ?? 'unnamed check';
    const conclusion = (check.conclusion ?? '').toUpperCase();
    const state = (check.state ?? '').toUpperCase();
    const status = (check.status ?? '').toUpperCase();
    if (FAILING_CONCLUSIONS.includes(conclusion) || state === 'FAILURE' || state === 'ERROR') checks.failing.push(name);
    else if ((status !== '' && status !== 'COMPLETED') || state === 'PENDING' || state === 'EXPECTED') checks.pending.push(name);
    else checks.passed += 1;
  }
  const mergeable = (pr.mergeable ?? '').toUpperCase();
  return {
    url: pr.url,
    number: pr.number,
    state: pr.state,
    draft: pr.isDraft ?? false,
    conflicts: mergeable === 'CONFLICTING' ? true : mergeable === 'MERGEABLE' ? false : 'unknown',
    mergeState: pr.mergeStateStatus ?? 'UNKNOWN',
    reviewDecision: pr.reviewDecision === undefined || pr.reviewDecision === null || pr.reviewDecision === '' ? null : pr.reviewDecision,
    checks,
  };
}

/** Reads a pull request's status with one read-only call of the GitHub CLI. Throws on failure. */
export function createPullRequestStatusReader(
  repo: string,
  run: (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ExecResult> = exec,
): PullRequestStatusReader {
  return async (url, cwd, timeoutMs) => {
    const view = await run(`gh pr view ${quoteArg(url)} --repo ${quoteArg(repo)} --json ${PULL_REQUEST_STATUS_FIELDS}`, { cwd, timeoutMs });
    if (view.exitCode !== 0) throw new Error(`gh pr view failed (exit ${view.exitCode}): ${view.output.trim().slice(-500)}`);
    return summarizePullRequestStatus(JSON.parse(view.output));
  };
}

export const PULL_REQUEST_WATCH_FIELDS = `${PULL_REQUEST_STATUS_FIELDS},isCrossRepository,headRefName,headRefOid`;

/** An open pull request as the PR watcher sees it (FAC-8). */
export interface WatchedPullRequest extends PullRequestStatus {
  branch: string;
  headSha: string;
  crossRepository: boolean;
}

const watchItemSchema = z.object({
  headRefName: z.string(),
  headRefOid: z.string(),
  isCrossRepository: z.boolean().nullish(),
});

function parseWatchList(output: string): WatchedPullRequest[] {
  const items = JSON.parse(output) as unknown[];
  return items.map((raw) => {
    const extra = watchItemSchema.parse(raw);
    return { ...summarizePullRequestStatus(raw), branch: extra.headRefName, headSha: extra.headRefOid, crossRepository: extra.isCrossRepository ?? false };
  });
}

type WatchListRun = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

async function listPullRequestsByState(repo: string, state: 'open' | 'merged', run: WatchListRun): Promise<WatchedPullRequest[]> {
  const list = await run(`gh pr list --repo ${quoteArg(repo)} --state ${state} --limit 100 --json ${PULL_REQUEST_WATCH_FIELDS}`, {
    cwd: process.cwd(),
    timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
  });
  if (list.exitCode !== 0) throw new Error(`gh pr list failed (exit ${list.exitCode}): ${list.output.trim().slice(-500)}`);
  return parseWatchList(list.output);
}

/** Lists the open pull requests of `repo` with one read-only call of the GitHub CLI. Throws on failure. */
export async function listOpenPullRequests(
  repo: string,
  run: WatchListRun = (c, o) => execAsApp(c, o, repoOwner(repo)),
): Promise<WatchedPullRequest[]> {
  return listPullRequestsByState(repo, 'open', run);
}

/** Lists the 100 most recently merged pull requests of `repo` (FAC-50). Throws on failure. */
export async function listMergedPullRequests(
  repo: string,
  run: WatchListRun = (c, o) => execAsApp(c, o, repoOwner(repo)),
): Promise<WatchedPullRequest[]> {
  return listPullRequestsByState(repo, 'merged', run);
}

// ---- PR review gate (FAC-32) ----

type GhRun = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;
const appRun =
  (repo: string): GhRun =>
  (c, o) =>
    execAsApp(c, o, repoOwner(repo));

/** A pull request with its changelist, as the PR review gate reads it. */
export interface PullRequestChanges {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  headSha: string;
  changedFiles: number;
  /** The pull request body (the factory's report); empty when it has none. */
  body: string;
  files: ChangedFile[];
}

const changesViewSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean().nullish(),
  headRefOid: z.string(),
  changedFiles: z.number(),
  body: z.string().nullish(),
});
const changedFileSchema = z.object({ filename: z.string(), previous_filename: z.string().nullish() });

/** Reads a pull request (number, `#n` or URL) and its changed files. Throws on failure. */
export async function readPullRequestChanges(repo: string, pr: string, run: GhRun = appRun(repo)): Promise<PullRequestChanges> {
  const options = { cwd: process.cwd(), timeoutMs: DEFAULT_GIT_TIMEOUT_MS };
  const view = await run(
    `gh pr view ${quoteArg(pr.replace(/^#/, ''))} --repo ${quoteArg(repo)} --json number,url,state,isDraft,headRefOid,changedFiles,body`,
    options,
  );
  if (view.exitCode !== 0) throw new Error(`gh pr view failed (exit ${view.exitCode}): ${view.output.trim().slice(-500)}`);
  const v = changesViewSchema.parse(JSON.parse(view.output));
  const list = await run(
    `gh api --paginate ${quoteArg(`repos/${repo}/pulls/${v.number}/files`)} --jq '.[] | {filename, previous_filename}'`,
    options,
  );
  if (list.exitCode !== 0) throw new Error(`gh api files failed (exit ${list.exitCode}): ${list.output.trim().slice(-500)}`);
  const files: ChangedFile[] = list.output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const f = changedFileSchema.parse(JSON.parse(line));
      return { path: f.filename, ...(f.previous_filename ? { previousPath: f.previous_filename } : {}) };
    });
  return { number: v.number, url: v.url, state: v.state, draft: v.isDraft ?? false, headSha: v.headRefOid, changedFiles: v.changedFiles, body: v.body ?? '', files };
}

export function approvePullRequest(repo: string, number: number, body: string, run: GhRun = appRun(repo)): Promise<ExecResult> {
  return run(`gh pr review ${number} --repo ${quoteArg(repo)} --approve --body ${quoteArg(body)}`, {
    cwd: process.cwd(),
    timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
  });
}

export function mergePullRequest(repo: string, number: number, headSha: string, run: GhRun = appRun(repo)): Promise<ExecResult> {
  return run(`gh pr merge ${number} --repo ${quoteArg(repo)} --squash --match-head-commit ${quoteArg(headSha)}`, {
    cwd: process.cwd(),
    timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
  });
}

export function createPrReviewGitHub(): PrReviewGitHub {
  return { read: readPullRequestChanges, approve: approvePullRequest, merge: mergePullRequest };
}
