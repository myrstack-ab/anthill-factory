/** The scheduler of scheduled jobs (FAC-71, spec §17): a tick every minute, one run at a time. */
import type { Timers } from '../watch/supervisor.js';
import type { JobDefinition } from './job.js';
import { nextRun } from './schedule.js';

export const SCHEDULER_TICK_MS = 60_000;

export interface JobSchedulerOptions {
  jobs: JobDefinition[];
  timers: Timers;
  now: () => Date;
  /** Runs one job to its end. */
  run: (job: JobDefinition) => Promise<void>;
  /** Takes the resume orders of halted runs and runs them to their end. */
  resumeDue: () => Promise<void>;
  log: (line: string) => void;
}

/**
 * Ticks now and then every minute after the tick ends. A tick queues the due jobs (a job still
 * queued or running is skipped), picks up resume orders, then drains the queue one run at a time.
 * Missed times while the factory is down are not caught up.
 */
export function startJobScheduler(options: JobSchedulerOptions): { stop(): Promise<void> } {
  const { timers, log } = options;
  const next = new Map<JobDefinition, Date>();
  for (const job of options.jobs) next.set(job, nextRun(job.schedule, options.now()));
  const pending = new Set<JobDefinition>();
  let stopped = false;
  let timer: unknown;
  let inFlight: Promise<void> = Promise.resolve();

  const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  async function tickOnce(): Promise<void> {
    const now = options.now();
    for (const job of options.jobs) {
      if (next.get(job)! > now) continue;
      next.set(job, nextRun(job.schedule, now));
      if (pending.has(job)) {
        log(`job ${job.project}/${job.name}: still queued or running, this time is skipped`);
        continue;
      }
      pending.add(job);
    }
    try {
      await options.resumeDue();
    } catch (err) {
      log(`job resume failed — ${errorText(err)}`);
    }
    for (const job of [...pending]) {
      if (stopped) break;
      try {
        await options.run(job);
      } catch (err) {
        log(`job ${job.project}/${job.name} failed — ${errorText(err)}`);
      }
      pending.delete(job);
    }
  }

  const tick = (): void => {
    timer = undefined;
    if (stopped) return;
    inFlight = tickOnce()
      .catch((err: unknown) => log(`job scheduler tick failed — ${errorText(err)}`))
      .finally(() => {
        if (!stopped) timer = timers.setTimeout(tick, SCHEDULER_TICK_MS);
      });
  };
  tick();
  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      timer = undefined;
      await inFlight;
    },
  };
}
