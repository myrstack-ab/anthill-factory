import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { exec } from '../exec.js';
import type { ExecResult } from '../exec.js';
import { githubAppIdentity, githubEnv } from './github-app.js';

/** Timeout for git commands that do not take one from the caller. */
export const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;

/** Longest slug taken from a task title for a branch name. */
const SLUG_MAX = 40;

// ---- Shell quoting ----

/**
 * Quotes one argument for the platform shell that `exec` uses (cmd.exe on
 * Windows, sh elsewhere), so paths with spaces and titles with quotes or shell
 * metacharacters reach the program unchanged. The argument must be one line.
 */
export function quoteArg(arg: string): string {
  if (process.platform === 'win32') {
    // Escape for the program's argv parser, then caret-escape for cmd.exe.
    let a = arg.replace(/(\\*)"/g, '$1$1\\"');
    a = a.replace(/(\\+)$/, '$1$1');
    a = `"${a}"`;
    return a.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

// ---- Running git ----

export class GitError extends Error {
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;

  constructor(command: string, result: ExecResult) {
    const why = result.timedOut ? 'timed out' : `exit ${result.exitCode}`;
    super(`git failed (${why}): ${command}\n${result.output.trim()}`);
    this.name = 'GitError';
    this.command = command;
    this.exitCode = result.exitCode;
    this.output = result.output;
  }
}

/** Runs `git <args>` in `cwd`; `args` is a ready command-line fragment. Never throws on a non-zero exit. */
export function gitRaw(cwd: string, args: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<ExecResult> {
  return exec(`git ${args}`, { cwd, timeoutMs });
}

/** Runs `git <args>` in `cwd` and returns its output; throws `GitError` on a non-zero exit. */
export async function git(cwd: string, args: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<string> {
  const result = await gitRaw(cwd, args, timeoutMs);
  if (result.exitCode !== 0) throw new GitError(`git ${args}`, result);
  return result.output;
}

/**
 * Runs a git command that talks to GitHub (clone, fetch, push) with the registered GitHub App's
 * credentials (docs/specs/github-app.md); throws `GitError` on a non-zero exit.
 */
export async function networkGit(cwd: string, args: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<string> {
  const result = await exec(`git ${args}`, { cwd, timeoutMs, env: await githubEnv() });
  if (result.exitCode !== 0) throw new GitError(`git ${args}`, result);
  return result.output;
}

// ---- Paths and names ----

/** `<home>/repos/<project>` — the factory's own clone of a project. */
export function repoPath(home: string, project: string): string {
  return join(home, 'repos', project);
}

/** `<home>/worktrees/<ID>-<n>` — the worktree of one task run. */
export function worktreePath(home: string, taskId: string, n: number | string): string {
  return join(home, 'worktrees', `${taskId}-${n}`);
}

/** The default clone source of a GitHub `owner/name` repository. */
export function githubRemote(repo: string): string {
  return `git@github.com:${repo}.git`;
}

/** Lower-case words of the title joined with `-`, at most 40 characters. */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
}

/**
 * The branch of task run `run`: `factory/<ID>-<slug-of-title>` for run 1 and
 * `factory/<ID>-<slug-of-title>-<run>` for a later run. A title with no usable
 * characters contributes no slug.
 */
export function branchName(taskId: string, title: string, run: number = 1): string {
  const slug = slugify(title);
  const name = slug ? `factory/${taskId}-${slug}` : `factory/${taskId}`;
  return run > 1 ? `${name}-${run}` : name;
}

// ---- Repo lock ----

const repoLocks = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after every earlier `withRepoLock` call on the same clone has settled. It wraps the single git
 * commands that write a clone's shared state (clone, fetch, worktree add/remove/prune), so parallel task
 * runs in one process do not fail on ref or index locks. `fn` must not call `withRepoLock` for the same clone.
 */
export function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repo);
  const previous = repoLocks.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  const tail = next.catch(() => undefined);
  repoLocks.set(key, tail);
  void tail.then(() => {
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  });
  return next;
}

// ---- Clone ----

export interface EnsureCloneOptions {
  home: string;
  /** Project config name; the clone lives in `<home>/repos/<project>`. */
  project: string;
  /** GitHub `owner/name`; the clone source is `git@github.com:<repo>.git` unless `remote` is given. */
  repo: string;
  /** Clone source override: any URL or local path git can clone from. Used only when the clone is missing. */
  remote?: string;
  timeoutMs?: number;
}

/**
 * Makes sure the factory's clone of a project exists and is up to date:
 * clones it when missing, otherwise fetches `origin`. Returns the clone path.
 */
export async function ensureClone(options: EnsureCloneOptions): Promise<string> {
  const path = repoPath(options.home, options.project);
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  if (existsSync(join(path, '.git'))) {
    await fetchOrigin(path, timeoutMs);
    return path;
  }
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const source = options.remote ?? githubRemote(options.repo);
  await withRepoLock(path, () => networkGit(parent, `clone ${quoteArg(source)} ${quoteArg(path)}`, timeoutMs));
  return path;
}

/** `git fetch origin --prune` in the clone. */
export async function fetchOrigin(repo: string, timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<void> {
  await withRepoLock(repo, () => networkGit(repo, 'fetch origin --prune', timeoutMs));
}

/** Resolves a revision to its full commit sha. */
export async function revParse(cwd: string, rev: string): Promise<string> {
  const output = await git(cwd, `rev-parse --verify ${quoteArg(`${rev}^{commit}`)}`);
  const sha = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40,64}$/.test(line))
    .pop();
  if (!sha) throw new Error(`git rev-parse ${rev}: no commit sha in output: ${output.trim()}`);
  return sha;
}

// ---- Worktrees ----

export interface Workspace {
  path: string;
  branch: string;
  baseSha: string;
}

export interface CreateWorktreeOptions {
  /** The project clone (`ensureClone`'s result). */
  repo: string;
  /** Where the worktree goes, e.g. `worktreePath(home, id, n)`. */
  path: string;
  /** The new branch, e.g. `branchName(id, title)`. An existing local branch of that name is reset. */
  branch: string;
  /** Base branch name; the worktree starts at `origin/<base>`. */
  base: string;
}

/** Creates a worktree on a new branch starting at `origin/<base>`. */
export async function createWorktree(options: CreateWorktreeOptions): Promise<Workspace> {
  const { repo, path, branch, base } = options;
  const baseSha = await revParse(repo, `origin/${base}`);
  await removeWorktree(repo, path);
  await mkdir(dirname(path), { recursive: true });
  await withRepoLock(repo, () => git(repo, `worktree add --no-track -B ${quoteArg(branch)} ${quoteArg(path)} ${baseSha}`));
  return { path, branch, baseSha };
}

/** Creates a worktree with a detached HEAD at `commit`. */
export async function createDetachedWorktree(repo: string, path: string, commit: string): Promise<void> {
  await removeWorktree(repo, path);
  await mkdir(dirname(path), { recursive: true });
  await withRepoLock(repo, () => git(repo, `worktree add --detach ${quoteArg(path)} ${quoteArg(commit)}`));
}

/** Removes a worktree and its directory; does nothing when it does not exist. Branches are kept. */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  if (existsSync(path)) {
    await withRepoLock(repo, () => gitRaw(repo, `worktree remove --force ${quoteArg(path)}`));
    if (existsSync(path)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  await withRepoLock(repo, () => gitRaw(repo, 'worktree prune'));
}

// ---- Commit ----

/**
 * The `-c` flags naming the committer of a factory commit or merge, each followed by a space: the
 * registered GitHub App's bot user; else none when git has `user.email` configured, else
 * `Anthill Factory <factory@localhost>`.
 */
export async function identityFlags(worktree: string): Promise<string> {
  const app = await githubAppIdentity();
  if (app !== undefined) return `-c ${quoteArg(`user.name=${app.name}`)} -c ${quoteArg(`user.email=${app.email}`)} `;
  const identity = await gitRaw(worktree, 'config user.email');
  return identity.exitCode === 0 && identity.output.trim() !== ''
    ? ''
    : `-c ${quoteArg('user.name=Anthill Factory')} -c ${quoteArg('user.email=factory@localhost')} `;
}

/**
 * Stages and commits every change in the worktree (new, modified and deleted
 * files). Returns false when there was nothing to commit.
 */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await git(worktree, 'add -A');
  const staged = await gitRaw(worktree, 'diff --cached --quiet');
  if (staged.exitCode === 0) return false;
  if (staged.exitCode !== 1) throw new GitError('git diff --cached --quiet', staged);
  await git(worktree, `${await identityFlags(worktree)}commit -m ${quoteArg(message.replace(/\s+/g, ' ').trim())}`);
  return true;
}

export interface PendingFile {
  /** Path relative to the repository root, forward slashes. */
  path: string;
  status: ChangeStatus;
}

/** The uncommitted files of the worktree, untracked ones listed one by one; ignored files are not listed. */
export async function pendingFiles(worktree: string): Promise<PendingFile[]> {
  const output = await git(worktree, 'status --porcelain=v1 -uall -z');
  const entries = output.split('\0').filter((entry) => entry !== '');
  const files: PendingFile[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      // The next entry is the source path of the rename or copy.
      const from = entries[(i += 1)];
      if (xy.includes('R') && from !== undefined) files.push({ path: from, status: 'deleted' });
      files.push({ path, status: 'added' });
      continue;
    }
    const status: ChangeStatus = xy.includes('D') ? 'deleted' : xy.includes('?') || xy.includes('A') ? 'added' : 'modified';
    files.push({ path, status });
  }
  return files;
}

/**
 * Merges `branch` into the worktree's branch, after dropping what commands left uncommitted. Returns
 * false, with the worktree as it was, when the two conflict.
 */
export async function mergeBranch(worktree: string, branch: string): Promise<boolean> {
  await git(worktree, 'reset --hard');
  await git(worktree, 'clean -fd');
  const merged = await gitRaw(worktree, `${await identityFlags(worktree)}merge --no-edit ${quoteArg(branch)}`);
  if (merged.exitCode === 0) return true;
  const unmerged = await git(worktree, 'ls-files --unmerged');
  if (unmerged.trim() === '') throw new GitError(`git merge ${branch}`, merged);
  await git(worktree, 'merge --abort');
  return false;
}

// ---- Diff ----

/** The committed change as unified diff text: `git diff <baseSha> HEAD`. Empty when there is none. */
export async function diffFromBase(worktree: string, baseSha: string): Promise<string> {
  return git(worktree, `-c core.quotepath=false diff --no-color --no-ext-diff ${baseSha} HEAD`);
}

export type ChangeStatus = 'added' | 'modified' | 'deleted';

export interface ChangedFile {
  /** Path relative to the repository root, forward slashes. */
  path: string;
  status: ChangeStatus;
  /** Lines added; 0 for a binary file. */
  added: number;
  /** Lines removed; 0 for a binary file. */
  removed: number;
}

/**
 * The files that differ between the base commit and HEAD. Renames are reported
 * as a deleted and an added file.
 */
export async function changedFiles(worktree: string, baseSha: string): Promise<ChangedFile[]> {
  const range = `${baseSha} HEAD`;
  const flags = '-c core.quotepath=false diff --no-color --no-ext-diff --no-renames';
  const statusOut = await git(worktree, `${flags} --name-status ${range}`);
  const numstatOut = await git(worktree, `${flags} --numstat ${range}`);

  const counts = new Map<string, { added: number; removed: number }>();
  for (const line of numstatOut.split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    counts.set(unquotePath(m[3]!), { added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) });
  }

  const files: ChangedFile[] = [];
  for (const line of statusOut.split(/\r?\n/)) {
    const m = /^([AMDT])\t(.+)$/.exec(line);
    if (!m) continue;
    const path = unquotePath(m[2]!);
    const status: ChangeStatus = m[1] === 'A' ? 'added' : m[1] === 'D' ? 'deleted' : 'modified';
    const count = counts.get(path) ?? { added: 0, removed: 0 };
    files.push({ path, status, added: count.added, removed: count.removed });
  }
  return files;
}

