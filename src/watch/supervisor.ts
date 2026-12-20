/**
 * The listener child of `factory watch` (WATCH_SPEC.md §1, §5): spawn, drain over IPC, restart
 * with backoff after an exit the watch did not request. The child and the clock are injected.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ListenerMessage, WatchMessage } from '../channel/slack.js';

/** The listener process as the supervisor sees it. */
export interface ListenerChild {
  readonly pid: number | undefined;
  /** Sends one IPC message; throws or returns false when the channel is closed. */
  send(message: WatchMessage): boolean;
  onMessage(handler: (message: unknown) => void): void;
  /** Called once when the process has exited (or could not start: code null). */
  onExit(handler: (code: number | null, signal: string | null) => void): void;
  /** Hard kill, the process tree included. */
  kill(): void;
}

/** `afterUpdate` is set for the listener respawned after a self-update drain (FAC-37). */
export type SpawnListener = (options?: { afterUpdate?: boolean }) => ListenerChild;

/** The clock and timers the supervisor and the watch loop use. */
export interface Timers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export const BACKOFF_START_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** A listener up this long resets the backoff. */
export const STABLE_UPTIME_MS = 10 * 60_000;
/** The listener's exit code for a usage or configuration error. */
export const CONFIG_ERROR_EXIT = 2;
/** Consecutive configuration-error exits after which the watch gives up. */
export const CONFIG_ERROR_LIMIT = 5;

/** This many consecutive crashes call `onCrashLoop` (once per streak). */
export const CRASH_LOOP_ALERT = 3;

/** The restart delay after the `n`th consecutive crash (n ≥ 1): 5 s doubling, at most 5 min. Pure. */
export function backoffMs(consecutiveCrashes: number): number {
  const n = Math.max(1, consecutiveCrashes);
  return Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.min(n - 1, 30));
}

/**
 * Spawns the real listener: `node --import tsx src/cli.ts slack --config <file>` from the
 * checkout root, sharing the terminal, with an IPC channel.
 */
export function spawnListenerProcess(root: string, configFile: string, options?: { afterUpdate?: boolean }): ListenerChild {
  const env = options?.afterUpdate === true ? { ...process.env, FACTORY_LISTENER_RESTART: 'update' } : undefined;
  return spawnChildProcess(root, ['src/cli.ts', 'slack', '--config', configFile], env);
}

/**
 * Spawns the web server: `node --import tsx src/web/cli.ts --config <file>`, with the same stdio
 * and IPC as the listener. The Slack tokens the watch loaded from `.env` are not passed on.
 */
export function spawnWebProcess(root: string, configFile: string): ListenerChild {
  const env = { ...process.env };
  delete env.SLACK_BOT_TOKEN;
  delete env.SLACK_APP_TOKEN;
  return spawnChildProcess(root, ['src/web/cli.ts', '--config', configFile], env);
}

/** Spawns `node --import tsx <args>` from the checkout root, sharing the terminal, with an IPC channel. */
export function spawnChildProcess(root: string, args: string[], env?: NodeJS.ProcessEnv): ListenerChild {
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    ...(env === undefined ? {} : { env }),
  });
  let exited = false;
  const exitHandlers: ((code: number | null, signal: string | null) => void)[] = [];
  const fireExit = (code: number | null, signal: string | null): void => {
    if (exited) return;
    exited = true;
    for (const handler of exitHandlers) handler(code, signal);
  };
  child.on('exit', (code, signal) => fireExit(code, signal));
  child.on('error', () => {
    if (child.pid === undefined) fireExit(null, null); // could not start
  });
  return {
    get pid() {
      return child.pid;
    },
    send(message) {
      if (!child.connected) return false;
      return child.send(message);
    },
    onMessage(handler) {
      child.on('message', handler);
    },
    onExit(handler) {
      exitHandlers.push(handler);
    },
    kill() {
      if (child.pid === undefined || exited) return;
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // already gone
      }
    },
  };
}

