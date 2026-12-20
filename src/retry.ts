import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Channel, ThreadRef } from './channel/channel.js';
import type { FactoryConfig, ProjectConfig } from './config.js';
import { createTaskPipeline } from './pipeline/task.js';
import type { TaskRunResult } from './pipeline/task.js';
import { isStopped } from './runs/stop.js';
import { parseTaskSource } from './steps/file.js';
import { createTaskStore } from './tasks/store.js';
import type { TaskStore } from './tasks/store.js';
import type { AgentRunner } from './types.js';

/** The channel id in a task's `source` for threads run from a file. */
export const CONSOLE_CHANNEL_ID = 'console';

/** The statuses `factory retry` accepts. */
export const RETRY_STATUSES: readonly string[] = ['blocked', 'triaged', 'waiting'];

/**
 * What `factory retry` needs from outside. `project`, `channel` and `agents` are either the value
 * itself or a function that supplies it once the task is known.
 */
export interface RetryDeps {
  /** The factory config; `dryRun` already set as wanted. */
  factory: FactoryConfig;
  /** The config of the task's project, or a function from the project name (the task's `project`) to it. */
  project: ProjectConfig | ((name: string) => ProjectConfig | Promise<ProjectConfig>);
  /** The channel of the task's source thread, or a function that builds it for that thread and project. */
  channel: Channel | ((thread: ThreadRef, project: ProjectConfig) => Channel | Promise<Channel>);
  /** The agent runner, or a function that builds it for the project. */
  agents: AgentRunner | ((project: ProjectConfig) => AgentRunner);
  /** Clone source for the project when the factory has no clone yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
  /** Default: the store under `factory.home` with `factory.taskPrefix`. */
  tasks?: TaskStore;
}

/** How a `factory retry` went. */
export interface RetryResult {
  /** 0 the run finished (any ending); 1 harness error; 2 the retry was refused (`error` says why). */
  exitCode: 0 | 1 | 2;
  /** The command's stdout lines, in order: the task line, then detail and exit-routine lines. Empty when refused. */
  lines: string[];
  /** Why the retry was refused, when it was: `retry: …`. No run was started. */
  error?: string;
  /** The task run, when one was started. */
  run?: TaskRunResult;
}

/**
 * The stdout lines for one finished task run: `<ID>: <kind>[ at <step> — <reason>] [status <status>] <run dir>`,
 * then the ending's detail on a harness error, then one `<ID>: exit routine — <error>` line per exit-routine failure.
 */
export function taskSummaryLines(task: TaskRunResult): string[] {
  const e = task.ending;
  const lines = [
    `${task.taskId}: ${e.kind}${e.kind === 'completed' ? '' : ` at ${e.step} — ${e.reason}`} [status ${task.status}] ${task.runDir ?? ''}`.trimEnd(),
  ];
  if (task.harnessError && e.detail !== undefined) lines.push(e.detail);
  for (const error of task.exitErrors) lines.push(`${task.taskId}: exit routine — ${error}`);
  return lines;
}

/**
 * `factory retry <task-id>`: a new run of the task pipeline for one task whose status is `blocked`,
 * `triaged` or `waiting` (spec §4.3), posting to the task's source thread. A `waiting` task's run
 * starts at the step it suspended at (ROUTE_SPEC §7).
 *
 * A task that does not exist, has another status or has no source thread is refused: exit code 2
 * and `error`, nothing run. `judge` reads the source thread from the channel; for a task whose
 * source channel is the console channel a thread that cannot be read is an empty thread.
 * An error thrown by a dependency function (a config error, a missing token) is not caught.
 */
export async function runRetry(taskId: string, deps: RetryDeps): Promise<RetryResult> {
  const { factory } = deps;
  const refused = (error: string): RetryResult => ({ exitCode: 2, lines: [], error });

  const tasks = deps.tasks ?? createTaskStore(factory.home, factory.taskPrefix);
  if (!existsSync(join(tasks.dir, `${taskId}.md`))) return refused(`retry: task not found: ${taskId}`);
  const task = await tasks.read(taskId);
  if (!RETRY_STATUSES.includes(task.status)) {
    return refused(`retry: ${task.id} has status ${task.status}; only a blocked, triaged or waiting task can be retried`);
  }
  if (isStopped(factory.home, task.id)) {
    return refused(`retry: ${task.id} was stopped by a controller request; resume it with a controller request`);
  }
  const source = parseTaskSource(task.source);
  if (source === undefined) return refused(`retry: ${task.id} has no source thread (source: ${task.source})`);

  const project = typeof deps.project === 'function' ? await deps.project(task.project) : deps.project;
  const given = typeof deps.channel === 'function' ? await deps.channel(source.thread, project) : deps.channel;
  const agents = typeof deps.agents === 'function' ? deps.agents(project) : deps.agents;

  // A thread run from a file may be gone by now: `judge` then gets an empty thread.
  const channel: Channel =
    source.thread.channel === CONSOLE_CHANNEL_ID
      ? {
          setStatus: (thread, status) => given.setStatus?.(thread, status) ?? Promise.resolve(),
          post: (thread, text, options) => given.post(thread, text, options),
          postFiles: (thread, text, files, options) => given.postFiles(thread, text, files, options),
          readThread: async (thread, options) => {
            try {
              return await given.readThread(thread, options);
            } catch {
              return [];
            }
          },
        }
      : given;

  const pipeline = createTaskPipeline({
    factory,
    project,
    channel,
    agents,
    tasks,
    ...(deps.remote !== undefined ? { remote: deps.remote } : {}),
  });
  const run = await pipeline.run(task.id, source.thread);
  return { exitCode: run.harnessError ? 1 : 0, lines: taskSummaryLines(run), run };
}
