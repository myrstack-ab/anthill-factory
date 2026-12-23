import type { ImportOneResult } from '../intake/github-issues.js';
import type { Channel, ThreadRef } from '../channel/channel.js';
import { taskStatusReaction, type StatusReaction } from '../channel/status.js';
import type { TaskStore } from '../tasks/store.js';
import type { ButtonClick } from '../channel/slack.js';
import { handleButton } from './buttons.js';
import type { ButtonOutcome } from './buttons.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import { factoryCommit } from '../runs/factory-commit.js';
import type { FactoryArtifact } from '../runs/factory-commit.js';
import { createThreadRunDir } from '../runs/rundir.js';
import type { RunDir } from '../runs/rundir.js';
import type { PullRequestStatusReader } from '../git/github.js';
import { controllerMessage, createControllerStep, elsewhere, resumeLines } from '../steps/controller.js';
import { postFiledPrompt } from './filed-prompt.js';
import { confirmsShutdown, SHUTDOWN_CANCELLED_MESSAGE, SHUTDOWN_MESSAGE } from './shutdown.js';
import { clearShutdown, readShutdown } from '../work/order.js';
import type { ControllerArtifact } from '../steps/controller.js';
import { createProductDebugStep } from '../steps/product-debug.js';
import { createFactoryDebugStep } from '../steps/factory-debug.js';
import type { FactoryDebugArtifact } from '../steps/factory-debug.js';
import { createInvestigateStep } from '../steps/investigate.js';
import { createInteractiveStep } from '../steps/interactive.js';
import type { SessionControl, SessionLauncher } from '../session/manager.js';
import { existingTasksOf, extractStep } from '../steps/extract.js';
import { triggerMessage } from '../steps/mention.js';
import type { ThreadArtifact } from '../steps/read-thread.js';
import { awaitingAnswer, heldMessage, namedTasks, unmetAfter, whichTaskMessage } from './targets.js';
import { isStopped } from '../runs/stop.js';
import { fileStep, rerunTasksOf } from '../steps/file.js';
import type { FiledArtifact } from '../steps/file.js';
import { readThreadStep } from '../steps/read-thread.js';
import { DEFAULT_REQUEST_TYPE, SEQUENCES } from '../types.js';
import type { RequestType, RunContext, RunEnding, Step, Task, TaskStatus } from '../types.js';
import type { OnboardHost } from '../onboard/onboard.js';
import { runPipeline } from './runner.js';
import { createTaskPipeline, HARNESS_ERROR_PREFIX, isHarnessError, tasksOf } from './task.js';
import type { PipelineDeps, TaskPipeline, TaskRunOptions, TaskRunResult } from './task.js';

/**
 * The thread pipeline as an ordered array (spec §4.2): read-thread, controller, extract, file,
 * investigate, factory-debug, product-debug, session. The controller handles every mention first and
 * sets the request type of the follow-on; `SEQUENCES` picks which of the later steps that type runs.
 */
export function threadSteps(options: { remote?: string; pullRequestStatus?: PullRequestStatusReader; shutdown?: () => Promise<void>; importIssue?: (project: string, number: number) => Promise<ImportOneResult>; sessions?: SessionLauncher; sessionControl?: SessionControl; onboard?: OnboardHost } = {}): Step[] {
  const remote = options.remote !== undefined ? { remote: options.remote } : {};
  return [readThreadStep, createControllerStep({
    ...(options.pullRequestStatus !== undefined ? { pullRequestStatus: options.pullRequestStatus } : {}),
    ...(options.shutdown !== undefined ? { shutdown: options.shutdown } : {}),
    ...(options.sessionControl !== undefined ? { sessions: options.sessionControl } : {}),
    ...(options.importIssue !== undefined ? { importIssue: options.importIssue } : {}),
    ...(options.onboard !== undefined ? { onboard: options.onboard } : {}),
  }), extractStep, fileStep, createInvestigateStep(remote), createFactoryDebugStep(remote), createProductDebugStep(remote), createInteractiveStep(options.sessions !== undefined ? { sessions: options.sessions } : {})];
}

