import { taskKeysIn } from '../steps/mention.js';
import type { ExistingTask } from '../steps/extract.js';
import type { Task } from '../types.js';

/** Slack ts of message permalinks in the text: `/archives/<C>/p<10 digits><6 digits>` → `<s>.<us>` (FAC-30). */
export function permalinkTs(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\/archives\/[A-Za-z0-9]+\/p(\d{10})(\d{6})(?!\d)/g)) {
    const ts = `${match[1]}.${match[2]}`;
    if (!found.includes(ts)) found.push(ts);
  }
  return found;
}

/**
 * The tasks a message names (FAC-30): task keys in the text, and the thread tasks whose waiting
 * message (`waitingSince`) the text links to. Keys of thread tasks come back as the task's own id.
 */
export function namedTasks(text: string, prefix: string, thread: readonly Pick<ExistingTask, 'id' | 'waitingSince'>[]): string[] {
  const named: string[] = [];
  const add = (id: string): void => {
    if (!named.includes(id)) named.push(id);
  };
  for (const key of taskKeysIn(text, prefix)) add(thread.find((t) => t.id.toUpperCase() === key)?.id ?? key);
  for (const ts of permalinkTs(text)) {
    for (const task of thread) if (task.waitingSince === ts) add(task.id);
  }
  return named;
}

/** Tasks waiting for a person's answer: `waiting`, or `triaged` with `auto: false`. */
export function awaitingAnswer<T extends Pick<ExistingTask, 'status' | 'auto'>>(tasks: readonly T[]): T[] {
  return tasks.filter((t) => t.status === 'waiting' || (t.status === 'triaged' && t.auto === false));
}

/** Ids in `after` whose task is not `done` or `discarded` (a missing id counts as unmet). */
export function unmetAfter(task: Pick<Task, 'after'>, byId: ReadonlyMap<string, Pick<Task, 'status'>>): string[] {
  return (task.after ?? []).filter((id) => {
    const status = byId.get(id)?.status;
    return status !== 'done' && status !== 'discarded';
  });
}

/** The reply when several tasks wait and the mention names none of them. */
export function whichTaskMessage(pending: readonly Pick<ExistingTask, 'id' | 'title' | 'waitingFor'>[], prefix: string): string {
  const lines = pending.map((t) => `- ${t.id}: ${t.title} — ${t.waitingFor === undefined ? 'waiting for an answer' : `waiting for ${t.waitingFor}`}`);
  const example = pending[0]?.id ?? `${prefix}-1`;
  return [
    'Several tasks in this thread are waiting for an answer, so I did not apply this message to any of them:',
    ...lines,
    `Mention me with the task id to answer one, e.g. *go ${example}*.`,
  ].join('\n');
}

/** The reply for a task that is held back because a task it comes after is unfinished. */
export function heldMessage(taskId: string, unmet: readonly { id: string; status: string }[]): string {
  const list = unmet.map((u) => `${u.id} (${u.status})`).join(', ');
  const first = unmet[0]?.id ?? 'its prerequisite';
  return `*${taskId} waits for ${list}. Mention me with go ${taskId} to start it anyway, or again once ${first} is done.*`;
}
