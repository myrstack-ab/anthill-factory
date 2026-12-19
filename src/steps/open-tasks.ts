/** Lists the open tasks of the project for the controller's `list_tasks` tool. It never writes. */
import type { PullRequestStatus, PullRequestStatusReader } from '../git/github.js';
import { slackThreadLink } from '../report.js';
import { isRunLive, lastRefusal, lastRunOf } from '../runs/diagnosis.js';
import type { RunContext, TaskStatus, TaskType } from '../types.js';
import { createWorkDir, readSuspended } from '../work/workdir.js';
import { openPullRequestUrl } from './revision.js';

export type WaitsFor = 'none' | 'start' | 'sign-off' | 'answer' | 'decision' | 'failed run' | 'merge' | 'pull request fix';

export interface OpenTask {
  key: string;
  title: string;
  type: TaskType;
  status: TaskStatus;
  /** A run is in flight. */
  active: boolean;
  /** What the task needs from a person. */
  waitsFor: WaitsFor;
  detail?: string;
  thread?: string;
  pullRequest?: PullRequestStatus | { url: string; error: string };
}

export const PULL_REQUEST_STATUS_TIMEOUT_MS = 30_000;

/** The open tasks of the project, by number, each with what it waits for from a person. */
export async function listOpenTasks(ctx: RunContext, reader: PullRequestStatusReader, options: { includeClosed?: boolean } = {}): Promise<OpenTask[]> {
  const home = ctx.factory.home;
  const result: OpenTask[] = [];
  for (const task of await ctx.tasks.list()) {
    if (task.project !== ctx.project.name) continue;
    if (task.status === 'done') continue;
    if (task.status === 'discarded' && options.includeClosed !== true) continue;
    const thread = slackThreadLink(task.source);
    const entry: OpenTask = {
      key: task.id,
      title: task.title,
      type: task.type,
      status: task.status,
      active: false,
      waitsFor: 'start',
      ...(thread.startsWith('https://') ? { thread } : {}),
    };
    const live = await isRunLive(home, task.id);
    let pullRequest: OpenTask['pullRequest'];
    if (task.status === 'validation') {
      const url = await openPullRequestUrl(home, task.id);
      if (url === undefined) pullRequest = { url: '', error: 'no pull request recorded for this task' };
      else {
        try {
          pullRequest = await reader(url, home, PULL_REQUEST_STATUS_TIMEOUT_MS);
        } catch (err) {
          pullRequest = { url, error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (pullRequest !== undefined) entry.pullRequest = pullRequest;
    }
    const set = (waitsFor: WaitsFor, detail?: string): void => {
      entry.waitsFor = waitsFor;
      if (detail !== undefined && detail.trim() !== '') entry.detail = detail;
    };

    if (live) {
      entry.active = true;
      set('none', 'a run is in flight');
    } else if (task.status === 'discarded') {
      set('none', 'closed');
    } else if (task.status === 'validation') {
      if (pullRequest !== undefined && 'error' in pullRequest) set('merge', `the pull request could not be read: ${pullRequest.error}`);
      else if (pullRequest !== undefined && pullRequest.state === 'MERGED') continue;
      else if (pullRequest !== undefined && pullRequest.state === 'CLOSED') set('decision', 'the pull request was closed without merging');
      else if (pullRequest !== undefined && (pullRequest.checks.failing.length > 0 || pullRequest.conflicts === true)) {
        const problems: string[] = [];
        if (pullRequest.checks.failing.length > 0) problems.push(`failing checks: ${pullRequest.checks.failing.join(', ')}`);
        if (pullRequest.conflicts === true) problems.push('merge conflicts');
        set('pull request fix', problems.join('; '));
      } else set('merge');
    } else {
      const last = await lastRunOf(home, task.id);
      const refusal = await lastRefusal(home, task.id).catch(() => undefined);
      if (last?.ended === 'crashed') set('failed run', `run ${last.run} crashed at ${last.step}`);
      else if (task.status === 'blocked') set('failed run', last?.reason ?? refusal);
      else if (task.status === 'waiting') {
        const suspended = await readSuspended(createWorkDir(home, task.id)).catch(() => undefined);
        set(suspended !== undefined && suspended.step.endsWith('sign-off') ? 'sign-off' : 'answer', suspended?.waitingFor ?? refusal);
      } else if (task.status === 'triaged' && task.auto === false) set('answer', refusal);
      else if (task.status === 'triaged' && last?.ended === 'completed') set('decision', 'the dry run finished without a pull request');
      else if (task.status === 'in-progress') set('failed run', 'inconsistent: in-progress with no run');
      else set('start');
    }
    result.push(entry);
  }
  return result;
}