/** True when the request type's sequence lists the step, or when no sequence lists it (a step inserted by a test or a caller). */
export function inSequence(type: RequestType, step: string): boolean {
  const all = Object.values(SEQUENCES);
  return SEQUENCES[type].includes(step) || !all.some((names) => names.includes(step));
}

export const NOTHING_TO_ACT_ON_MESSAGE = 'Nothing to act on in this thread.';
export const NO_NEW_REQUESTS_MESSAGE = 'No new requests in this thread: every request here already has a task.';

/** True when the controller recorded or applied any action: a task filed, resumed or stopped, or an update. */
function controllerActed(artifact: ControllerArtifact): boolean {
  return (artifact.filed ?? []).length + artifact.resumes.length + (artifact.stops ?? []).length + artifact.updates.length > 0;
}

/** The thread message listing the tasks a thread run starts again: blocked ones, waiting ones and ones judged `auto: no`. */
export function retryMessage(tasks: readonly Pick<Task, 'id' | 'type' | 'title'>[]): string {
  const lines = tasks.map((task) => `- ${task.id} (${task.type}): ${task.title}`);
  return `Retrying ${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}:\n${lines.join('\n')}`;
}

/** The text on one line: whitespace runs become one space. Nothing is cut (spec §4.3). */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The thread message for a thread pipeline that did not complete, or
 * undefined for a completed one (which posts a filed-task prompt and `retryMessage` instead).
 */
export function threadEndingMessage(ending: RunEnding): string | undefined {
  switch (ending.kind) {
    case 'completed':
      return undefined;
    case 'stopped':
      if (ending.step === 'extract') return NOTHING_TO_ACT_ON_MESSAGE;
      if (ending.step === 'file') return NO_NEW_REQUESTS_MESSAGE;
      return `Nothing filed: ${flat(ending.reason)}`;
    case 'aborted':
      return `Could not process this thread: ${ending.step} — ${flat(ending.reason)}`;
    case 'suspended':
      return `Waiting at ${ending.step} — ${flat(ending.reason)}`;
  }
}

/**
 * The status reaction a thread run leaves on the thread's top-level message. The first rule that
 * matches decides: an abort is `failed`, a suspend `waiting`; tasks starting in this thread are
 * `reported` (their runs set `working`); the thread's newest own task gives its status; a completed
 * run is `done`; a stop is `rejected`.
 */
export function threadReaction(ending: RunEnding, opts: { startsHere: boolean; ownStatus?: TaskStatus }): StatusReaction {
  if (ending.kind === 'aborted') return 'failed';
  if (ending.kind === 'suspended') return 'waiting';
  if (opts.startsHere) return 'reported';
  if (opts.ownStatus !== undefined) return taskStatusReaction(opts.ownStatus);
  if (ending.kind === 'completed') return 'done';
  return 'rejected';
}

/**
 * How one thread run went: the thread pipeline's ending and one result per task run — the filed
 * tasks in order, then the retried ones.
 */
export interface ThreadRunResult {
  ending: RunEnding;
  /** The thread run directory; undefined when the run failed before one existed. */
  runDir: string | undefined;
  /** Ids of the tasks filed by this run. */
  filed: string[];
  /** Ids of the thread's tasks this run started again: `blocked`, `waiting`, or `triaged` with `auto: no`. */
  retried: string[];
  /** Task runs awaited inline; empty when `dispatch` took the tasks. */
  tasks: TaskRunResult[];
  /** What `ThreadRunOptions.dispatch` answered for each task handed over; empty without `dispatch`. */
  dispatched: { taskId: string; outcome: SubmitOutcome }[];
  /** True when harness code failed in the thread pipeline, in a task run, or while posting. */
  harnessError: boolean;
  /** Failures outside the steps (posting to the thread), one line each; empty normally. */
  errors: string[];
}

