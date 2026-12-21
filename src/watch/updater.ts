/**
 * The update cycle of `factory watch` (WATCH_SPEC.md §4): fetch, compare, verify the new upstream
 * sha in a temporary worktree, fast-forward, `npm ci` on a lockfile change. Git and npm run
 * through an injected `exec`; files are written under the factory home.
 */
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecOptions, ExecResult } from '../exec.js';

/** Runs a shell command line; the signature of `exec` in src/exec.ts. */
export type ExecFn = (command: string, options: ExecOptions) => Promise<ExecResult>;

/** The commands that verify a new sha, run in order in its worktree. */
export const VERIFY_COMMANDS = ['npm ci', 'npm run typecheck', 'npm test', 'npm run check-config'] as const;

/**
 * Credentials the watch holds (from the environment or `./.env`) that the verify commands must not
 * inherit: tests then run as in a fresh checkout, and the code under test cannot use the factory's
 * GitHub App, Slack or model credentials.
 */
export const VERIFY_ENV_REMOVED = [
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY_PATH',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;
const VERIFY_ENV: Record<string, undefined> = Object.fromEntries(VERIFY_ENV_REMOVED.map((name) => [name, undefined]));

export const GIT_TIMEOUT_MS = 2 * 60_000;
export const NPM_TIMEOUT_MS = 30 * 60_000;
/** Lines of a failed command's output repeated in the log line. */
export const OUTPUT_TAIL_LINES = 30;

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** The last `lines` lines of a command's output, trailing blank lines dropped. */
export function outputTail(output: string, lines = OUTPUT_TAIL_LINES): string {
  const all = output.replace(/\s+$/, '').split(/\r?\n/);
  return all.slice(-lines).join('\n');
}

/** `<home>/watch` */
export function watchDir(home: string): string {
  return join(home, 'watch');
}

/** `<home>/watch/refused/<sha>.log`: the record of a refused sha. */
export function refusedLogPath(home: string, sha: string): string {
  return join(watchDir(home), 'refused', `${sha}.log`);
}

/** `<home>/watch/verify/<sha>`: the temporary worktree a sha is verified in. */
export function verifyWorktreePath(home: string, sha: string): string {
  return join(watchDir(home), 'verify', sha);
}

/** Why a check found nothing to apply. */
export type SkipReason =
  /** `git` could not run in the checkout at all (e.g. its directory is gone). */
  | 'git-failed'
  | 'detached'
  | 'no-upstream'
  | 'fetch-failed'
  | 'up-to-date'
  | 'diverged'
  | 'dirty'
  | 'refused-before';

export type CheckResult =
  /**
   * Nothing to do this cycle. `upstream` is the `@{u}` sha when it was read; `detail` says why in
   * one line, for a notification (every reason but `up-to-date` and `refused-before` has one).
   */
  | { kind: 'skip'; reason: SkipReason; head?: string; upstream?: string; detail?: string }
  /** The new sha failed verification and is refused for good; `logFile` holds the failing output. */
  | { kind: 'refused'; sha: string; command: string; logFile: string }
  /** The new sha passed verification: drain, then `apply(from, to)`. */
  | { kind: 'update'; from: string; to: string };

export type ApplyResult =
  | { kind: 'applied'; from: string; to: string; npmCi: boolean; watchChanged: boolean }
  /** The fast-forward or the `npm ci` after it failed; the checkout holds whatever it now holds. */
  | { kind: 'failed'; from: string; to: string; error: string };

export interface Updater {
  /** Steps 1–5 of §4: fetch, compare, dirty check, refused check, verify. Never touches the listener. */
  check(): Promise<CheckResult>;
  /** Step 7 of §4: `git merge --ff-only <to>`, then `npm ci` when `package-lock.json` changed. */
  apply(from: string, to: string): Promise<ApplyResult>;
  /** Shas refused by this updater (a refused-log file on disk refuses a sha as well). */
  readonly refused: ReadonlySet<string>;
}

export interface UpdaterOptions {
  /** The checkout root the factory runs from. */
  root: string;
  /** The factory home (absolute). */
  home: string;
  exec: ExecFn;
  /** One line per event, without the `watch:` prefix. */
  log: (text: string) => void;
  gitTimeoutMs?: number;
  npmTimeoutMs?: number;
}

function quote(path: string): string {
  return `"${path}"`;
}

function lastLine(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return lines[lines.length - 1] ?? '';
}

/** Builds the updater over a checkout. Effects: `exec` (git, npm), files under `<home>/watch/`, `log`. */
export function createUpdater(options: UpdaterOptions): Updater {
  const { root, home, exec, log } = options;
  const gitTimeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const npmTimeoutMs = options.npmTimeoutMs ?? NPM_TIMEOUT_MS;
  const refused = new Set<string>();
  let loggedDiverged: string | undefined;
  let loggedDirty: string | undefined;

  const git = (args: string, cwd = root): Promise<ExecResult> => exec(`git ${args}`, { cwd, timeoutMs: gitTimeoutMs });

  const removeWorktree = async (path: string): Promise<void> => {
    if (existsSync(path)) await git(`worktree remove --force ${quote(path)}`);
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
    await git('worktree prune');
  };

  /** Runs the verify commands in a worktree at `sha`; the first failure, or undefined when all pass. */
  const verify = async (sha: string): Promise<{ command: string; output: string } | undefined> => {
    const path = verifyWorktreePath(home, sha);
    await removeWorktree(path);
    await mkdir(join(watchDir(home), 'verify'), { recursive: true });
    try {
      const add = await git(`worktree add --detach ${quote(path)} ${sha}`);
      if (add.exitCode !== 0) return { command: `git worktree add --detach ${path} ${sha}`, output: add.output };
      for (const command of VERIFY_COMMANDS) {
        log(`verify ${shortSha(sha)}: ${command}`);
        const result = await exec(command, { cwd: path, env: VERIFY_ENV, timeoutMs: npmTimeoutMs });
        if (result.exitCode !== 0) {
          return {
            command,
            output: `${result.output}${result.timedOut ? `\n(timed out after ${npmTimeoutMs} ms)` : ''}`,
          };
        }
      }
      return undefined;
    } finally {
      await removeWorktree(path).catch((err: unknown) => {
        log(`could not remove the verify worktree ${path} — ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };

  return {
    refused,

    async check(): Promise<CheckResult> {
      const branch = await git('rev-parse --abbrev-ref HEAD');
      if (branch.exitCode !== 0) {
        const detail = `git cannot run in the checkout ${root} — ${lastLine(branch.output) || `exit code ${branch.exitCode}`}`;
        log(detail);
        return { kind: 'skip', reason: 'git-failed', detail };
      }
      if (lastLine(branch.output) === 'HEAD') {
        const detail = 'checkout HEAD is detached; no upstream to follow';
        log(detail);
        return { kind: 'skip', reason: 'detached', detail };
      }
      const upstreamName = await git('rev-parse --abbrev-ref --symbolic-full-name "@{u}"');
      if (upstreamName.exitCode !== 0) {
        const detail = `branch ${lastLine(branch.output)} has no upstream`;
        log(detail);
        return { kind: 'skip', reason: 'no-upstream', detail };
      }
      const fetch = await git('fetch');
      if (fetch.exitCode !== 0) {
        const detail = `git fetch failed — ${lastLine(fetch.output)}`;
        log(detail);
        return { kind: 'skip', reason: 'fetch-failed', detail };
      }
      const head = lastLine((await git('rev-parse HEAD')).output);
      const upstreamRead = await git('rev-parse "@{u}"');
      const upstream = lastLine(upstreamRead.output);
      if (upstreamRead.exitCode !== 0 || upstream === '') {
        const detail = `cannot read @{u} — ${upstream}`;
        log(detail);
        return { kind: 'skip', reason: 'no-upstream', detail };
      }
      if (head === upstream) return { kind: 'skip', reason: 'up-to-date', head, upstream };

      const descends = await git(`merge-base --is-ancestor ${head} ${upstream}`);
      if (descends.exitCode !== 0) {
        const detail = `checkout ${shortSha(head)} is ahead of or diverged from ${lastLine(upstreamName.output)} ${shortSha(upstream)}; not updating`;
        if (loggedDiverged !== upstream) {
          loggedDiverged = upstream;
          log(detail);
        }
        return { kind: 'skip', reason: 'diverged', head, upstream, detail };
      }

      const status = await git('status --porcelain --untracked-files=no');
      if (status.exitCode !== 0 || status.output.trim() !== '') {
        const detail = `checkout has uncommitted changes to tracked files; not updating to ${shortSha(upstream)}`;
        if (loggedDirty !== upstream) {
          loggedDirty = upstream;
          log(detail);
        }
        return { kind: 'skip', reason: 'dirty', head, upstream, detail };
      }

      if (refused.has(upstream) || existsSync(refusedLogPath(home, upstream))) {
        refused.add(upstream);
        return { kind: 'skip', reason: 'refused-before', head, upstream };
      }

      log(`verifying ${shortSha(upstream)} (from ${shortSha(head)})`);
      const failure = await verify(upstream);
      if (failure !== undefined) {
        refused.add(upstream);
        const logFile = refusedLogPath(home, upstream);
        await mkdir(join(watchDir(home), 'refused'), { recursive: true });
        await writeFile(logFile, `${failure.command}\n\n${failure.output}`, 'utf8');
        log(`refused ${shortSha(upstream)}: ${failure.command} failed\n${outputTail(failure.output)}`);
        return { kind: 'refused', sha: upstream, command: failure.command, logFile };
      }
      log(`verified ${shortSha(upstream)}`);
      return { kind: 'update', from: head, to: upstream };
    },

    async apply(from: string, to: string): Promise<ApplyResult> {
      const merge = await git(`merge --ff-only ${to}`);
      if (merge.exitCode !== 0) {
        return { kind: 'failed', from, to, error: `git merge --ff-only failed — ${outputTail(merge.output, 5)}` };
      }
      const diff = await git(`diff --name-only ${from} ${to}`);
      const changed = diff.output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
      const watchChanged = changed.some((file) => file.startsWith('src/watch/'));
      const npmCi = changed.includes('package-lock.json');
      if (npmCi) {
        log('package-lock.json changed: npm ci');
        const install = await exec('npm ci', { cwd: root, timeoutMs: npmTimeoutMs });
        if (install.exitCode !== 0) {
          return { kind: 'failed', from, to, error: `npm ci failed — ${outputTail(install.output, 5)}` };
        }
      }
      return { kind: 'applied', from, to, npmCi, watchChanged };
    },
  };
}

/** The listener as the update cycle sees it. */
export interface CycleListener {
  /** Sends `drain` and resolves when the listener has exited (§4 step 6). */
  drain(): Promise<void>;
  /** Starts the listener again (§4 step 8). */
  start(): void;
}

export interface CycleDeps {
  updater: Updater;
  listener: CycleListener;
  /** The web server: drained after the listener, started together with it. */
  web: CycleListener;
  log: (text: string) => void;
  /** Never rejects (see notify.ts). */
  notify: (text: string) => Promise<void>;
}

/**
 * One update cycle: check; on a refused sha notify; on a verified update drain the listener,
 * apply, restart the listener and notify. Returns what the check or the apply produced.
 */
export async function runUpdateCycle(deps: CycleDeps): Promise<CheckResult | ApplyResult> {
  const { updater, listener, web, log, notify } = deps;
  const check = await updater.check();
  if (check.kind === 'skip') return check;
  if (check.kind === 'refused') {
    await notify(`factory watch: refused ${shortSha(check.sha)} — \`${check.command}\` failed; log: ${check.logFile}`);
    return check;
  }

  log(`draining the listener for ${shortSha(check.from)} → ${shortSha(check.to)}`);
  await listener.drain();
  await web.drain();
  const applied = await updater.apply(check.from, check.to);
  if (applied.kind === 'failed') {
    log(`update to ${shortSha(check.to)} failed — ${applied.error}`);
    listener.start();
    web.start();
    await notify(`factory watch: update ${shortSha(check.from)} → ${shortSha(check.to)} failed — ${applied.error}`);
    return applied;
  }
  if (applied.watchChanged) {
    log('the update changed src/watch/: the watch runs the new code once it is started again');
  }
  listener.start();
  web.start();
  log(`updated ${shortSha(check.from)} → ${shortSha(check.to)}`);
  await notify(
    `factory watch: updated ${shortSha(check.from)} → ${shortSha(check.to)}` +
      (applied.watchChanged ? '; this changed src/watch/, which runs the old code until the watch is restarted' : ''),
  );
  return applied;
}