/** Sum of lines added and removed over the changed files. */
export function changedLines(files: ChangedFile[]): number {
  return files.reduce((sum, file) => sum + file.added + file.removed, 0);
}

/** Git wraps a path containing special characters in double quotes with C-style escapes. */
function unquotePath(path: string): string {
  if (!(path.startsWith('"') && path.endsWith('"') && path.length >= 2)) return path;
  return path.slice(1, -1).replace(/\\(["\\tn])/g, (_, c: string) => (c === 't' ? '\t' : c === 'n' ? '\n' : c));
}

// ---- Pull request branches (FAC-24) ----

/** `git fetch origin <branches>` in the clone, so `origin/<branch>` is current. */
export async function fetchBranches(repo: string, branches: readonly string[], timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS): Promise<void> {
  await withRepoLock(repo, () => networkGit(repo, `fetch origin ${branches.map(quoteArg).join(' ')}`, timeoutMs));
}

export interface CreatePrWorktreeOptions {
  repo: string;
  path: string;
  /** The pull request's head branch; an existing local branch of that name is reset to `start`. */
  branch: string;
  /** The commit or remote branch the worktree starts at, e.g. `origin/<branch>`. */
  start: string;
}

/** Creates a worktree on an existing remote branch: `worktree add -B <branch> <path> <start>`. */
export async function createPrWorktree(options: CreatePrWorktreeOptions): Promise<Workspace> {
  const { repo, path, branch, start } = options;
  const baseSha = await revParse(repo, start);
  await removeWorktree(repo, path);
  await mkdir(dirname(path), { recursive: true });
  await withRepoLock(repo, () => git(repo, `worktree add --no-track -B ${quoteArg(branch)} ${quoteArg(path)} ${baseSha}`));
  return { path, branch, baseSha };
}

/** The paths with an unresolved merge conflict. */
export async function unmergedPaths(worktree: string): Promise<string[]> {
  const out = await git(worktree, '-c core.quotepath=false diff --name-only --diff-filter=U');
  return out.split(/\r?\n/).filter((line) => line !== '');
}

/** True when `git status --porcelain` lists nothing. */
export async function isClean(worktree: string): Promise<boolean> {
  return (await git(worktree, 'status --porcelain')).trim() === '';
}

/**
 * `path:line` of each conflict-marker line (`<<<<<<< ` or `>>>>>>> `) in the files that differ from
 * `baseSha` in the working tree: tracked and unmerged files, and new ones.
 */
export async function conflictMarkers(worktree: string, baseSha: string): Promise<string[]> {
  const flags = '-c core.quotepath=false';
  const changed = await git(worktree, `${flags} diff --name-only --diff-filter=AMU ${baseSha}`);
  const untracked = await git(worktree, `${flags} ls-files --others --exclude-standard`);
  const names = [...new Set([...changed.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter((line) => line !== ''))];
  const found: string[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(join(worktree, name), 'utf8');
    } catch {
      continue;
    }
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.startsWith('<<<<<<< ') || line.startsWith('>>>>>>> ')) found.push(`${name}:${i + 1}`);
    });
  }
  return found;
}

/** What a step must not change: HEAD, the branch HEAD names, the given branch refs and the stash list. */
export async function gitSnapshot(worktree: string, branch: string): Promise<string> {
  const parts = await Promise.all([
    gitRaw(worktree, 'rev-parse HEAD'),
    gitRaw(worktree, 'symbolic-ref HEAD'),
    gitRaw(worktree, `for-each-ref ${quoteArg(`refs/heads/${branch}`)}`),
    gitRaw(worktree, 'stash list'),
  ]);
  return parts.map((r) => `${r.exitCode}:${r.output.trim()}`).join('\n');
}

/** Adds `pattern` to the clone's `info/exclude` (shared by its worktrees) unless it is there. */
export async function excludePath(worktree: string, pattern: string): Promise<void> {
  const file = resolve(worktree, (await git(worktree, 'rev-parse --git-path info/exclude')).trim());
  let current = '';
  try {
    current = await readFile(file, 'utf8');
  } catch {
    await mkdir(dirname(file), { recursive: true });
  }
  if (current.split(/\r?\n/).includes(pattern)) return;
  await writeFile(file, `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}${pattern}\n`, 'utf8');
}