export interface ThreadRunOptions {
  /**
   * Names the run directory `<home>/runs/threads/<runTs>`: the ts of the
   * mention that triggered the run. Default: the thread ts.
   */
  runTs?: string;
  /** The workflow a trigger rule chose; the controller uses it as its follow-on without calling its agent. */
  workflow?: RequestType;
  /**
   * Hands a task run to the dispatcher instead of awaiting it. Absent: the tasks run inline
   * (`factory run`). A `full` outcome leaves the task `blocked` and tells the thread.
   */
  dispatch?: (job: TaskJob) => SubmitOutcome;
  /** Ongoing jobs and limits, for the message of a `full` outcome. */
  /** Removes a task's queued or waiting job from the dispatcher (a controller close). */
  cancel?: (taskId: string) => boolean;
  dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
}

/** The thread message for a task the dispatcher refused. */
export function fullMessage(taskId: string, ongoing: number, concurrency: number, pending: number): string {
  return `*${taskId} not started: the factory has ${ongoing} jobs ongoing (limit ${concurrency} running + ${pending} pending). Mention me in this thread again to retry.*`;
}

/**
 * Hands a task to the dispatcher. A `full` outcome leaves the task `blocked` and tells the thread.
 * Never throws; failures to block or post come back in `errors`.
 */
