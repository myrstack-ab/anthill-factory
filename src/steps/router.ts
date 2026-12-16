import { z } from 'zod';
import type { ThreadMessage } from '../channel/channel.js';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { DEFAULT_REQUEST_TYPE, REQUEST_TYPES } from '../types.js';
import type { RequestType, RunContext, Step, StepResult } from '../types.js';
import { existingTasksOf } from './extract.js';
import type { ThreadArtifact } from './read-thread.js';

export const routerSchema = z.object({ type: z.enum(REQUEST_TYPES), reason: z.string() });

/** The `router` artifact: the chosen type, why, whether it is the fallback, and the cost. */
export interface RouterArtifact {
  type: RequestType;
  reason: string;
  fallback: boolean;
  costUsd: number;
}

/** The thread message with ts `mentionTs`, else the last message; undefined for an empty thread. */
export function triggerMessage(thread: readonly ThreadMessage[], mentionTs: string | undefined): ThreadMessage | undefined {
  return thread.find((m) => m.ts === mentionTs) ?? thread[thread.length - 1];
}

/** The task keys `<PREFIX>-<n>` in the text (case-insensitive, on word boundaries), upper-cased, unique, in order. */
export function taskKeysIn(text: string, prefix: string): string[] {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}-(\\d+)(?![A-Za-z0-9])`, 'gi');
  const keys: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const key = `${prefix.toUpperCase()}-${Number(match[1])}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/**
 * The `router` step (FACTORY_SPEC §4.2): a haiku agent without tools classifies the request as
 * `change`, `question` or `controller`. A failed or unusable answer falls back to `change`, and so
 * does `controller` when the triggering message names no task key (there is nothing to control).
 */
export const routerStep: Step = {
  name: 'router',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    let artifact: RouterArtifact;
    if (thread.messages.length === 0) {
      artifact = { type: DEFAULT_REQUEST_TYPE, reason: 'empty thread', fallback: false, costUsd: 0 };
    } else {
      const existing = await existingTasksOf(ctx.factory.home, ctx.tasks, ctx.thread);
      const mention =
        ctx.mentionTs !== undefined
          ? `The request was made by the message with ts ${ctx.mentionTs}, the one that mentioned the bot.`
          : 'No single message is marked: classify the thread as a whole.';
      const message = triggerMessage(thread.messages, ctx.mentionTs);
      const keys = message === undefined ? [] : taskKeysIn(message.text, ctx.factory.taskPrefix);
      const called = await callAgent(ctx, {
        step: 'router',
        access: 'none',
        schema: routerSchema,
        vars: {
          ...projectVars(ctx.project),
          thread: dataBlock('thread', JSON.stringify(thread.messages, null, 2)),
          tasks: dataBlock('tasks', JSON.stringify(existing, null, 2)),
          mention,
          keys: keys.length > 0 ? keys.join(', ') : '(none)',
        },
      });
      if (!called.ok) {
        const r = called.result;
        const cause = r.kind === 'abort' ? r.reason : 'router failed';
        artifact = { type: DEFAULT_REQUEST_TYPE, reason: cause, fallback: true, costUsd: 0 };
      } else {
        const parsed = routerSchema.safeParse(called.output);
        artifact = parsed.success
          ? { type: parsed.data.type, reason: parsed.data.reason, fallback: false, costUsd: called.costUsd }
          : { type: DEFAULT_REQUEST_TYPE, reason: 'invalid router output', fallback: true, costUsd: called.costUsd };
        if (artifact.type === 'controller' && keys.length === 0) {
          artifact = { type: DEFAULT_REQUEST_TYPE, reason: 'controller without a task key in the message', fallback: true, costUsd: called.costUsd };
        }
      }
    }
    ctx.requestType = artifact.type;
    await ctx.run.write('router', artifact);
    return { kind: 'continue' };
  },
};
