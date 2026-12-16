/** Reads the tasks and runs directories and classifies every task for the dashboard. It never writes. */
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FactoryConfig } from '../config.js';
import { slackThreadLink } from '../report.js';
import { isRunLive, lastRefusal, lastRunOf } from '../runs/diagnosis.js';
import type { LastRun } from '../runs/diagnosis.js';
import { openRunDir } from '../runs/rundir.js';
import type { TimelineEntry } from '../runs/rundir.js';
import { createTaskStore } from '../tasks/store.js';
import type { Task } from '../types.js';
import { DEFAULT_FLOW, FLOWS } from '../types.js';
import type { Overview, TaskOverview } from './api.js';

const RETRY = (id: string): string => `mention the bot: "try ${id} again"`;

async function latestTimeline(home: string, id: string): Promise<TimelineEntry[]> {
  const base = join(home, 'runs', id);
  if (!existsSync(base)) return [];
  const [n] = (await readdir(base)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a);
  if (n === undefined) return [];
  return (await openRunDir(join(base, String(n)))).timeline();
}

function lastLogTime(task: Task): number | undefined {
  const t = Date.parse(/^\S+/.exec(task.log.at(-1) ?? '')?.[0] ?? '');
  return Number.isNaN(t) ? undefined : t;
}

function updatedAt(task: Task, timeline: TimelineEntry[]): string | undefined {
  const last = timeline.at(-1);
  const end = last === undefined ? NaN : Date.parse(last.startedAt) + last.ms;
  const times = [lastLogTime(task), end].filter((t): t is number => t !== undefined && !Number.isNaN(t));
  return times.length === 0 ? undefined : new Date(Math.max(...times)).toISOString();
}

function currentStep(task: Task, timeline: TimelineEntry[]): string | undefined {
  const last = timeline.at(-1);
  if (last === undefined) return undefined;
  if (last.result.kind === 'rewind') return last.result.to;
  if (last.result.kind === 'continue') {
    const steps = FLOWS[task.flow ?? DEFAULT_FLOW];
    return steps[steps.indexOf(last.step) + 1];
  }
  return last.step;
}

function prUrl(task: Task): string | undefined {
  return /^https:\/\/\S+/.exec(task.evidence.trim())?.[0];
}

function reasonOf(ended: LastRun | undefined, refusal: string | undefined, task: Task): string {
  const candidates = [ended?.ended === 'crashed' ? undefined : ended?.reason, refusal, task.log.at(-1)];
  return candidates.find((c) => c !== undefined && c.trim() !== '') ?? 'no reason recorded';
}

function unreadable(id: string, home: string, err: unknown): TaskOverview {
  const message = err instanceof Error ? err.message : String(err);
  const file = join(home, 'tasks', `${id}.md`);
  return {
    id,
    title: id,
    state: 'unreadable',
    attention: { reason: message, action: `fix the file ${file.slice(home.length + 1)}` },
  };
}

async function classify(factory: Pick<FactoryConfig, 'home' | 'taskPrefix'>, id: string): Promise<TaskOverview> {
  const { home } = factory;
  let live: boolean;
  let last: LastRun | undefined;
  let timeline: TimelineEntry[];
  let task: Task;
  try {
    live = await isRunLive(home, id);
    last = await lastRunOf(home, id);
    timeline = await latestTimeline(home, id);
    task = await createTaskStore(home, factory.taskPrefix).read(id);
  } catch (err) {
    return unreadable(id, home, err);
  }
  const steps = FLOWS[task.flow ?? DEFAULT_FLOW];
  const thread = slackThreadLink(task.source);
  const base: TaskOverview = {
    id,
    title: task.title,
    project: task.project,
    type: task.type,
    state: 'queued',
    ...(last === undefined ? {} : { run: last.run }),
    ...(updatedAt(task, timeline) === undefined ? {} : { updatedAt: updatedAt(task, timeline)! }),
    ...(thread.startsWith('https://') ? { threadUrl: thread } : {}),
  };
  const pr = prUrl(task);
  const withStep = (step: string | undefined): Partial<TaskOverview> => {
    if (step === undefined) return {};
    const at = steps.indexOf(step);
    return { step, ...(at >= 0 ? { progress: { at: at + 1, of: steps.length } } : {}) };
  };
  const ended = withStep(last?.step);

  if (live) return { ...base, state: 'running', ...withStep(currentStep(task, timeline)) };
  if (task.status === 'done' || task.status === 'discarded' || task.status === 'validation') {
    const state = task.status === 'validation' ? 'pr-open' : task.status;
    return { ...base, state, ...ended, ...(pr === undefined ? {} : { prUrl: pr }) };
  }
  const flagged = (state: TaskOverview['state'], reason: string, action: string): TaskOverview => ({
    ...base,
    state,
    ...ended,
    attention: { reason, action },
  });
  if (last?.ended === 'crashed') return flagged('crashed', last.reason, RETRY(id));
  const refusal = await lastRefusal(home, id).catch(() => undefined);
  if (task.status === 'blocked') {
    const why = reasonOf(last, refusal, task);
    return flagged('blocked', last === undefined ? why : `stopped at ${last.step}: ${why}`, `fix the cause, then ${RETRY(id)}`);
  }
  if (task.status === 'waiting') {
    return flagged('waiting', reasonOf(last, refusal, task), 'answer in the thread: mention the bot with go, an option number, no-go or what to change');
  }
  if (task.status === 'triaged' && task.auto === false) {
    return flagged('refused', reasonOf(undefined, refusal, task), `answer it in the thread, or mention the bot: "force ${id}"`);
  }
  if (task.status === 'triaged' && last?.ended === 'completed') {
    return flagged('dry-run', 'the dry run finished without a pull request', 'run again with dry run off');
  }
  if (task.status === 'in-progress') {
    return flagged('inconsistent', 'the task says in-progress but no run is live or crashed', `set "status: blocked" in the task file, then ${RETRY(id)}`);
  }
  return base;
}

const time = (t: TaskOverview): number => Date.parse(t.updatedAt ?? '') || 0;

/** Reads every task and its latest run. A task that cannot be read is listed as `unreadable`. */
export async function readOverview(
  factory: Pick<FactoryConfig, 'home' | 'taskPrefix'>,
  now: () => Date = () => new Date(),
): Promise<Overview> {
  const dir = join(factory.home, 'tasks');
  const ids = existsSync(dir)
    ? (await readdir(dir)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3))
    : [];
  const tasks = await Promise.all(ids.map((id) => classify(factory, id)));
  const isCompleted = (t: TaskOverview): boolean => t.state === 'done' || t.state === 'discarded' || t.state === 'pr-open';
  const rank = (t: TaskOverview): number => (t.attention !== undefined ? 0 : t.state === 'running' ? 1 : 2);
  const ongoing = tasks
    .filter((t) => !isCompleted(t))
    .sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? time(a) - time(b) : time(b) - time(a)) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const completed = tasks.filter(isCompleted).sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { generatedAt: now().toISOString(), ongoing, completed };
}
