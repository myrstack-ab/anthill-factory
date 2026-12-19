import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ThreadRef } from '../channel/channel.js';
import type { TaskRunOptions, TaskRunResult } from '../pipeline/task.js';

/** `concurrency`: task runs at once; `pending`: further jobs that may be queued or waiting for input. */
export interface DispatchLimits {
  concurrency: number;
  pending: number;
}

/** One task run, identified by the task id. */
export interface TaskJob {
  taskId: string;
  thread: ThreadRef;
  options?: TaskRunOptions;
}

export type SubmitOutcome =
  | 'queued' // new job, taken into the queue
  | 'resumed' // was waiting for input; back in the queue (already counted, never refused)
  | 'duplicate' // already queued or running; ignored
  | 'full'; // ongoing === concurrency + pending; not taken

export interface Dispatcher {
  /** Synchronous; never starts the run itself. */
  submit(job: TaskJob): SubmitOutcome;
  readonly running: number;
  readonly queued: number;
  readonly waiting: number;
  /** running + queued + waiting. */
  readonly ongoing: number;
  /** Resolves when nothing is running and nothing is queued. */
  idle(): Promise<void>;
  /** Removes a waiting or queued job (a running one is untouched); true when one was removed. */
  cancel(taskId: string): boolean;
  /** Stops starting jobs and returns the queued ones, removed. Irreversible. */
  drain(): TaskJob[];
  readonly draining: boolean;
}

export interface DispatcherOptions {
  limits: DispatchLimits;
  run(job: TaskJob): Promise<TaskRunResult>;
  onFinished?(job: TaskJob, result: TaskRunResult): void;
  onError(err: unknown): void;
  /** Runs `fn` later, outside the caller. Default `setImmediate`; tests inject a manual one. */
  schedule?(fn: () => void): void;
}

/**
 * A FIFO dispatcher of task runs. A job that ends `waiting` (suspended for input) frees its running
 * slot and keeps its ongoing slot until it is submitted again or ends another way. If every ongoing
 * job waits, nothing starts: the accepted deadlock.
 */
export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { limits } = options;
  const schedule = options.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const queue: TaskJob[] = [];
  const running = new Map<string, TaskJob>();
  const waiting = new Map<string, TaskJob>();
  let draining = false;
  let idleWaiters: (() => void)[] = [];

  const checkIdle = (): void => {
    if (running.size > 0 || queue.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const done of waiters) done();
  };

  const start = (job: TaskJob): void => {
    running.set(job.taskId, job);
    const settle = (result: TaskRunResult | undefined): void => {
      running.delete(job.taskId);
      if (result?.status === 'waiting') waiting.set(job.taskId, job);
      if (result !== undefined) {
        try {
          options.onFinished?.(job, result);
        } catch (err) {
          options.onError(err);
        }
      }
      schedule(pump);
      checkIdle();
    };
    let promise: Promise<TaskRunResult>;
    try {
      promise = options.run(job);
    } catch (err) {
      promise = Promise.reject(err);
    }
    promise.then(settle, (err: unknown) => {
      options.onError(err);
      settle(undefined);
    });
  };

  function pump(): void {
    while (!draining && running.size < limits.concurrency && queue.length > 0) {
      start(queue.shift()!);
    }
    checkIdle();
  }

  return {
    submit(job) {
      const id = job.taskId;
      if (running.has(id) || queue.some((q) => q.taskId === id)) return 'duplicate';
      const wasWaiting = waiting.delete(id);
      if (!wasWaiting && running.size + queue.length + waiting.size >= limits.concurrency + limits.pending) return 'full';
      queue.push(job);
      schedule(pump);
      return wasWaiting ? 'resumed' : 'queued';
    },
    cancel(taskId) {
      let removed = waiting.delete(taskId);
      const at = queue.findIndex((q) => q.taskId === taskId);
      if (at >= 0) {
        queue.splice(at, 1);
        removed = true;
      }
      if (removed) checkIdle();
      return removed;
    },
    get running() {
      return running.size;
    },
    get queued() {
      return queue.length;
    },
    get waiting() {
      return waiting.size;
    },
    get ongoing() {
      return running.size + queue.length + waiting.size;
    },
    idle() {
      if (running.size === 0 && queue.length === 0) return Promise.resolve();
      return new Promise<void>((done) => idleWaiters.push(done));
    },
    drain() {
      draining = true;
      return queue.splice(0, queue.length);
    },
    get draining() {
      return draining;
    },
  };
}

// ---- deferred task jobs (a drain records the queued jobs; the next start submits them) ----

/** The deferred-tasks file of a factory home. */
export function deferredTasksPath(home: string): string {
  return join(home, 'deferred-tasks.jsonl');
}

/** Appends one job as a JSON line, creating the file and its directory when missing. */
export async function appendDeferredTask(file: string, job: TaskJob): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const line = JSON.stringify({ taskId: job.taskId, thread: job.thread, ...(job.options ? { options: job.options } : {}) });
  await appendFile(file, `${line}\n`, 'utf8');
}

function isJob(value: unknown): value is TaskJob {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { taskId?: unknown; thread?: unknown };
  if (typeof v.taskId !== 'string' || typeof v.thread !== 'object' || v.thread === null) return false;
  const t = v.thread as { channel?: unknown; threadTs?: unknown };
  return typeof t.channel === 'string' && typeof t.threadTs === 'string';
}

/** Reads and removes the deferred-tasks file; a missing file is no jobs. A bad line is logged and skipped. */
export async function takeDeferredTasks(file: string, log: (line: string) => void): Promise<TaskJob[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const jobs: TaskJob[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = undefined;
    }
    if (!isJob(value)) {
      log(`dispatch: deferred task line ${index + 1} skipped — not a job: ${line.slice(0, 200)}`);
      return;
    }
    jobs.push({
      taskId: value.taskId,
      thread: { channel: value.thread.channel, threadTs: value.thread.threadTs },
      ...(value.options ? { options: value.options } : {}),
    });
  });
  await rm(file, { force: true });
  return jobs;
}
