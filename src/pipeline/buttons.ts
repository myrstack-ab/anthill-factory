import { PLAN_ABANDON, PLAN_GO, SHUTDOWN_CANCEL, SHUTDOWN_CONFIRM, TASK_OK, TASK_REMOVE, TASK_SUSPEND, parsePlanValue } from '../channel/buttons.js';
import type { ButtonClick } from '../channel/slack.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import { requesterOf, writeSignOffClick } from '../steps/sign-off.js';
import { clearShutdown, readShutdown } from '../work/order.js';
import { createWorkDir, readSuspended } from '../work/workdir.js';
import { handleFiledClick } from './filed-prompt.js';
import { fullMessage } from './thread.js';
import { SHUTDOWN_MESSAGE } from './shutdown.js';
import { tasksOf } from './task.js';
import type { PipelineDeps, TaskPipeline } from './task.js';

export type ButtonOutcome = 'applied' | 'ignored' | 'stale';

export interface ButtonOptions {
  /** Hands the task run to the dispatcher; absent: the run is awaited with `taskPipeline`. */
  dispatch?: (job: TaskJob) => SubmitOutcome;
  dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
  /** The task pipeline to run inline when there is no `dispatch`. */
  taskPipeline?: TaskPipeline;
  /** Drops a queued or waiting dispatcher job of a task; true when there was one. */
  cancel?: (taskId: string) => boolean;
}

const mention = (user: string): string => `<@${user}>`;

/**
 * Plain code for a button click (no agent). `applied`: the click did its work; `ignored`: someone
 * else clicked, nothing changed; `stale`: the question was already answered (the message says so).
 */
export async function handleButton(deps: PipelineDeps, click: ButtonClick, options: ButtonOptions = {}): Promise<ButtonOutcome> {
  const update = async (text: string, opts?: { mentions?: readonly string[] }): Promise<void> => {
    await deps.channel.update?.(click.thread, click.messageTs, text, opts);
  };
  const home = deps.factory.home;

  if (click.actionId === PLAN_GO || click.actionId === PLAN_ABANDON) {
    const value = parsePlanValue(click.value);
    if (value === undefined) return 'stale';
    const tasks = tasksOf(deps);
    const task = await tasks.read(value.task).catch(() => undefined);
    const work = createWorkDir(home, value.task);
    const suspended = task?.status === 'waiting' ? await readSuspended(work) : undefined;
    const fresh = task !== undefined && (suspended?.step === 'plan-sign-off' || suspended?.step === 'intent-sign-off') && suspended.postedAt === value.postedAt && !(await clickPending(work.path));
    if (!fresh) {
      await update(`${value.task}: this sign-off is already answered.`);
      return 'stale';
    }
    const requester = requesterOf(await deps.channel.readThread(click.thread), task.source);
    if (requester !== undefined && requester !== click.user) return 'ignored';
    const go = click.actionId === PLAN_GO;
    await writeSignOffClick(work, {
      step: suspended.step,
      postedAt: value.postedAt,
      decision: go ? 'approve' : 'reject',
      by: click.user,
      at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });
    await update(`${task.id}: ${go ? 'Go — approved' : 'Abandon — closed'} by ${mention(click.user)}`);
    await startTask(deps, task.id, click, options);
    return 'applied';
  }

  if (click.actionId === TASK_SUSPEND || click.actionId === TASK_REMOVE || click.actionId === TASK_OK) {
    return handleFiledClick({ home, tasks: tasksOf(deps), channel: deps.channel, ...(options.cancel !== undefined ? { cancel: options.cancel } : {}) }, click);
  }

  if (click.actionId === SHUTDOWN_CONFIRM || click.actionId === SHUTDOWN_CANCEL) {
    const pending = await readShutdown(home, click.thread);
    if (pending === undefined) {
      await update('No shutdown is pending.');
      return 'stale';
    }
    if (click.user !== pending.requestedBy) return 'ignored';
    await clearShutdown(home, click.thread);
    if (click.actionId === SHUTDOWN_CANCEL || deps.shutdown === undefined) {
      await update(`Shutdown cancelled by ${mention(click.user)}.`);
      return 'applied';
    }
    await update(`Shutdown confirmed by ${mention(click.user)}.`);
    const errors: string[] = [];
    try {
      await deps.channel.post(click.thread, SHUTDOWN_MESSAGE);
    } catch (err) {
      errors.push(`post to thread: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await deps.shutdown();
    } catch (err) {
      errors.push(`shutdown: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (errors.length > 0) throw new Error(errors.join('; '));
    return 'applied';
  }
  return 'ignored';
}

async function clickPending(workPath: string): Promise<boolean> {
  const { access } = await import('node:fs/promises');
  const { join } = await import('node:path');
  return access(join(workPath, 'signoff-click.json')).then(() => true, () => false);
}

/** Starts the task's run: dispatched when there is a dispatcher (a `full` outcome blocks the task), else awaited inline. */
async function startTask(deps: PipelineDeps, taskId: string, click: ButtonClick, options: ButtonOptions): Promise<void> {
  if (options.dispatch === undefined) {
    await options.taskPipeline?.run(taskId, click.thread);
    return;
  }
  const outcome = options.dispatch({ taskId, thread: click.thread });
  if (outcome !== 'full') return;
  const state = options.dispatchState?.();
  const tasks = tasksOf(deps);
  await tasks.update(taskId, { status: 'blocked' });
  await tasks.appendLog(taskId, state === undefined ? 'not started: the factory is full' : `not started: ${state.ongoing} jobs ongoing (limit ${state.concurrency} + ${state.pending})`);
  await deps.channel.post(
    click.thread,
    state === undefined ? `*${taskId} not started: the factory is full. Mention me in this thread again to retry.*` : fullMessage(taskId, state.ongoing, state.concurrency, state.pending),
  );
}
