/** Fakes for the watch tests: a manual clock, a scripted listener child, a deferred promise. */
import type { WatchMessage } from '../../src/channel/slack.js';
import type { ListenerChild, Timers } from '../../src/watch/supervisor.js';

/** A clock that moves only when `advance` is called; timers fire in due order. */
export class FakeTimers implements Timers {
  time = 0;
  /** The delay of every `setTimeout` call, in order. */
  readonly delays: number[] = [];
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.delays.push(ms);
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** Timers scheduled and not yet fired or cleared. */
  get pending(): number {
    return this.timers.size;
  }

  /** Moves the clock by `ms`, firing every timer that falls due, earliest first. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= end && (next === undefined || entry[1].at < next[1].at)) next = entry;
      }
      if (next === undefined) break;
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].fn();
    }
    this.time = end;
  }
}

/** A listener child driven by the test: `say` delivers an IPC message, `exit` ends it. */
export class FakeChild implements ListenerChild {
  readonly sent: WatchMessage[] = [];
  kills = 0;
  private readonly messageHandlers: ((message: unknown) => void)[] = [];
  private readonly exitHandlers: ((code: number | null, signal: string | null) => void)[] = [];

  constructor(readonly pid: number) {}

  send(message: WatchMessage): boolean {
    this.sent.push(message);
    return true;
  }

  onMessage(handler: (message: unknown) => void): void {
    this.messageHandlers.push(handler);
  }

  onExit(handler: (code: number | null, signal: string | null) => void): void {
    this.exitHandlers.push(handler);
  }

  kill(): void {
    this.kills += 1;
  }

  say(message: unknown): void {
    for (const handler of this.messageHandlers) handler(message);
  }

  exit(code: number | null, signal: string | null = null): void {
    for (const handler of this.exitHandlers) handler(code, signal);
  }
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run (one macrotask turn; no clock involved). */
export function flush(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

/** Whether a promise has settled by now (after a flush). */
export async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await flush();
  return done;
}
