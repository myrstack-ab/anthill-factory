import type { RunContext, Step, StepResult } from '../types.js';
import { isStopped } from '../runs/stop.js';
import type { RequestsArtifact } from './extract.js';

/**
 * The `filed` artifact: the ids of the tasks created, the requests skipped because their source
 * already had a task, and the ids of the thread's tasks that get a new run.
 */
export interface FiledArtifact {
  taskIds: string[];
  skipped: { source: string; taskId: string; title: string }[];
  /**
   * Tasks from this thread that were `blocked`, `waiting`, or `triaged` with `auto: no`, when the
   * step started, ordered by id number.
   */
  retry?: string[];
}

export const NO_NEW_REQUESTS = 'no new requests';

/** A task's `source` for a message of a thread: `slack:<channel>/<thread-ts>/<message-ts>`. */
export function taskSource(thread: { channel: string; threadTs: string }, messageTs: string): string {
  return `slack:${thread.channel}/${thread.threadTs}/${messageTs}`;
}

/** The thread and message of a task's `source`, or undefined when the text is not a source. */
export function parseTaskSource(
  source: string,
): { thread: { channel: string; threadTs: string }; messageTs: string } | undefined {
  const match = /^slack:([^/]+)\/([^/]+)\/([^/]+)$/.exec(source);
  if (match === null) return undefined;
  return { thread: { channel: match[1]!, threadTs: match[2]! }, messageTs: match[3]! };
}

/** The ids of the tasks from `thread` whose status is `blocked`, in the order of `tasks`. */
export function blockedTasksOf(
  tasks: readonly { id: string; status: string; source: string }[],
  thread: { channel: string; threadTs: string },
): string[] {
  return tasks
    .filter((task) => {
      const from = parseTaskSource(task.source)?.thread;
      return task.status === 'blocked' && from?.channel === thread.channel && from.threadTs === thread.threadTs;
    })
    .map((task) => task.id);
}

/**
 * The ids of the tasks from `thread` that a later mention starts again (spec §3): status `blocked`
 * or `waiting`, or `triaged` with `auto: no`. In the order of `tasks`. `skip` leaves a task out
 * (a task a controller request stopped stays blocked, FAC-28).
 */
export function rerunTasksOf(
  tasks: readonly { id: string; status: string; auto?: boolean; source: string }[],
  thread: { channel: string; threadTs: string },
  skip: (id: string) => boolean = () => false,
): string[] {
  return tasks
    .filter((task) => {
      if (skip(task.id)) return false;
      const from = parseTaskSource(task.source)?.thread;
      if (from?.channel !== thread.channel || from.threadTs !== thread.threadTs) return false;
      if (task.status === 'blocked' || task.status === 'waiting') return true;
      return task.status === 'triaged' && task.auto === false;
    })
    .map((task) => task.id);
}

/**
 * The `file` step: writes one task (`status: new`) per request whose source
 * had no task when the step started. Several requests from one message share
 * a source and are all filed in the run that first sees that message. The
 * thread's tasks that are `blocked`, `waiting`, or `triaged` with `auto: no`, are listed
 * for a new run (spec §3). With no task created and none to run again the
 * step stops (`no new requests`).
 */
export const fileStep: Step = {
  name: 'file',
  async run(ctx: RunContext): Promise<StepResult> {
    const { requests } = await ctx.run.read<RequestsArtifact>('requests');

    const existing = new Map<string, string>();
    const all = await ctx.tasks.list();
    for (const task of all) {
      if (!existing.has(task.source)) existing.set(task.source, task.id);
    }
    const retry = rerunTasksOf(all, ctx.thread, (id) => isStopped(ctx.factory.home, id));

    const artifact: FiledArtifact = { taskIds: [], skipped: [], retry };
    const idAt: string[] = [];
    for (const request of requests) {
      const source = taskSource(ctx.thread, request.sourceTs);
      const taskId = existing.get(source);
      if (taskId !== undefined) {
        artifact.skipped.push({ source, taskId, title: request.title });
        idAt.push(taskId);
        continue;
      }
      const after = (request.after ?? []).map((i) => idAt[i]).filter((id): id is string => id !== undefined);
      const task = await ctx.tasks.create({
        title: request.title,
        type: request.type,
        project: ctx.project.name,
        source,
        description: request.description,
        ...(after.length > 0 ? { after } : {}),
      });
      await ctx.tasks.appendLog(task.id, after.length > 0 ? `filed by extract; after ${after.join(', ')}` : 'filed by extract');
      artifact.taskIds.push(task.id);
      idAt.push(task.id);
    }

    await ctx.run.write('filed', artifact);
    if (artifact.taskIds.length === 0 && retry.length === 0) return { kind: 'stop', reason: NO_NEW_REQUESTS };
    return { kind: 'continue' };
  },
};
