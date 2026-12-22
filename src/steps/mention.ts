import { fromPeople } from '../channel/channel.js';
import type { ThreadMessage } from '../channel/channel.js';
import type { RunContext } from '../types.js';
import type { ControllerQuestion } from '../work/order.js';

/** The thread message with ts `mentionTs`, else the last message from a person (never a factory post); undefined for an empty thread. */
export function triggerMessage(thread: readonly ThreadMessage[], mentionTs: string | undefined): ThreadMessage | undefined {
  return thread.find((m) => m.ts === mentionTs) ?? fromPeople(thread).at(-1);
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
 * The tasks a controller request may act on: those the triggering message names, the thread's
 * other messages name, the open question is about, and those filed from the thread.
 */
export async function controllableKeys(
  ctx: RunContext,
  messages: readonly ThreadMessage[],
  trigger: ThreadMessage,
  asked: ControllerQuestion | undefined,
): Promise<string[]> {
  const prefix = ctx.factory.taskPrefix;
  return [
    ...new Set([
      ...taskKeysIn(trigger.text, prefix),
      ...messages.flatMap((m) => taskKeysIn(m.text, prefix)),
      ...(asked?.keys ?? []),
      ...(await ctx.tasks.listByThread(ctx.thread)).map((task) => task.id),
    ]),
  ];
}
