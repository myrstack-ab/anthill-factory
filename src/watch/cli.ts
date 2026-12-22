#!/usr/bin/env -S npx tsx
/**
 * `npm run watch [-- --config <factory.yml>]` (WATCH_SPEC.md): runs the Slack listener as a
 * child and keeps it on the newest verified commit of the checkout's upstream branch.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SLACK_BOT_TOKEN } from '../channel/slack.js';
import { ConfigError, loadFactoryConfig, watchSettings } from '../config.js';
import { exec } from '../exec.js';
import type { ExecOptions, ExecResult } from '../exec.js';
import { GitHubAppConfigError, githubEnv, registerGitHubAppFromEnv } from '../git/github-app.js';
import { createUpdateHealth } from './health.js';
import { createNotifier } from './notify.js';
import { createListenerSupervisor, realTimers, spawnListenerProcess, spawnWebProcess } from './supervisor.js';
import type { ListenerSupervisor, SpawnListener, Timers } from './supervisor.js';
import { createUpdater, runUpdateCycle, watchDir } from './updater.js';
import type { Updater } from './updater.js';

/** `exec`, with the GitHub App's credentials added to `git fetch` (docs/specs/github-app.md). */
async function fetchAsApp(command: string, options: ExecOptions): Promise<ExecResult> {
  if (!/^git\s+fetch\b/.test(command)) return exec(command, options);
  try {
    return await exec(command, { ...options, env: { ...options.env, ...(await githubEnv()) } });
  } catch (err) {
    return { exitCode: -1, output: `${err instanceof Error ? err.message : String(err)}\n`, timedOut: false };
  }
}

const USAGE = `Usage:
  npm run watch [-- --config <factory.yml>]

  Runs "factory slack" and the web server (web.host / web.port in factory.yml, default
  127.0.0.1:4280) as child processes and keeps them on the newest verified commit of the
  checkout's upstream branch. Ctrl+C stops it after both have stopped; a second Ctrl+C
  kills them.
`;

/** The checkout root: the directory holding package.json, two levels above this file. */
export const CHECKOUT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** One watch line: `<ISO time> watch: <text>`. */
export function watchLine(text: string, now: Date = new Date()): string {
  return `${now.toISOString()} watch: ${text}`;
}

// ---- single instance (WATCH_SPEC.md §7) ----

/** `<home>/watch/watch.lock` */
export function lockPath(home: string): string {
  return join(watchDir(home), 'watch.lock');
}

export interface LockDeps {
  pid: number;
  now: () => Date;
  /** Whether a process with this pid runs. */
  isAlive: (pid: number) => boolean;
}

export type LockResult =
  | { kind: 'acquired'; replacedStalePid?: number }
  | { kind: 'held'; pid: number; started?: string };

/** Whether a process with this pid exists (signal 0; EPERM counts as alive). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(file: string): { pid?: number; started?: string } {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; started?: unknown };
    return {
      ...(typeof value.pid === 'number' ? { pid: value.pid } : {}),
      ...(typeof value.started === 'string' ? { started: value.started } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Creates the lock file holding `{ pid, started }`. An existing lock whose pid is alive (and
 * not this process) is `held`; a stale or unreadable lock is replaced. Effects: the file, `deps`.
 */
export function acquireLock(file: string, deps: LockDeps): LockResult {
  mkdirSync(dirname(file), { recursive: true });
  const content = `${JSON.stringify({ pid: deps.pid, started: deps.now().toISOString() })}\n`;
  let replacedStalePid: number | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' });
      return replacedStalePid === undefined ? { kind: 'acquired' } : { kind: 'acquired', replacedStalePid };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const held = readLock(file);
    if (held.pid !== undefined && held.pid !== deps.pid && deps.isAlive(held.pid)) {
      return held.started === undefined ? { kind: 'held', pid: held.pid } : { kind: 'held', pid: held.pid, started: held.started };
    }
    replacedStalePid = held.pid;
    rmSync(file, { force: true });
  }
  throw new Error(`cannot create the lock ${file}`);
}

/** Removes the lock file when it holds `pid`. */
export function releaseLock(file: string, pid: number): void {
  if (readLock(file).pid === pid) rmSync(file, { force: true });
}

// ---- the loop ----

export interface WatchLoopDeps {
  /** One update cycle (`runUpdateCycle` bound to its deps). A rejection is logged. */
  cycle: () => Promise<unknown>;
  timers: Timers;
  intervalMs: number;
  log: (text: string) => void;
}

