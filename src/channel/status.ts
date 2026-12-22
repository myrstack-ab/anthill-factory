import type { RunEnding, TaskStatus } from '../types.js';

/** The reaction that stays on a thread's top-level message in every state: the factory is involved. */
export const PRESENCE_REACTION = 'ant';

/** The reaction the harness puts on a user's message in an interactive session while the reply is pending. */
export const THINKING_REACTION = 'brain';

/** The status reactions: exactly one of them is shown beside the presence reaction. */
export const STATUS_REACTIONS = {
  reported: 'mailbox',
  working: 'wrench',
  waiting: 'question',
  verifying: 'mag',
  failed: 'bug',
  rejected: 'x',
  done: 'white_check_mark',
  /** PR-Watch concluded the task because its pull request was merged. */
  shipped: 'rocket',
  /** An interactive session is open on the thread; the harness swaps it for `done` when the session ends. */
  conversing: 'speech_balloon',
} as const;

export type StatusReaction = keyof typeof STATUS_REACTIONS;

/** The reaction for a stored task status. */
export function taskStatusReaction(status: TaskStatus): StatusReaction {
  switch (status) {
    case 'new':
    case 'triaged':
      return 'reported';
    case 'in-progress':
      return 'working';
    case 'waiting':
      return 'waiting';
    case 'validation':
      return 'verifying';
    case 'blocked':
      return 'failed';
    case 'discarded':
      return 'rejected';
    case 'done':
      return 'done';
  }
}

/** The reaction for a task run's ending and the status the exit routine set. A stop on request is a rejection. */
export function runEndingReaction(ending: RunEnding, status: TaskStatus): StatusReaction {
  if (ending.kind === 'stopped' && ending.status === 'waiting') return taskStatusReaction('waiting');
  if (ending.kind === 'stopped' && status === 'blocked') return 'rejected';
  return taskStatusReaction(status);
}