export interface ListenerSupervisor {
  /** Spawns the listener now unless it runs or the supervisor is stopped; cancels a pending backoff restart. */
  start(): void;
  /**
   * Sends `drain` (once the listener said `ready`) and resolves when it has exited. The exit
   * is not restarted; call `start` afterwards. No listener running → cancels a pending restart and resolves.
   */
  drain(): Promise<void>;
  /**
   * Final stop: no restart from now on. `drain: true` sends `drain` (SIGTERM to the watch);
   * `drain: false` only waits (the listener got the terminal's Ctrl+C itself). Resolves on exit.
   */
  stop(options: { drain: boolean }): Promise<void>;
  /** Hard-kills the listener; no restart from now on. */
  kill(): void;
  readonly running: boolean;
}

export interface SupervisorOptions {
  spawn: SpawnListener;
  timers: Timers;
  log: (text: string) => void;
  /** Name used in log lines; default `listener`. */
  name?: string;
  /**
   * The child exited with code 2 `CONFIG_ERROR_LIMIT` times in a row; the supervisor is stopped.
   * Absent: code 2 is an ordinary crash and the supervisor never gives up.
   */
  onFatal?: (code: number) => void;
  /** When set, a requested drain that has not ended in an exit by then hard-kills the child. */
  drainTimeoutMs?: number;
  /** The child asked the watch to shut down completely (FAC-29). */
  onShutdown?: () => void;
  /** The child asked for an update check right away (an interactive session's `request_update`). */
  onUpdate?: () => void;
  /** The child crashed `CRASH_LOOP_ALERT` times in a row; called once per streak. */
  onCrashLoop?: (crashes: number, lastExit: string) => void;
  /** After `onCrashLoop`, a child has stayed up `STABLE_UPTIME_MS` since it became ready. */
  onRecovered?: () => void;
}