export interface WatchLoop {
  /** Runs a cycle now, then one `intervalMs` after each cycle ends. */
  start(): void;
  /** No cycle starts from now on; a cycle in flight carries on. */
  stop(): void;
  /** Resolves when no cycle is in flight. */
  idle(): Promise<void>;
  /** Runs a cycle now instead of waiting for the timer; nothing happens while a cycle is in flight or after `stop`. */
  runNow(): void;
}

/** The check schedule: cycles never overlap. Effects: `cycle`, `timers`, `log`. */
export function createWatchLoop(deps: WatchLoopDeps): WatchLoop {
  let stopped = false;
  let timer: unknown;
  let inFlight: Promise<void> = Promise.resolve();
  let running = false;

  const tick = (): void => {
    timer = undefined;
    if (stopped) return;
    running = true;
    inFlight = deps
      .cycle()
      .then(
        () => undefined,
        (err: unknown) => deps.log(`update cycle failed — ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
      )
      .finally(() => {
        running = false;
        if (!stopped) timer = deps.timers.setTimeout(tick, deps.intervalMs);
      });
  };

  return {
    start() {
      stopped = false;
      tick();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) deps.timers.clearTimeout(timer);
      timer = undefined;
    },
    idle() {
      return inFlight;
    },
    runNow() {
      if (stopped || running) return;
      if (timer !== undefined) deps.timers.clearTimeout(timer);
      tick();
    },
  };
}

// ---- stopping (WATCH_SPEC.md §5) ----

export interface StopDeps {
  loop: WatchLoop;
  supervisor: ListenerSupervisor;
  /** The web server's supervisor. */
  web: ListenerSupervisor;
  log: (text: string) => void;
  /** Ends the watch with an exit code (called once). */
  finish: (code: number) => void;
}

export interface StopHandlers {
  /** Ctrl+C: first waits for the listener (it got the Ctrl+C too) and the web server and exits 0; second kills both and exits 1. */
  onSigint(): void;
  /** SIGTERM to the watch alone: drain the listener, then exit 0. */
  onSigterm(): void;
}

/** The signal behaviour of the watch over its loop and supervisor. */
export function createStopHandlers(deps: StopDeps): StopHandlers {
  let stopping = false;
  let finished = false;
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    deps.finish(code);
  };
  const stopGently = (drain: boolean): void => {
    stopping = true;
    deps.loop.stop();
    deps.log(
      drain
        ? 'stopping: draining the listener and the web server'
        : 'stopping: waiting for the listener to stop (Ctrl+C again to kill it)',
    );
    // The web server is drained for SIGINT too: harmless when the terminal's Ctrl+C reached it already.
    void Promise.all([deps.supervisor.stop({ drain }), deps.web.stop({ drain: true }), deps.loop.idle()]).then(() => {
      deps.log('stopped');
      finish(0);
    });
  };
  return {
    onSigint() {
      if (!stopping) {
        stopGently(false);
        return;
      }
      deps.log('killing the listener and the web server');
      deps.supervisor.kill();
      deps.web.kill();
      finish(1);
    },
    onSigterm() {
      if (!stopping) stopGently(true);
    },
  };
}

// ---- wiring ----

export interface WatchDeps {
  spawnListener: SpawnListener;
  spawnWeb: SpawnListener;
  updater: Updater;
  notify: (text: string) => Promise<void>;
  timers: Timers;
  intervalMs: number;
  log: (text: string) => void;
  /** Ends the watch with an exit code. */
  finish: (code: number) => void;
}

/** Drain timeout for the web server: after it the watch kills the server. */
export const WEB_DRAIN_TIMEOUT_MS = 10_000;

/** Builds both supervisors and the loop, starts the listener, the web server and the loop. */
export function startWatch(deps: WatchDeps): StopHandlers {
  const { log } = deps;
  const crashAlerts = (name: string) => ({
    onCrashLoop: (crashes: number, lastExit: string) =>
      void deps.notify(`factory watch: the ${name} crashed ${crashes} times in a row (last: ${lastExit}); still restarting it with backoff — see the error log`),
    onRecovered: () => void deps.notify(`factory watch: the ${name} is running again`),
  });
  const web = createListenerSupervisor({
    spawn: deps.spawnWeb,
    timers: deps.timers,
    log: (text) => log(text),
    name: 'web server',
    drainTimeoutMs: WEB_DRAIN_TIMEOUT_MS,
    ...crashAlerts('web server'),
  });
  const supervisor = createListenerSupervisor({
    spawn: deps.spawnListener,
    timers: deps.timers,
    log,
    onShutdown: () => stop.onSigterm(),
    onUpdate: () => loop.runNow(),
    onFatal: (code) => {
      loop.stop();
      web.kill();
      void deps
        .notify(`factory watch: the listener keeps exiting with a configuration error (code ${code}); the watch has stopped — see the error log`)
        .finally(() => deps.finish(code));
    },
    ...crashAlerts('listener'),
  });
  const health = createUpdateHealth({ notify: deps.notify, now: () => deps.timers.now() });
  const loop = createWatchLoop({
    cycle: async () => {
      const result = await runUpdateCycle({ updater: deps.updater, listener: supervisor, web, log, notify: deps.notify });
      await health.observe(result);
    },
    timers: deps.timers,
    intervalMs: deps.intervalMs,
    log,
  });
  const stop = createStopHandlers({ loop, supervisor, web, log, finish: deps.finish });
  supervisor.start();
  web.start();
  loop.start();
  return stop;
}

// ---- entry point ----

class UsageError extends Error {}

/** Runs the watch until it is stopped; resolves with the exit code. Real effects throughout. */
export async function main(argv: string[]): Promise<number> {
  const log = (text: string): void => console.log(watchLine(text));
  let configFile: string;
  try {
    let values: { config?: string; help?: boolean };
    try {
      ({ values } = parseArgs({
        args: argv,
        options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
        allowPositionals: false,
      }));
    } catch (err) {
      throw new UsageError(err instanceof Error ? err.message : String(err));
    }
    if (values.help === true) {
      console.log(USAGE);
      return 0;
    }
    configFile = resolve(values.config ?? 'factory.yml');
  } catch (err) {
    console.error(`watch: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }

  let factory;
  try {
    factory = await loadFactoryConfig(configFile);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`watch: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const settings = watchSettings(factory);

  const lock = lockPath(factory.home);
  const acquired = acquireLock(lock, { pid: process.pid, now: () => new Date(), isAlive: isProcessAlive });
  if (acquired.kind === 'held') {
    console.error(
      `watch: another watch runs on this factory home (pid ${acquired.pid}${acquired.started === undefined ? '' : `, started ${acquired.started}`}); lock ${lock}`,
    );
    return 2;
  }
  if (acquired.replacedStalePid !== undefined) log(`replaced a stale lock of pid ${acquired.replacedStalePid}`);

  try {
    const envFile = join(CHECKOUT_ROOT, '.env');
    if (existsSync(envFile)) process.loadEnvFile(envFile);
    // A copy: the listener inherits the GitHub App variables and registers the app itself.
    try {
      if (registerGitHubAppFromEnv({ ...process.env }, CHECKOUT_ROOT)) log('fetching as the GitHub App');
    } catch (err) {
      if (!(err instanceof GitHubAppConfigError)) throw err;
      console.error(`watch: ${err.message}`);
      return 2;
    }
    const notifier = createNotifier({ channel: settings.notify, token: process.env[SLACK_BOT_TOKEN], log });
    const updater = createUpdater({ root: CHECKOUT_ROOT, home: factory.home, exec: fetchAsApp, log });

    return await new Promise<number>((finish) => {
      log(
        `watching ${CHECKOUT_ROOT} every ${settings.intervalMinutes} min` +
          (settings.notify === undefined ? '' : `; notices to ${settings.notify}`),
      );
      const stop = startWatch({
        spawnListener: (options) => spawnListenerProcess(CHECKOUT_ROOT, configFile, options),
        spawnWeb: () => spawnWebProcess(CHECKOUT_ROOT, configFile),
        updater,
        notify: (text) => notifier.notify(text),
        timers: realTimers,
        intervalMs: Math.round(settings.intervalMinutes * 60_000),
        log,
        finish,
      });
      process.on('SIGINT', () => stop.onSigint());
      process.on('SIGTERM', () => stop.onSigterm());
    });
  } finally {
    releaseLock(lock, process.pid);
  }
}

function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  const a = resolve(script);
  return process.platform === 'win32' ? a.toLowerCase() === self.toLowerCase() : a === self;
}

if (isEntryPoint()) {
  const code = await main(process.argv.slice(2));
  // Timers and the child's IPC handles would keep the process alive.
  process.exit(code);
}
