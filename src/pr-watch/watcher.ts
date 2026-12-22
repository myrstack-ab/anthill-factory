/** PR watching (FAC-8, FACTORY_SPEC §15): starts a workflow for the factory's own open pull requests by their state. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PrReviewResult } from '../pr-review/gate.js';
import type { Channel } from '../channel/channel.js';
import type { PrWatchTrigger, ProjectConfig } from '../config.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import type { PullRequestStatus, WatchedPullRequest } from '../git/github.js';
import { startTask } from '../pipeline/thread.js';
import { isRunLive } from '../runs/diagnosis.js';
import { isStopped } from '../runs/stop.js';
import { parseTaskSource } from '../steps/file.js';
import { openPullRequestUrl } from '../steps/revision.js';
import type { TaskStore } from '../tasks/store.js';
import { readOrder, writeOrder } from '../work/order.js';
import { createWorkDir } from '../work/workdir.js';
import type { Timers } from '../watch/supervisor.js';

export type PrState = PrWatchTrigger | 'none';

/** The state of a pull request. Pure; the first matching rule wins. */
export function classifyPullRequest(pr: PullRequestStatus): PrState {
  if (pr.draft || pr.state.toUpperCase() !== 'OPEN') return 'none';
  if (pr.conflicts === true) return 'conflict';
  if (pr.checks.failing.length > 0) return 'checks-failed';
  if (pr.conflicts === false && pr.checks.pending.length === 0) return 'green';
  return 'none';
}

/** True for a merged pull request (FAC-50). */
export function isMergedPullRequest(pr: Pick<PullRequestStatus, 'state'>): boolean {
  return pr.state.toUpperCase() === 'MERGED';
}

