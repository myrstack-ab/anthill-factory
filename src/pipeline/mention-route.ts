import type { Channel } from '../channel/channel.js';
import type { Mention } from '../channel/slack.js';
import { applyControlFlags, CONTROL_FLAGS } from '../control-flags.js';
import type { FlagRegistry } from '../control-flags.js';
import type { TaskJob } from '../dispatch/dispatcher.js';
import type { TaskStore } from '../tasks/store.js';
import type { ThreadPipeline, ThreadRunOptions, ThreadRunResult } from './thread.js';

export interface MentionRouteDeps {
  channels: Record<string, string>;
  pipelines: ReadonlyMap<string, Pick<ThreadPipeline, 'run'>>;
  channel: Pick<Channel, 'post' | 'setStatus'>;
  registry?: FlagRegistry;
}

export type MentionRouteOutcome =
  | { kind: 'ran'; project: string; result: ThreadRunResult }
  | { kind: 'refused'; reason: string };

/** Applies the mention's control flags, then runs the pipeline of the resulting project. */
export async function routeMention(mention: Mention, deps: MentionRouteDeps, options: ThreadRunOptions): Promise<MentionRouteOutcome> {
  const applied = applyControlFlags(
    mention.flags ?? [],
    deps.registry ?? CONTROL_FLAGS,
    { project: deps.channels[mention.thread.channel] },
    { projects: new Set(deps.pipelines.keys()) },
  );
  if (applied.kind === 'refuse') {
    await deps.channel.post(mention.thread, applied.reason);
    await deps.channel.setStatus?.(mention.thread, 'failed');
    return { kind: 'refused', reason: applied.reason };
  }
  const project = applied.target.project;
  const pipeline = project === undefined ? undefined : deps.pipelines.get(project);
  if (project === undefined || pipeline === undefined) throw new Error(`no project for channel ${mention.thread.channel}`);
  const result = await pipeline.run(mention.thread, options);
  return { kind: 'ran', project, result };
}

/** The project a task job runs in: the one the task was filed under, else the thread's channel project. */
export async function projectForTask(
  job: TaskJob,
  deps: { channels: Record<string, string>; pipelines: ReadonlyMap<string, unknown>; tasks: Pick<TaskStore, 'read'> },
): Promise<string | undefined> {
  try {
    const task = await deps.tasks.read(job.taskId);
    if (deps.pipelines.has(task.project)) return task.project;
  } catch {
    // fall back to the channel's project
  }
  return deps.channels[job.thread.channel];
}
