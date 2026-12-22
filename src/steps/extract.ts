import { z } from 'zod';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import type { TaskStore } from '../tasks/store.js';
import { TASK_TYPES } from '../types.js';
import type { RunContext, Step, StepResult, TaskStatus } from '../types.js';
import { createWorkDir, readSuspended } from '../work/workdir.js';
import { parseTaskSource } from './file.js';
import type { ThreadArtifact } from './read-thread.js';

export const extractSchema = z.object({
  requests: z.array(
    z.object({
      sourceTs: z.string(),
      title: z.string(),
      type: z.enum(TASK_TYPES),
      description: z.string(),
      /** 0-based indexes of earlier requests in this output that must be finished first (FAC-30). */
      after: z.array(z.number().int().nonnegative()).optional(),
    }),
  ),
});
export type ExtractOutput = z.infer<typeof extractSchema>;
export type ExtractedRequest = ExtractOutput['requests'][number];

/**
 * The `requests` artifact: the requests found in the thread, and the
 * ones dropped because their `sourceTs` is not a message of the thread or
 * their title is empty.
 */
export interface RequestsArtifact {
  requests: ExtractedRequest[];
  dropped: ExtractedRequest[];
}

export const NOTHING_TO_ACT_ON = 'nothing to act on';

/** One task of the thread as `extract` sees it: what already exists, so answers to it are not filed again. */
export interface ExistingTask {
  id: string;
  title: string;
  status: TaskStatus;
  /** The `ts` of the thread message the task was filed from. */
  sourceTs: string;
  /** Present when `judge` decided it; `false` means the task waits for an answer in the thread. */
  auto?: boolean;
  /** For a `waiting` task: what it waits for (`suspended.json` `waitingFor`). */
  waitingFor?: string;
  /** For a `waiting` task: the Slack ts of the message it posted and waits for answers to (`suspended.json` `postedAt`). */
  waitingSince?: string;
}

/**
 * The thread's existing tasks, ordered by id number. A `waiting` task carries what it waits for and
 * since when, read from `<home>/work/<ID>/suspended.json`; an unreadable file leaves those fields out.
 */
export async function existingTasksOf(
  home: string,
  tasks: TaskStore,
  thread: { channel: string; threadTs: string },
): Promise<ExistingTask[]> {
  const result: ExistingTask[] = [];
  for (const task of await tasks.listByThread(thread)) {
    const entry: ExistingTask = {
      id: task.id,
      title: task.title,
      status: task.status,
      sourceTs: parseTaskSource(task.source)?.messageTs ?? '',
      ...(task.auto === undefined ? {} : { auto: task.auto }),
    };
    if (task.status === 'waiting') {
      const suspended = await readSuspended(createWorkDir(home, task.id)).catch(() => undefined);
      if (suspended !== undefined) {
        entry.waitingFor = suspended.waitingFor;
        if (suspended.postedAt !== undefined) entry.waitingSince = suspended.postedAt;
      }
    }
    result.push(entry);
  }
  return result;
}

/**
 * The `extract` step: an agent without tools lists the new requests (change requests and project questions) in the thread. It sees
 * the thread's existing tasks (`existingTasksOf`), so a message answering one of them is not listed.
 */
export const extractStep: Step = {
  name: 'extract',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    if (thread.messages.length === 0) {
      const artifact: RequestsArtifact = { requests: [], dropped: [] };
      await ctx.run.write('requests', artifact);
      return { kind: 'stop', reason: NOTHING_TO_ACT_ON };
    }

    const existing = await existingTasksOf(ctx.factory.home, ctx.tasks, ctx.thread);
    const called = await callAgent(ctx, {
      step: 'extract',
      access: 'none',
      schema: extractSchema,
      vars: {
        ...projectVars(ctx.project),
        thread: dataBlock('thread', JSON.stringify(thread.messages, null, 2)),
        tasks: dataBlock('tasks', JSON.stringify(existing, null, 2)),
      },
    });
    if (!called.ok) return called.result;

    // A controller-routed run (mention, no trigger rule) files only the triggering message's requests (FAC-53).
    const onlyMention = ctx.mentionTs !== undefined && ctx.workflow === undefined;
    const known = new Set(thread.messages.map((m) => m.ts));
    const requests: ExtractedRequest[] = [];
    const dropped: ExtractedRequest[] = [];
    // Position in the kept list of each output index; `after` keeps only earlier kept requests (no cycles).
    const keptAt = new Map<number, number>();
    called.output.requests.forEach((request, index) => {
      const sourceTs = request.sourceTs.trim();
      if (known.has(sourceTs) && request.title.trim() !== '' && (!onlyMention || sourceTs === ctx.mentionTs)) {
        const after = [...new Set((request.after ?? []).filter((i) => i < index).map((i) => keptAt.get(i)).filter((i): i is number => i !== undefined))];
        const { after: _unused, ...rest } = request;
        keptAt.set(index, requests.length);
        requests.push({ ...rest, sourceTs, ...(after.length > 0 ? { after } : {}) });
      } else dropped.push(request);
    });

    const artifact: RequestsArtifact = { requests, dropped };
    await ctx.run.write('requests', artifact);
    if (requests.length === 0) return { kind: 'stop', reason: NOTHING_TO_ACT_ON };
    return { kind: 'continue' };
  },
};
