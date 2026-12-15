import type { RunContext, Step, StepResult } from '../types.js';
import type { RequestsArtifact } from './extract.js';

/** The `filed` artifact: the ids of the tasks created, and the requests skipped because their source already had a task. */
export interface FiledArtifact {
  taskIds: string[];
  skipped: { source: string; taskId: string; title: string }[];
}

export const NO_NEW_REQUESTS = 'no new requests';

/** A task's `source` for a message of a thread: `slack:<channel>/<thread-ts>/<message-ts>`. */
export function taskSource(thread: { channel: string; threadTs: string }, messageTs: string): string {
  return `slack:${thread.channel}/${thread.threadTs}/${messageTs}`;
}

/**
 * The `file` step: writes one task (`status: new`) per request whose source
 * had no task when the step started. Several requests from one message share
 * a source and are all filed in the run that first sees that message.
 */
export const fileStep: Step = {
  name: 'file',
  async run(ctx: RunContext): Promise<StepResult> {
    const { requests } = await ctx.run.read<RequestsArtifact>('requests');

    const existing = new Map<string, string>();
    for (const task of await ctx.tasks.list()) {
      if (!existing.has(task.source)) existing.set(task.source, task.id);
    }

    const artifact: FiledArtifact = { taskIds: [], skipped: [] };
    for (const request of requests) {
      const source = taskSource(ctx.thread, request.sourceTs);
      const taskId = existing.get(source);
      if (taskId !== undefined) {
        artifact.skipped.push({ source, taskId, title: request.title });
        continue;
      }
      const task = await ctx.tasks.create({
        title: request.title,
        type: request.type,
        project: ctx.project.name,
        source,
        description: request.description,
      });
      await ctx.tasks.appendLog(task.id, 'filed by extract');
      artifact.taskIds.push(task.id);
    }

    await ctx.run.write('filed', artifact);
    if (artifact.taskIds.length === 0) return { kind: 'stop', reason: NO_NEW_REQUESTS };
    return { kind: 'continue' };
  },
};
