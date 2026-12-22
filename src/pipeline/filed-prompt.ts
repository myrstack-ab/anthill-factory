import type { Channel, ThreadRef } from '../channel/channel.js';
import { TASK_OK, TASK_REMOVE, filedButtons, parseTaskValue } from '../channel/buttons.js';
import type { ButtonClick } from '../channel/slack.js';
import { isRunLive } from '../runs/diagnosis.js';
import { signalStop, writeStopMarker } from '../runs/stop.js';
import type { TaskStore } from '../tasks/store.js';
import type { Task } from '../types.js';
import { clearSuspended, createWorkDir } from '../work/workdir.js';
import type { ButtonOutcome } from './buttons.js';

type Filed = Pick<Task, 'id' | 'type' | 'title' | 'after'>;

/** The text of the standard prompt for a filed task (FAC-54). */
export function filedPromptText(task: Filed): string {
  const after = task.after !== undefined && task.after.length > 0 ? ` — after ${task.after.join(', ')}` : '';
  return `Filed ${task.id} (${task.type}): ${task.title}${after}\n_Suspend: keep it blocked and stop any run · Remove: close it · OK: hide these buttons_`;
}

/** Posts the standard prompt for one filed task; every filing path calls this. Throws when the post fails. */
export async function postFiledPrompt(channel: Pick<Channel, 'post'>, thread: ThreadRef, task: Filed): Promise<void> {
  await channel.post(thread, filedPromptText(task), { buttons: filedButtons(task.id) });
}

export interface FiledClickDeps {
  home: string;
  tasks: TaskStore;
  channel: Channel;
  /** Drops a queued or waiting dispatcher job; true when there was one. */
  cancel?: (taskId: string) => boolean;
}

/** Plain code for a click on Suspend, Remove or OK of the filed-task prompt. */
export async function handleFiledClick(deps: FiledClickDeps, click: ButtonClick): Promise<ButtonOutcome> {
  const { home, tasks } = deps;
  const update = async (text: string): Promise<void> => {
    await deps.channel.update?.(click.thread, click.messageTs, text);
  };
  const parsed = parseTaskValue(click.value);
  const task = parsed === undefined ? undefined : await tasks.read(parsed.task).catch(() => undefined);
  if (task === undefined) {
    await update('This task is no longer available.');
    return 'stale';
  }
  const id = task.id;
  const user = `<@${click.user}>`;

  if (click.actionId === TASK_OK) {
    await update(`${filedPromptText(task)}\n_OK — ${user}_`);
    return 'applied';
  }

  const stop = async (): Promise<void> => {
    await writeStopMarker(home, id, { requestedBy: click.user, request: click.actionId === TASK_REMOVE ? 'Remove button' : 'Suspend button', at: new Date().toISOString() });
    signalStop(id);
  };

  if (click.actionId === TASK_REMOVE) {
    if (task.status === 'validation') {
      await update(`${id} has an open pull request; close it first.`);
      return 'stale';
    }
    if (task.status === 'done' || task.status === 'discarded') {
      await update(`${id} is ${task.status}; nothing to remove.`);
      return 'stale';
    }
    const cancelled = deps.cancel?.(id) === true;
    if (signalStop(id) || (await isRunLive(home, id).catch(() => false))) await stop();
    await tasks.update(id, { status: 'discarded' });
    await clearSuspended(createWorkDir(home, id));
    try {
      await deps.channel.setStatus?.(click.thread, 'rejected');
    } catch (err) {
      await tasks.appendLog(id, `status reaction failed: ${err instanceof Error ? err.message : String(err)}`).catch(() => undefined);
    }
    await tasks.appendLog(id, `removed by ${click.user} from the filed-task prompt${cancelled ? '; pending run cancelled' : ''}`);
    await update(`${id}: removed by ${user}.`);
    return 'applied';
  }

  // Suspend
  if (task.status === 'done' || task.status === 'validation' || task.status === 'discarded') {
    await update(`${id} is ${task.status}; nothing to suspend.`);
    return 'stale';
  }
  const cancelled = deps.cancel?.(id) === true;
  await stop();
  await tasks.update(id, { status: 'blocked' });
  await tasks.appendLog(id, `suspended by ${click.user} from the filed-task prompt${cancelled ? '; pending run cancelled' : ''}`);
  await update(`${id}: suspended by ${user} — blocked until a controller request resumes it.`);
  return 'applied';
}