/** Builds the supervisor. Effects: `spawn`, `timers`, `log`, `onFatal`. */
export function createListenerSupervisor(options: SupervisorOptions): ListenerSupervisor {
  const { timers } = options;
  const name = options.name ?? 'listener';
  const log = (text: string): void => options.log(text.replace(/^listener/, name).replace(/the listener IPC/, `the ${name} IPC`));
  let child: ListenerChild | undefined;
  let ready = false;
  let startedAt = 0;
  let exitRequested = false;
  let drainPending = false;
  let drainForRestart = false;
  let afterUpdateNext = false;
  let stopped = false;
  let restartTimer: unknown;
  let drainTimer: unknown;
  let consecutiveCrashes = 0;
  let crashLoopAlerted = false;
  let recoveryTimer: unknown;
  let configErrors = 0;
  let waiters: (() => void)[] = [];

  const settleWaiters = (): void => {
    const pending = waiters;
    waiters = [];
    for (const done of pending) done();
  };

  const cancelRestart = (): void => {
    if (restartTimer !== undefined) {
      timers.clearTimeout(restartTimer);
      restartTimer = undefined;
    }
  };

  const sendDrain = (target: ListenerChild): void => {
    drainPending = false;
    try {
      if (!target.send(drainForRestart ? { type: 'drain', restart: true } : { type: 'drain' })) log('could not send drain: the listener IPC channel is closed');
    } catch (err) {
      log(`could not send drain — ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const clearDrainTimer = (): void => {
    if (drainTimer !== undefined) {
      timers.clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const requestDrain = (): void => {
    exitRequested = true;
    if (child === undefined) return;
    if (options.drainTimeoutMs !== undefined && drainTimer === undefined) {
      const target = child;
      drainTimer = timers.setTimeout(() => {
        drainTimer = undefined;
        if (child !== target) return;
        log(`listener did not exit ${Math.round(options.drainTimeoutMs! / 1000)} s after the drain request; killing it`);
        target.kill();
      }, options.drainTimeoutMs);
    }
    if (ready) sendDrain(child);
    else drainPending = true;
  };

  const onExit = (code: number | null, signal: string | null): void => {
    if (recoveryTimer !== undefined) {
      timers.clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
    }
    child = undefined;
    ready = false;
    drainPending = false;
    clearDrainTimer();
    const what = code !== null ? `code ${code}` : signal !== null ? `signal ${signal}` : 'no code';
    if (exitRequested || stopped) {
      exitRequested = false;
      log(`listener exited (${what})`);
      settleWaiters();
      return;
    }

    if (timers.now() - startedAt >= STABLE_UPTIME_MS) consecutiveCrashes = 0;
    consecutiveCrashes += 1;
    configErrors = code === CONFIG_ERROR_EXIT ? configErrors + 1 : 0;
    if (options.onFatal !== undefined && configErrors >= CONFIG_ERROR_LIMIT) {
      stopped = true;
      log(`listener exited with code ${CONFIG_ERROR_EXIT} (configuration error) ${CONFIG_ERROR_LIMIT} times in a row; giving up`);
      settleWaiters();
      options.onFatal(CONFIG_ERROR_EXIT);
      return;
    }
    const delay = backoffMs(consecutiveCrashes);
    log(`listener exited unexpectedly (${what}); restarting in ${Math.round(delay / 1000)} s`);
    if (consecutiveCrashes >= CRASH_LOOP_ALERT && !crashLoopAlerted) {
      crashLoopAlerted = true;
      options.onCrashLoop?.(consecutiveCrashes, what);
    }
    restartTimer = timers.setTimeout(() => {
      restartTimer = undefined;
      spawnChild();
    }, delay);
  };

  const spawnChild = (): void => {
    if (stopped || child !== undefined) return;
    exitRequested = false;
    ready = false;
    startedAt = timers.now();
    const started = afterUpdateNext ? options.spawn({ afterUpdate: true }) : options.spawn();
    afterUpdateNext = false;
    child = started;
    log(`listener started${started.pid === undefined ? '' : ` (pid ${started.pid})`}`);
    started.onMessage((message) => {
      if (child !== started) return;
      const type = typeof message === 'object' && message !== null ? (message as Partial<ListenerMessage>).type : undefined;
      if (type === 'ready') {
        ready = true;
        log('listener ready');
        if (crashLoopAlerted && recoveryTimer === undefined) {
          recoveryTimer = timers.setTimeout(() => {
            recoveryTimer = undefined;
            if (child !== started) return;
            crashLoopAlerted = false;
            options.onRecovered?.();
          }, STABLE_UPTIME_MS);
        }
        if (drainPending) sendDrain(started);
      } else if (type === 'drained') {
        log('listener drained');
      } else if (type === 'shutdown') {
        log('listener asked to shut down the watch');
        options.onShutdown?.();
      } else if (type === 'update') {
        log('listener asked for an update check');
        options.onUpdate?.();
      }
    });
    started.onExit((code, signal) => {
      if (child === started) onExit(code, signal);
    });
  };

  const waitForExit = (): Promise<void> =>
    child === undefined ? Promise.resolve() : new Promise<void>((done) => waiters.push(done));

  return {
    start() {
      cancelRestart();
      spawnChild();
    },

    drain() {
      cancelRestart();
      if (child === undefined) return Promise.resolve();
      const exited = waitForExit();
      drainForRestart = true;
      afterUpdateNext = true;
      requestDrain();
      return exited;
    },

    stop({ drain }) {
      stopped = true;
      cancelRestart();
      if (child === undefined) return Promise.resolve();
      const exited = waitForExit();
      drainForRestart = false;
      if (drain) requestDrain();
      return exited;
    },

    kill() {
      stopped = true;
      cancelRestart();
      clearDrainTimer();
      child?.kill();
    },

    get running() {
      return child !== undefined;
    },
  };
}
