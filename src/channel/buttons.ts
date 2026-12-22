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

export const TASK_SUSPEND = 'factory.task.suspend';
export const TASK_REMOVE = 'factory.task.remove';
export const TASK_OK = 'factory.task.ok';

/** The Suspend, Remove and OK buttons of the prompt posted for every filed task (FAC-54); the value names the task. */
export function filedButtons(taskId: string): Button[] {
  const value = JSON.stringify({ task: taskId });
  return [
    { actionId: TASK_SUSPEND, label: 'Suspend', value },
    { actionId: TASK_REMOVE, label: 'Remove', value, style: 'danger' },
    { actionId: TASK_OK, label: 'OK', value, style: 'primary' },
  ];
}

export function parseTaskValue(value: string): { task: string } | undefined {
  try {
    const v = JSON.parse(value) as { task?: unknown };
    return typeof v.task === 'string' ? { task: v.task } : undefined;
  } catch {
    return undefined;
  }
}