/** The task id of a factory branch `factory/<PREFIX>-<n>-…`, or undefined. */
export function factoryTaskOf(pr: Pick<WatchedPullRequest, 'branch' | 'crossRepository'>, prefix: string): string | undefined {
  if (pr.crossRepository) return undefined;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^factory/(${escaped}-\\d+)-`).exec(pr.branch)?.[1];
}

interface TriggerCount {
  count: number;
  lastHead: string;
  capped?: boolean;
}
interface Counters {
  url: string;
  triggers: Partial<Record<PrWatchTrigger, TriggerCount>>;
}

const counterFile = (home: string, taskId: string): string => join(home, 'work', taskId, 'pr-watch.json');

async function readCounters(home: string, taskId: string, url: string): Promise<Counters> {
  try {
    const data = JSON.parse(await readFile(counterFile(home, taskId), 'utf8')) as Counters;
    if (data.url === url && typeof data.triggers === 'object' && data.triggers !== null) return data;
  } catch {
    // none yet, or unreadable: start at zero
  }
  return { url, triggers: {} };
}

async function writeCounters(home: string, taskId: string, counters: Counters): Promise<void> {
  const file = counterFile(home, taskId);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(counters, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export interface PrWatcherDeps {
  project: ProjectConfig;
  home: string;
  taskPrefix: string;
  tasks: TaskStore;
  channel: Pick<Channel, 'post' | 'setStatus'>;
  listPullRequests: (repo: string) => Promise<WatchedPullRequest[]>;
  /** Recently merged pull requests (FAC-50). */
  listMergedPullRequests: (repo: string) => Promise<WatchedPullRequest[]>;
  dispatch: (job: TaskJob) => SubmitOutcome;
  /** The PR review gate (FAC-32), for the `pr-review` workflow. */
  review?: (pr: WatchedPullRequest) => Promise<PrReviewResult>;
  dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
  log: (text: string) => void;
}

export interface PrWatchResult {
  started: string[];
  skipped: number;
  errors: string[];
  /** Task ids marked done because their pull request was merged (FAC-50). */
  done: string[];
}

export interface PrWatcher {
  poll(): Promise<PrWatchResult>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function requestText(trigger: PrWatchTrigger, pr: WatchedPullRequest): string {
  if (trigger === 'conflict') return `The pull request ${pr.url} conflicts with its base branch. Resolve the conflict.`;
  return `The pull request ${pr.url} has failing checks: ${pr.checks.failing.join(', ')}. Make them pass.`;
}

export function createPrWatcher(deps: PrWatcherDeps): PrWatcher {
  const { project, tasks, channel, home, log } = deps;
  return {
    async poll() {
      const result: PrWatchResult = { started: [], skipped: 0, errors: [], done: [] };
      const settings = project.prWatch;
      if (settings === undefined) return result;
      let prs: WatchedPullRequest[] = [];
      try {
        prs = await deps.listPullRequests(project.repo);
      } catch (err) {
        result.errors.push(`list: ${errorText(err)}`);
        log(`PR watch of ${project.repo}: ${errorText(err)}`);
      }
      for (const pr of prs) {
        try {
          if (await handle(pr, settings.triggers, result)) continue;
          result.skipped += 1;
        } catch (err) {
          result.errors.push(`${pr.url}: ${errorText(err)}`);
          log(`PR watch ${pr.url}: ${errorText(err)}`);
        }
      }
      let merged: WatchedPullRequest[] = [];
      try {
        merged = await deps.listMergedPullRequests(project.repo);
      } catch (err) {
        result.errors.push(`list merged: ${errorText(err)}`);
        log(`PR watch of ${project.repo} (merged): ${errorText(err)}`);
      }
      for (const pr of merged) {
        try {
          await handleMerged(pr, result);
        } catch (err) {
          result.errors.push(`${pr.url}: ${errorText(err)}`);
          log(`PR watch ${pr.url}: ${errorText(err)}`);
        }
      }
      return result;
    },
  };

  /** FAC-50: a merged pull request closes its own task that is in validation. True when the task was marked done. */
  async function handleMerged(pr: WatchedPullRequest, result: PrWatchResult): Promise<boolean> {
    const id = factoryTaskOf(pr, deps.taskPrefix);
    if (id === undefined) return false;
    if (!isMergedPullRequest(pr)) return false;
    let task;
    try {
      task = await tasks.read(id);
    } catch {
      return false;
    }
    if (task.project !== project.name) return false;
    if (task.status !== 'validation') return false;
    if ((await openPullRequestUrl(home, id)) !== pr.url) return false;
    if (await isRunLive(home, id)) return false;
    await tasks.update(id, { status: 'done' });
    await tasks.appendLog(id, `pr-watch: pull request ${pr.url} was merged — status done`);
    result.done.push(id);
    const thread = parseTaskSource(task.source)?.thread;
    if (thread !== undefined) {
      try {
        await channel.setStatus?.(thread, 'shipped');
      } catch (err) {
        log(`PR watch ${pr.url}: status reaction — ${errorText(err)}`);
      }
      await channel.post(thread, `*${id}: pull request ${pr.url} was merged; the task is done.*`);
    }
    return true;
  }

  /** True when a workflow was started. */
  async function handle(
    pr: WatchedPullRequest,
    triggers: NonNullable<ProjectConfig['prWatch']>['triggers'],
    result: PrWatchResult,
  ): Promise<boolean> {
    // Factory-only: the branch, the task in this project, the task's own pull request, a Slack thread.
    const id = factoryTaskOf(pr, deps.taskPrefix);
    if (id === undefined) return false;
    const state = classifyPullRequest(pr);
    if (state === 'none') return false;
    const setting = triggers[state];
    if (setting === undefined) return false;
    let task;
    try {
      task = await tasks.read(id);
    } catch {
      return false;
    }
    if (task.project !== project.name) return false;
    if ((await openPullRequestUrl(home, id)) !== pr.url) return false;
    const thread = parseTaskSource(task.source)?.thread;
    if (thread === undefined) return false;
    // Run state: only a task waiting on its pull request, with no live run and no stop.
    if (task.status !== 'validation' || task.auto !== true) return false;
    if (isStopped(home, id) || (await isRunLive(home, id))) return false;

    const counters = await readCounters(home, id, pr.url);
    const entry = counters.triggers[state] ?? { count: 0, lastHead: '' };
    if (entry.lastHead === pr.headSha) return false;
    if (entry.count >= setting.maxInvocations) {
      if (entry.capped !== true) {
        counters.triggers[state] = { ...entry, capped: true };
        await writeCounters(home, id, counters);
        const line = `PR watch: ${state} reached its cap of ${setting.maxInvocations} on ${pr.url}; not starting it again`;
        await tasks.appendLog(id, line);
        await channel.post(thread, `*${id}: ${line}.*`);
      }
      return false;
    }
    const count = entry.count + 1;
    counters.triggers[state] = { count, lastHead: pr.headSha };
    await writeCounters(home, id, counters);
    const label = `${state} on ${pr.url} (${count}/${setting.maxInvocations})`;

    if (setting.workflow === 'pr-review') {
      if (deps.review === undefined) throw new Error('no PR review gate wired');
      const review = await deps.review(pr);
      const why = review.reasons.join('; ');
      await tasks.appendLog(id, `pr-watch: ${label} — pr-review ${review.outcome}: ${why}`);
      let text: string;
      if (review.outcome === 'merged') {
        text = `${id}: pull request ${pr.url} passed the auto-merge gate (${why}) and was merged.`;
      } else if (review.outcome === 'failed') {
        text = `${id}: auto-merge of ${pr.url} failed — ${why}.`;
      } else {
        text = `${id}: pull request ${pr.url} is green — checks pass and it has no conflicts; it can be merged. Not auto-merged: ${why}.`;
        if (setting.instructions !== undefined) text = `${text}\n\n${setting.instructions}`;
      }
      await channel.post(thread, text);
      result.started.push(id);
      return true;
    }

    if (setting.workflow === 'notify') {
      await tasks.appendLog(id, `pr-watch: ${label} — notified`);
      const text =
        state === 'green'
          ? `${id}: pull request ${pr.url} is green — checks pass and it has no conflicts; it can be merged.`
          : `${id}: pull request ${pr.url} is ${state === 'conflict' ? 'in conflict with its base branch' : `failing checks: ${pr.checks.failing.join(', ')}`}.`;
      await channel.post(thread, setting.instructions === undefined ? text : `${text}\n\n${setting.instructions}`);
      result.started.push(id);
      return true;
    }

    const work = createWorkDir(home, id);
    const standing = await readOrder(work);
    await tasks.update(id, { flow: 'revision' });
    await writeOrder(work, {
      from: 'pr-checkout',
      requestedBy: 'pr-watch',
      request: requestText(state, pr),
      ...(setting.instructions !== undefined ? { guidance: setting.instructions } : {}),
      ...(standing?.overrides !== undefined ? { overrides: standing.overrides } : {}),
    });
    await tasks.appendLog(id, `pr-watch: ${label} — run from pr-checkout`);
    await channel.post(thread, `*${id}: pull request ${pr.url} — ${state}; starting a revision (${count}/${setting.maxInvocations}).*`);
    const started = await startTask(
      { dispatch: deps.dispatch, dispatchState: deps.dispatchState, tasks, channel },
      { taskId: id, thread, options: { startAt: 'pr-checkout' } },
    );
    result.errors.push(...started.errors);
    result.started.push(id);
    return true;
  }
}

export interface PrWatching {
  stop(): Promise<void>;
}

/** Polls now and then `intervalMs` after each poll ends; polls never overlap. */
export function startPrWatching(
  watcher: { poll(): Promise<unknown> },
  intervalMs: number,
  timers: Timers,
  log: (text: string) => void,
): PrWatching {
  let stopped = false;
  let timer: unknown;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = (): void => {
    timer = undefined;
    if (stopped) return;
    inFlight = watcher
      .poll()
      .then(
        () => undefined,
        (err: unknown) => log(`PR watch poll failed — ${errorText(err)}`),
      )
      .finally(() => {
        if (!stopped) timer = timers.setTimeout(tick, intervalMs);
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