export async function startTask(
  deps: {
    dispatch: (job: TaskJob) => SubmitOutcome;
    dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
    tasks: Pick<TaskStore, 'update' | 'appendLog'>;
    channel: Pick<Channel, 'post'>;
  },
  job: TaskJob,
): Promise<{ outcome: SubmitOutcome; errors: string[] }> {
  const errors: string[] = [];
  const { taskId, thread } = job;
  const outcome = deps.dispatch(job);
  if (outcome !== 'full') return { outcome, errors };
  const state = deps.dispatchState?.();
  const line = state === undefined ? 'not started: the factory is full' : `not started: ${state.ongoing} jobs ongoing (limit ${state.concurrency} + ${state.pending})`;
  try {
    await deps.tasks.update(taskId, { status: 'blocked' });
    await deps.tasks.appendLog(taskId, line);
  } catch (err) {
    errors.push(`block ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await deps.channel.post(
      thread,
      state === undefined ? `*${taskId} not started: the factory is full. Mention me in this thread again to retry.*` : fullMessage(taskId, state.ongoing, state.concurrency, state.pending),
    );
  } catch (err) {
    errors.push(`post to thread: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { outcome, errors };
}

export interface ThreadPipeline {
  /** The thread steps, in order. The array is live: insert, replace or remove elements before calling `run`. */
  steps: Step[];
  /** The task pipeline each filed task runs through; its `steps` array is live too. */
  taskPipeline: TaskPipeline;
  /** Runs the thread pipeline, posts its outcome, then runs every filed task and every task of the thread due a new run. It never throws. */
  run(thread: ThreadRef, options?: ThreadRunOptions): Promise<ThreadRunResult>;
  /** Handles a button click with plain code (no agent); see `handleButton`. */
  click(click: ButtonClick, options?: Pick<ThreadRunOptions, 'dispatch' | 'dispatchState' | 'cancel'>): Promise<ButtonOutcome>;
}

/**
 * Builds both pipelines for a set of dependencies. A run reads the thread,
 * extracts the change requests and files the new ones; it then posts the
 * filed tasks to the thread and runs one task pipeline per filed task,
 * sequentially, followed by a new run of every task from the thread that is
 * `blocked` or `waiting`, or `triaged` with `auto: no` (spec §3) — also when the steps
 * stopped with no request to file. A `debug` run starts only the fix task it filed, if any. A `waiting` task's run starts at the step it suspended at. A thread pipeline that stops or aborts posts a short note.
 */
export function createThreadPipeline(
  deps: PipelineDeps,
  steps: Step[] = threadSteps(deps),
  taskPipeline: TaskPipeline = createTaskPipeline(deps),
): ThreadPipeline {
  const tasks = tasksOf(deps);
  return {
    steps,
    taskPipeline,
    click: (click, options = {}) => handleButton(deps, click, { ...options, taskPipeline }),
    async run(threadRef: ThreadRef, options: ThreadRunOptions = {}): Promise<ThreadRunResult> {
      const thread: ThreadRef = { channel: threadRef.channel, threadTs: threadRef.threadTs };
      const errors: string[] = [];
      const post = async (text: string): Promise<void> => {
        try {
          await deps.channel.post(thread, text);
        } catch (err) {
          errors.push(`post to thread: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      let run: RunDir | undefined;
      let ending: RunEnding;
      let filed: string[] = [];
      let filedTasks: Task[] = [];
      let retried: string[] = [];
      let retriedTasks: Task[] = [];
      let controller: ControllerArtifact | undefined;
      let shutDown = false;
      let type: RequestType = DEFAULT_REQUEST_TYPE;
      let toStart: string[] | undefined;
      const notes: string[] = [];
      try {
        run = await createThreadRunDir(deps.factory.home, options.runTs ?? thread.threadTs);
        await run.write('factory', { commit: await (deps.factoryCommit ?? (() => factoryCommit()))() } satisfies FactoryArtifact);
        const ctx: RunContext = {
          factory: deps.factory,
          project: deps.project,
          channel: deps.channel,
          thread,
          tasks,
          agents: deps.agents,
          run,
          rewinds: 0,
          ...(options.runTs !== undefined ? { mentionTs: options.runTs } : {}),
          ...(options.workflow !== undefined ? { workflow: options.workflow } : {}),
          ...(options.cancel !== undefined ? { cancelJob: options.cancel } : {}),
        };
        // A pending "are you sure" is answered by plain code, before any step runs (FAC-29).
        const pending = await readShutdown(deps.factory.home, thread);
        let confirmedBy: string | undefined;
        if (pending !== undefined) {
          await clearShutdown(deps.factory.home, thread);
          const found = (await deps.channel.readThread(thread)).find((m) => m.ts === options.runTs);
          const reply = found?.factory === true ? undefined : found;
          if (confirmsShutdown(pending, reply, deps.shutdown !== undefined)) {
            confirmedBy = reply!.user;
          } else {
            await post(SHUTDOWN_CANCELLED_MESSAGE);
          }
        }
        if (confirmedBy !== undefined) {
          shutDown = true;
          ending = { kind: 'completed', step: 'shutdown', reason: `shutdown confirmed by ${confirmedBy}` };
        } else {
          ending = await runPipeline(steps, ctx, {
            includes: (step) => inSequence(ctx.requestType ?? DEFAULT_REQUEST_TYPE, step.name),
          });
        }
        type = ctx.requestType ?? DEFAULT_REQUEST_TYPE;
        if (!shutDown && (await run.has('controller'))) controller = await run.read<ControllerArtifact>('controller');
        if (shutDown) {
          // Nothing was filed, resumed or retried.
        } else if (ending.kind === 'completed' && type === 'controller') {
          // The controller's own actions are dispatched below; there is no follow-on.
        } else if (ending.kind === 'completed' && type === 'change') {
          const artifact = await run.read<FiledArtifact>('filed');
          filed = artifact.taskIds;
          retried = (artifact.retry ?? []).filter((id) => !filed.includes(id));
          filedTasks = await Promise.all(filed.map((id) => tasks.read(id)));
          retriedTasks = await Promise.all(retried.map((id) => tasks.read(id)));
        } else if (ending.kind === 'completed' && type === 'debug') {
          // A diagnosis that filed a fix task runs it like a filed change (docs/specs/factory-debug.md §5).
          const taskId = (await run.read<FactoryDebugArtifact>('factory-debug')).taskId;
          if (taskId !== undefined) {
            filed = [taskId];
            filedTasks = [await tasks.read(taskId)];
          }
        } else if (ending.kind === 'stopped' && type !== 'debug' && type !== 'product-debug') {
          // A stop before filing (no request found) still starts the thread's blocked, waiting and
          // `auto: no` tasks again (spec §3); the run then counts as completed, with nothing filed.
          const again = rerunTasksOf(await tasks.list(), thread, (id) => isStopped(deps.factory.home, id));
          if (again.length > 0) {
            retried = again;
            retriedTasks = await Promise.all(retried.map((id) => tasks.read(id)));
            ending = { kind: 'completed', step: ending.step, reason: 'completed' };
          } else if (controller !== undefined && controllerActed(controller)) {
            // The controller acted; a follow-on with nothing more to file is not a failure.
            ending = { kind: 'completed', step: ending.step, reason: 'completed' };
          }
        }
      } catch (err) {
        filed = [];
        filedTasks = [];
        retried = [];
        retriedTasks = [];
        controller = undefined;
        ending = {
          kind: 'aborted',
          step: 'thread-pipeline',
          reason: `${HARNESS_ERROR_PREFIX} in the thread pipeline`,
          detail: err instanceof Error ? (err.stack ?? err.message) : String(err),
        };
      }

      // Which tasks this mention starts (FAC-30): the named ones, not an ambiguous group, not held dependents.
      const controllerFiled = controller?.filed ?? [];
      let controllerStart: string[] = controllerFiled.map((f) => f.taskId);
      if (run !== undefined && !shutDown && ending.kind === 'completed' && ((type !== 'controller' && filed.length + retried.length > 0) || controllerFiled.length > 0)) {
        try {
          const prefix = deps.factory.taskPrefix;
          const messages = (await run.read<ThreadArtifact>('thread')).messages;
          const existing = await existingTasksOf(deps.factory.home, tasks, thread);
          const named = namedTasks(triggerMessage(messages, options.runTs)?.text ?? '', prefix, existing);
          if (retried.some((id) => named.includes(id))) {
            retried = retried.filter((id) => named.includes(id));
          } else {
            const pending = awaitingAnswer(existing.filter((t) => retried.includes(t.id)));
            if (pending.length > 1) {
              retried = retried.filter((id) => !pending.some((t) => t.id === id));
              notes.push(whichTaskMessage(pending, prefix));
            }
          }
          const all = await tasks.list();
          const byId = new Map(all.map((t) => [t.id, t]));
          const held = new Set<string>();
          // The controller's own tasks: only the held-dependents check applies (it named them itself).
          for (const id of controllerStart) {
            const task = byId.get(id);
            if (task === undefined) continue;
            const unmet = unmetAfter(task, byId);
            if (unmet.length === 0) continue;
            held.add(id);
            const state = unmet.map((u) => `${u} (${byId.get(u)?.status ?? 'missing'})`).join(', ');
            await tasks.update(id, { status: 'blocked' });
            await tasks.appendLog(id, `waits for ${state}`);
            notes.push(heldMessage(id, unmet.map((u) => ({ id: u, status: byId.get(u)?.status ?? 'missing' }))));
          }
          controllerStart = controllerStart.filter((id) => !held.has(id));
          for (const id of type === 'controller' ? [] : [...filed, ...retried]) {
            const task = byId.get(id);
            if (task === undefined || named.includes(id)) continue;
            const unmet = unmetAfter(task, byId);
            if (unmet.length === 0) continue;
            held.add(id);
            const state = unmet.map((u) => `${u} (${byId.get(u)?.status ?? 'missing'})`).join(', ');
            await tasks.update(id, { status: 'blocked' });
            await tasks.appendLog(id, `waits for ${state}`);
            notes.push(heldMessage(id, unmet.map((u) => ({ id: u, status: byId.get(u)?.status ?? 'missing' }))));
          }
          toStart = (type === 'controller' ? [] : [...filed, ...retried]).filter((id) => !held.has(id));
          retried = retried.filter((id) => !held.has(id));
          retriedTasks = retriedTasks.filter((t) => retried.includes(t.id));
        } catch (err) {
          errors.push(`choose tasks to start: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (run !== undefined) {
        try {
          await run.write('ending', ending);
        } catch (err) {
          errors.push(`write ending: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (shutDown) {
        await post(SHUTDOWN_MESSAGE);
        try {
          await deps.shutdown?.();
        } catch (err) {
          errors.push(`shutdown: ${err instanceof Error ? err.message : String(err)}`);
        }
        return { ending, runDir: run?.path, filed: [], retried: [], tasks: [], dispatched: [], harnessError: errors.length > 0, errors };
      }

      const note = threadEndingMessage(ending);
      const prompt = async (task: Pick<Task, 'id' | 'type' | 'title' | 'after'>): Promise<void> => {
        try {
          await postFiledPrompt(deps.channel, thread, task);
        } catch (err) {
          errors.push(`post to thread: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      if (controller !== undefined && (controller.then === undefined || controllerActed(controller))) {
        await post(controllerMessage(controller, thread));
        for (const f of controller.filed ?? []) await prompt({ id: f.taskId, type: f.type, title: f.title, ...(f.after !== undefined ? { after: f.after } : {}) });
      }
      if (note !== undefined) await post(note);
      else {
        for (const task of filedTasks) await prompt(task);
        if (retriedTasks.length > 0) await post(retryMessage(retriedTasks));
        for (const note of notes) await post(note);
      }

      try {
        const startsHere =
          (controller?.resumes ?? []).some((resume) => !elsewhere(resume, thread)) ||
          controllerStart.length > 0 ||
          (type === 'controller' ? 0 : (toStart ?? [...filed, ...retried]).length) > 0;
        const own = await existingTasksOf(deps.factory.home, tasks, thread);
        const ownStatus = own.length > 0 ? own[own.length - 1]!.status : undefined;
        await deps.channel.setStatus?.(thread, threadReaction(ending, { startsHere, ...(ownStatus === undefined ? {} : { ownStatus }) }));
      } catch (err) {
        errors.push(`set status reaction: ${err instanceof Error ? err.message : String(err)}`);
      }

      const results: TaskRunResult[] = [];
      const dispatched: { taskId: string; outcome: SubmitOutcome }[] = [];
      const start = async (taskId: string, taskThread: ThreadRef, taskOptions?: TaskRunOptions): Promise<void> => {
        if (options.dispatch === undefined) {
          results.push(await taskPipeline.run(taskId, taskThread, taskOptions));
          return;
        }
        const job: TaskJob = { taskId, thread: taskThread, ...(taskOptions ? { options: taskOptions } : {}) };
        const started = await startTask({ dispatch: options.dispatch, dispatchState: options.dispatchState, tasks, channel: deps.channel }, job);
        dispatched.push({ taskId, outcome: started.outcome });
        errors.push(...started.errors);
      };
      {
        // The tasks the controller filed, in this thread.
        for (const id of controllerStart) await start(id, thread);
        // Each run starts at the step the controller recorded, in the thread the task was filed from.
        for (const resume of controller?.resumes ?? []) {
          if (elsewhere(resume, thread)) {
            // The task's own thread learns why it runs again.
            await deps.channel.post(resume.thread, resumeLines(resume).join('\n')).catch((err: unknown) => {
              errors.push(`post to thread: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
          await start(resume.taskId, resume.thread, { startAt: resume.startAt, keepResults: resume.keepResults });
        }
      }
      if (type !== 'controller') {
        for (const taskId of toStart ?? [...filed, ...retried]) {
          await start(taskId, thread);
        }
      }

      return {
        ending,
        runDir: run?.path,
        filed: [...controllerFiled.map((f) => f.taskId), ...filed],
        retried: [...(controller?.resumes ?? []).map((r) => r.taskId), ...retried],
        tasks: results,
        dispatched,
        harnessError: isHarnessError(ending) || errors.length > 0 || results.some((r) => r.harnessError),
        errors,
      };
    },
  };
}
