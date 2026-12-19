import type { Button } from './channel.js';

export const PLAN_GO = 'factory.plan.go';
export const PLAN_ABANDON = 'factory.plan.abandon';
export const SHUTDOWN_CONFIRM = 'factory.shutdown.confirm';
export const SHUTDOWN_CANCEL = 'factory.shutdown.cancel';

/** The Go and Abandon buttons of a plan sign-off; the value names the task and the spec message the gate waits on. */
export function planButtons(taskId: string, postedAt: string): Button[] {
  const value = JSON.stringify({ task: taskId, postedAt });
  return [
    { actionId: PLAN_GO, label: 'Go', value, style: 'primary' },
    { actionId: PLAN_ABANDON, label: 'Abandon', value, style: 'danger' },
  ];
}

export function parsePlanValue(value: string): { task: string; postedAt: string } | undefined {
  try {
    const v = JSON.parse(value) as { task?: unknown; postedAt?: unknown };
    return typeof v.task === 'string' && typeof v.postedAt === 'string' ? { task: v.task, postedAt: v.postedAt } : undefined;
  } catch {
    return undefined;
  }
}

export function shutdownButtons(): Button[] {
  return [
    { actionId: SHUTDOWN_CONFIRM, label: 'Confirm shutdown', style: 'danger' },
    { actionId: SHUTDOWN_CANCEL, label: 'Cancel' },
  ];
}
