import { z } from 'zod';
import type { ThreadMessage } from '../channel/channel.js';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { REQUEST_TYPES } from '../types.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { existingTasksOf } from './extract.js';
import type { ThreadArtifact } from './read-thread.js';

export const classifySchema = z.object({
  type: z.enum(REQUEST_TYPES),
  reason: z.string(),
});

/** The `classify` artifact. */
export interface ClassifyArtifact {
  type: (typeof REQUEST_TYPES)[number];
  reason: string;
  /** The task keys the triggering message names. */
  keys: string[];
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
 * The `classify` step: finds the task keys in the mention that triggered the run. With none the
 * request is a `change` and no agent is called; with some, an agent without tools decides between
 * `change` and `controller`. Sets `ctx.requestType`.
 */
export const classifyStep: Step = {
  name: 'classify',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    const message = triggerMessage(thread.messages, ctx.mentionTs);
    const keys = message === undefined ? [] : taskKeysIn(message.text, ctx.factory.taskPrefix);
    if (message === undefined || keys.length === 0) {
      ctx.requestType = 'change';
      const artifact: ClassifyArtifact = { type: 'change', reason: 'no task key in the message', keys };
      await ctx.run.write('classify', artifact);
      return { kind: 'continue' };
    }

    const existing = await existingTasksOf(ctx.factory.home, ctx.tasks, ctx.thread);
    const called = await callAgent(ctx, {
      step: 'classify',
      access: 'none',
      schema: classifySchema,
      vars: {
        ...projectVars(ctx.project),
        message: dataBlock('message', JSON.stringify(message, null, 2)),
        keys: keys.join(', '),
        tasks: dataBlock('tasks', JSON.stringify(existing, null, 2)),
      },
    });
    if (!called.ok) return called.result;

    ctx.requestType = called.output.type;
    const artifact: ClassifyArtifact = { type: called.output.type, reason: called.output.reason, keys };
    await ctx.run.write('classify', artifact);
    return { kind: 'continue' };
  },
};
