import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { branchName, commitAll, git, quoteArg, removeWorktree, repoPath, worktreePath } from '../git/workspace.js';
import type { RunEnding, Task } from '../types.js';
import { openRunDir } from './rundir.js';
import type { RunDir } from './rundir.js';

/** What a task's earlier runs left behind, read from `<home>/runs/<ID>/`: what the `controller` decides from. */

/** The tasks with a run in flight in this process. */
export const activeTasks = new Set<string>();

/** The `process` artifact: the process a run belongs to, so a run that died can be told from a live one. */
export interface ProcessArtifact {
  pid: number;
}

/** The `workspace` artifact of `prepare`. */
export interface WorkspaceArtifact {
  branch: string;
  baseSha: string;
}

/** The task's run numbers, newest first. */
export async function runNumbers(home: string, taskId: string): Promise<number[]> {
  const base = join(home, 'runs', taskId);
  if (!existsSync(base)) return [];
  return (await readdir(base))
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => b - a);
}

const openRun = (home: string, taskId: string, n: number): Promise<RunDir> => openRunDir(join(home, 'runs', taskId, String(n)));

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True when a run of the task is in flight: here, or in another process that is still alive. */
export async function isRunLive(home: string, taskId: string): Promise<boolean> {
  if (activeTasks.has(taskId)) return true;
  const [n] = await runNumbers(home, taskId);
  if (n === undefined) return false;
  const run = await openRun(home, taskId, n);
  if ((await run.has('ending')) || !(await run.has('process'))) return false;
  const { pid } = await run.read<ProcessArtifact>('process');
  return pid !== process.pid && processAlive(pid);
}

/** How the task's last run went. */
export interface LastRun {
  run: number;
  /** `crashed`: the run has no ending and no live process. */
  ended: RunEnding['kind'] | 'crashed';
  step: string;
  reason: string;
  detail?: string;
}

/** The task's last run, or undefined when it has none. */
export async function lastRunOf(home: string, taskId: string): Promise<LastRun | undefined> {
  const [n] = await runNumbers(home, taskId);
  if (n === undefined) return undefined;
  const run = await openRun(home, taskId, n);
  if (await run.has('ending')) {
    const ending = await run.read<RunEnding>('ending');
    return {
      run: n,
      ended: ending.kind,
      step: ending.step,
      reason: ending.reason,
      ...(ending.detail !== undefined ? { detail: ending.detail } : {}),
    };
  }
  const last = (await run.timeline()).at(-1);
  return {
    run: n,
    ended: 'crashed',
    step: last?.step ?? 'start',
    reason: last === undefined ? 'the factory stopped before a step finished' : `the factory stopped after the step ${last.step}`,
  };
}

/** Why `judge` last turned the task down, or undefined when its last answer was not a refusal. */
export async function lastRefusal(home: string, taskId: string): Promise<string | undefined> {
  for (const n of await runNumbers(home, taskId)) {
    const run = await openRun(home, taskId, n);
    if (!(await run.has('judge'))) continue;
    const judge = await run.read<{ auto: boolean; reason: string }>('judge');
    return judge.auto ? undefined : judge.reason;
  }
  return undefined;
}

/** Code an earlier run committed and that is not on the base branch. */
export interface EarlierCode {
  run: number;
  branch: string;
  commits: number;
}

/**
 * The newest earlier run whose branch still holds commits that `origin/<base>` lacks, or undefined.
 * A worktree left by a run that crashed after `prepare` is committed to its branch first and removed.
 * Call it only for a task without a live run.
 */
export async function earlierCode(home: string, project: { name: string; base: string }, task: Pick<Task, 'id' | 'title'>): Promise<EarlierCode | undefined> {
  const repo = repoPath(home, project.name);
  if (!existsSync(join(repo, '.git'))) return undefined;
  for (const n of await runNumbers(home, task.id)) {
    const run = await openRun(home, task.id, n);
    const branch = (await run.has('workspace')) ? (await run.read<WorkspaceArtifact>('workspace')).branch : branchName(task.id, task.title, n);
    const worktree = worktreePath(home, task.id, n);
    try {
      if (existsSync(worktree) && (await run.timeline()).some((e) => e.step === 'prepare' && e.result.kind === 'continue')) {
        await commitAll(worktree, `${task.id}: unfinished work of run ${n}`);
        await removeWorktree(repo, worktree);
      }
      const range = quoteArg(`origin/${project.base}..refs/heads/${branch}`);
      const commits = Number((await git(repo, `rev-list --count ${range}`)).trim());
      if (commits > 0) return { run: n, branch, commits };
    } catch {
      // The run made no branch, or it is gone: look at the one before.
    }
  }
  return undefined;
}
