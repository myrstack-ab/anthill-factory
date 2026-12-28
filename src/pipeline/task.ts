import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import type { ImportOneResult } from '../intake/github-issues.js';
import { existsSync } from 'node:fs';
import { runEndingReaction } from '../channel/status.js';
import type { Channel, ThreadRef } from '../channel/channel.js';
import type { FactoryConfig, ProjectConfig } from '../config.js';
import { commitAll, removeWorktree, repoPath, worktreePath } from '../git/workspace.js';
import { metricsSummary, type RunMetrics } from '../metrics.js';
import { activeTasks } from '../runs/diagnosis.js';
import type { ProcessArtifact } from '../runs/diagnosis.js';
import { factoryCommit } from '../runs/factory-commit.js';
import type { FactoryArtifact } from '../runs/factory-commit.js';
import { createTaskRunDir } from '../runs/rundir.js';
import type { RunDir } from '../runs/rundir.js';
import { gatesStep } from '../steps/gates.js';
import { implementStep } from '../steps/implement.js';
import { configureStep } from '../steps/configure.js';
import { configCheckStep } from '../steps/config-check.js';
import { createInvestigateStep } from '../steps/investigate.js';
import { createJudgeStep } from '../steps/judge.js';
import type { PullRequestReader, PullRequestStatusReader } from '../git/github.js';
import { openPrStep } from '../steps/open-pr.js';
import type { PrArtifact } from '../steps/open-pr.js';
import { createPrepareStep } from '../steps/prepare.js';
import { classifyStep } from '../steps/classify.js';
import { proofReportStep } from '../steps/proof-report.js';
import { proveStep } from '../steps/prove.js';
import { reportStep } from '../steps/report.js';
import { reviewStep } from '../steps/review.js';
import { createPlanStep } from '../steps/plan.js';
import { clearIdeationState, createIdeationStep } from '../steps/ideation.js';
import { intentSignOffStep, planSignOffStep, sketchSignOffStep } from '../steps/sign-off.js';
import { createSketchStep } from '../steps/sketch.js';
import { createSurveyStep } from '../steps/survey.js';
import { createTaskStore } from '../tasks/store.js';
import type { TaskStore } from '../tasks/store.js';
import { createPrCheckoutStep, createReviseStep, pushRevisionStep, revisionChecksStep } from '../steps/revision.js';
import { DEFAULT_FLOW, FLOWS, REVISION_ROUNDS, flowLimits, implementerOf } from '../types.js';
import type { AgentRunner, FlowName, RunContext, RunEnding, Step, Task, TaskStatus } from '../types.js';
import { clearSuspended, createWorkDir, readSuspended } from '../work/workdir.js';
import type { SlotName, WorkDir } from '../work/workdir.js';
import { clearOrder, overriddenLimits, readOrder } from '../work/order.js';
import { clearSessions, removeSessions, SESSION_STEPS } from '../work/sessions.js';
import { clearEscalation, escalate, readEscalation, writeEscalation } from '../steps/escalation.js';
import { clearStopMarker, closeRunSignal, openRunSignal, readStopMarker } from '../runs/stop.js';
import type { SessionControl, SessionLauncher } from '../session/manager.js';
import type { OnboardHost } from '../onboard/onboard.js';
import { failureCause } from '../bus.js';
import type { FactoryBus } from '../bus.js';
import { runPipeline } from './runner.js';

/** Everything a pipeline needs from outside; tests pass fakes and a local remote here. */
export interface PipelineDeps {
  factory: FactoryConfig;
  project: ProjectConfig;
  channel: Channel;
  agents: AgentRunner;
  /** Hands a task run to the dispatcher; used to start blockers filed from an escalation (FAC-69). */
  dispatch?: (job: TaskJob) => SubmitOutcome;
  /** Default: the store under `factory.home` with `factory.taskPrefix`. */
  tasks?: TaskStore;
  /** Clone source for the project when the factory has no clone yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
  /** Reads pull requests for the `revision` flow; default the GitHub CLI. Tests pass a fake. */
  pullRequests?: PullRequestReader;
  /** Reads PR checks and mergeability for the controller's `list_tasks`; default the GitHub CLI. Tests pass a fake. */
  pullRequestStatus?: PullRequestStatusReader;
  /** The factory's commit recorded in the `factory` artifact of a run. Default: HEAD of the factory checkout. */
  factoryCommit?: () => Promise<string | null>;
  /** Stops the factory watch process (FAC-29). It must only hand the request over, never wait for the drain. */
  shutdown?: () => Promise<void>;
  /** Imports one GitHub issue of a project on request (FAC-11), bypassing the label check. */
  importIssue?: (project: string, number: number) => Promise<ImportOneResult>;
  /** Launches interactive sessions (the Slack listener's session manager). Absent: a `session` request stops. */
  sessions?: SessionLauncher;
  /** Lists and ends interactive sessions for the controller; absent outside the Slack listener. */
  sessionControl?: SessionControl;
  /** The controller's `onboard_project` tool (anthill-factory pipeline only). */
  onboard?: OnboardHost;
  /** The internal message bus: a run that ends stopped or aborted publishes `job.failed` on it (FAC-47). */
  bus?: FactoryBus;
}

/** The task store of a set of dependencies. */
export function tasksOf(deps: PipelineDeps): TaskStore {
  return deps.tasks ?? createTaskStore(deps.factory.home, deps.factory.taskPrefix);
}

/**
 * The task pipeline as an ordered array (FACTORY_SPEC §4.2): judge, survey, plan,
 * plan-sign-off, sketch, sketch-sign-off, prepare, implement, classify, gates, prove,
 * proof-report, review, open-pr, report. `survey`, `plan`, `sketch` and the gates continue at once when
 * the task's route does not include them (FACTORY_SPEC §4.5). Adding a step to
 * the process is inserting an element.
 */
export function taskSteps(options: { remote?: string; pullRequests?: PullRequestReader } = {}): Step[] {
  const remote = options.remote !== undefined ? { remote: options.remote } : {};
  const checkout = { ...remote, ...(options.pullRequests !== undefined ? { pullRequests: options.pullRequests } : {}) };
  return [
    createJudgeStep(remote),
    createSurveyStep(remote),
    createIdeationStep(remote),
    intentSignOffStep,
    createPlanStep(remote),
    planSignOffStep,
    createSketchStep(remote),
    sketchSignOffStep,
    createPrepareStep(remote),
    implementStep,
    classifyStep,
    // The config-change flow: the configurer, then the config check.
    configureStep,
    configCheckStep,
    gatesStep,
    proveStep,
    proofReportStep,
    reviewStep,
    openPrStep,
    reportStep,
    // The revision flow (FAC-24): the pull request's branch, an agent, the checks, the push.
    createPrCheckoutStep(checkout),
    createReviseStep(),
    revisionChecksStep,
    pushRevisionStep,
    // Last: FLOWS decides what runs, and a waiting task switched to `investigate` resumes past `judge` into it.
    createInvestigateStep(remote),
  ];
}

/** True when the flow lists the step, or when no flow lists it (a step inserted by a test or a caller). */
export function inFlow(flow: FlowName, step: string): boolean {
  const all = Object.values(FLOWS);
  return FLOWS[flow].includes(step) || !all.some((names) => names.includes(step));
}

/** True when the order starts at a step after `implement` on an earlier run's code, until a check sends that code back. */
function codeStands(ctx: RunContext): boolean {
  if (ctx.continued === undefined || ctx.findings !== undefined || ctx.rewinds > 0 || ctx.order === undefined) return false;
  const steps = FLOWS[ctx.task?.flow ?? DEFAULT_FLOW];
  return steps.indexOf(ctx.order.from) > steps.indexOf(implementerOf(ctx.task?.flow));
}

/** The work slot each step produces; a run that starts at the step sets the slot aside. */
const STEP_SLOTS: Readonly<Record<string, SlotName>> = {
  survey: 'brief',
  ideation: 'intent',
  'intent-sign-off': 'signoff-intent',
  plan: 'spec',
  'plan-sign-off': 'signoff-plan',
  sketch: 'sketches',
  'sketch-sign-off': 'signoff-sketches',
};

/** Matches `approvedSketchCriterion(option, round)` for any option and round. */
const APPROVED_SKETCH_CRITERION = /^The result matches the approved sketch, option \d+ \(round \d+\)$/;

/**
 * Makes `startAt` really run again (FACTORY_SPEC §4.2): clears `suspended.json`, sets aside the slots
 * of `startAt` and the later steps of the task's flow (`<slot>.md` → `<slot>.previous.md`; an
 * attachment stays) and, when the sketch sign-off is set aside, removes its approved-sketch
 * criterion from the acceptance list. It removes the session record (`sessions.json`) of `judge`,
 * `plan` and `implement` when they are `startAt` or later in the flow. Returns the slots set aside.
 */
export async function resetFrom(tasks: TaskStore, work: WorkDir, task: Task, startAt: string): Promise<SlotName[]> {
  await clearSuspended(work);
  const steps = FLOWS[task.flow ?? DEFAULT_FLOW];
  const from = steps.indexOf(startAt);
  const discarded: SlotName[] = [];
  if (from < 0) return discarded;
  for (const step of steps.slice(from)) {
    const slot = STEP_SLOTS[step];
    if (slot !== undefined && (await work.discard(slot))) discarded.push(slot);
  }
  if (steps.slice(from).includes('ideation')) await clearIdeationState(work);
  await removeSessions(work, SESSION_STEPS.filter((step) => steps.slice(from).includes(step)));
  if (steps.slice(from).includes('sketch-sign-off')) {
    const kept = task.acceptance.filter((c) => !APPROVED_SKETCH_CRITERION.test(c.text));
    if (kept.length !== task.acceptance.length) await tasks.setAcceptance(task.id, kept);
  }
  return discarded;
}

/** How one task run went. */
export interface TaskRunResult {
  taskId: string;
  ending: RunEnding;
  /** The run directory; undefined when the run failed before one existed. */
  runDir: string | undefined;
  /** The status the exit routine set. */
  status: TaskStatus;
  /** True when harness code failed: a step threw, the pipeline could not start, or part of the exit routine failed. */
  harnessError: boolean;
  /** Failures inside the exit routine, one line each; empty normally. */
  exitErrors: string[];
}

export const HARNESS_ERROR_PREFIX = 'harness error';

/** True for the ending of a run in which harness code threw. */
export function isHarnessError(ending: RunEnding): boolean {
  return ending.kind === 'aborted' && ending.reason.startsWith(HARNESS_ERROR_PREFIX);
}

/** How many lines of an abort's detail the thread message carries. */
export const ABORT_DETAIL_LINES = 20;
/** A longer line of the detail is cut to this many characters in the thread message. */
export const ABORT_DETAIL_LINE_CHARS = 300;

/**
 * The last `ABORT_DETAIL_LINES` lines of an abort's detail as a code block (triple backticks) for
 * the thread message, or undefined when the detail is blank. Blank lines at either end are
 * dropped, a triple backtick inside the detail becomes `'''` so it cannot close the block, and a
 * line longer than `ABORT_DETAIL_LINE_CHARS` is cut and ends in `…`. The whole detail is in the
 * run's `ending` artifact.
 */
export function abortDetailBlock(detail: string): string | undefined {
  const lines = detail.split(/\r\n|\r|\n/).map((line) => line.trimEnd());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return undefined;
  const tail = lines
    .slice(-ABORT_DETAIL_LINES)
    .map((line) => line.replaceAll('```', "'''"))
    .map((line) => (line.length > ABORT_DETAIL_LINE_CHARS ? `${line.slice(0, ABORT_DETAIL_LINE_CHARS - 1)}…` : line));
  return ['```', ...tail, '```'].join('\n');
}

/**
 * The thread message the exit routine posts for a task ending, or undefined
 * when it posts none: a completed run was already announced by the `report` step,
 * and a suspended run's step already posted what it waits for (ROUTE_SPEC §7).
 * A stop that discards the task reads `<ID>: discarded — <reason>`.
 * An abort that carries a detail has the detail's last lines below the reason,
 * as a code block (spec §4.3).
 */
export function taskEndingMessage(taskId: string, ending: RunEnding, relaunch?: { startAt: string }): string | undefined {
  switch (ending.kind) {
    case 'completed':
      return undefined;
    case 'stopped':
      if (ending.status === 'waiting') return undefined;
      if (ending.status === 'blocked' && relaunch !== undefined) {
        return `${taskId}: halted at ${ending.step} — ${flat(ending.reason)}. Relaunching from ${relaunch.startAt}.`;
      }
      if (ending.status === 'blocked') {
        return `${taskId}: stopped at ${ending.step} — ${flat(ending.reason)}. It stays blocked until a controller request resumes it.`;
      }
      if (ending.status === 'discarded') return `${taskId}: discarded — ${flat(ending.reason)}`;
      if (ending.status === 'validation') return `${taskId}: not revised — ${flat(ending.reason)}`;
      return (
        `${taskId}: filed, not implemented automatically — ${flat(ending.reason)}` +
        (ending.step === 'judge' || ending.step === 'plan' ? `\nMention me here with an answer to have it judged again, or with "force ${taskId}" to build it anyway.` : '')
      );
    case 'aborted': {
      const block = ending.detail === undefined ? undefined : abortDetailBlock(ending.detail);
      return `${taskId}: aborted at ${ending.step} — ${flat(ending.reason)}${block === undefined ? '' : `\n${block}`}`;
    }
    case 'suspended':
      return undefined;
  }
}

/** The text on one line: whitespace runs become one space. Nothing is cut (spec §4.3). */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The exit routine's log line (spec §4.3): `<run>: <ending> at <step>`, followed by ` — <reason>`
 * unless `reasonLogged` says a step of the run already logged that reason. A completed run logs
 * its pull request instead.
 */
export function exitLogLine(run: string, ending: RunEnding, reasonLogged: boolean, pr?: PrArtifact): string {
  if (ending.kind === 'completed') {
    if (ending.step === 'investigate') return `${run}: question answered`;
    if (ending.step === 'push-revision' && pr?.url) return `${run}: pull request updated — ${pr.url}`;
    if (pr !== undefined && pr.url === null) return `${run}: dry run completed, no pull request`;
    return `${run}: pull request opened${pr ? ` — ${pr.url}` : ''}`;
  }
  const reason = flat(ending.reason);
  return `${run}: ${ending.kind} at ${ending.step}${reasonLogged || reason === '' ? '' : ` — ${reason}`}`;
}

function exitStatus(ending: RunEnding, pr: PrArtifact | undefined, flow?: FlowName): TaskStatus {
  if (ending.kind === 'stopped' && ending.status === 'blocked') return 'blocked';
  // A revision leaves the pull request open, whatever happens to the run (FAC-24).
  if (flow === 'revision') return 'validation';
  switch (ending.kind) {
    case 'completed':
      if (ending.step === 'investigate') return 'done';
      return pr !== undefined && pr.url === null ? 'triaged' : 'validation';
    case 'stopped':
      return ending.status ?? 'triaged';
    case 'aborted':
      return 'blocked';
    case 'suspended':
      return 'waiting';
  }
}

interface ExitInput {
  deps: PipelineDeps;
  tasks: TaskStore;
  thread: ThreadRef;
  taskId: string;
  ending: RunEnding;
  run: (RunDir & { n: number }) | undefined;
  /** How many log entries the task had when the run started; undefined when the task was never read. */
  logStart: number | undefined;
  workspacePath: string | undefined;
  metrics: RunMetrics | undefined;
  /** The relaunch an escalation's controller asked for. */
  relaunch?: { startAt: string; keepResults: boolean };
}

/**
 * The single exit routine of a task run (spec §4.3): records the ending in
 * the run directory, sets the task status, appends one log line, posts to the
 * thread and removes the worktree (branches are kept). Each action is
 * attempted even when an earlier one failed; failures are returned.
 */
async function exitRoutine(input: ExitInput): Promise<{ status: TaskStatus; errors: string[] }> {
  const { deps, tasks, thread, taskId, ending, run } = input;
  const errors: string[] = [];
  const attempt = async (what: string, action: () => Promise<unknown>): Promise<void> => {
    try {
      await action();
    } catch (err) {
      errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  let pr: PrArtifact | undefined;
  if (run !== undefined && ending.kind === 'completed') {
    await attempt('read pr artifact', async () => {
      if (await run.has('pr')) pr = await run.read<PrArtifact>('pr');
    });
  }
  let flow: FlowName | undefined;
  let stored: TaskStatus | undefined;
  await attempt('read flow', async () => {
    const read = await tasks.read(taskId);
    flow = read.flow;
    stored = read.status;
  });
  // A run stopped after the Remove button keeps the task discarded (FAC-54).
  const removed = ending.kind === 'stopped' && ending.status === 'blocked' && stored === 'discarded';
  const status = removed ? 'discarded' : exitStatus(ending, pr, flow);

  if (run !== undefined) await attempt('write ending', () => run.write('ending', ending));
  await attempt('set status', () => tasks.update(taskId, { status }));
  await attempt('set status reaction', async () => {
    await deps.channel.setStatus?.(thread, runEndingReaction(ending, status));
  });
  await attempt('append log', async () => {
    // Each fact is logged once: the reason is left out when a step of this run already logged it.
    const reason = flat(ending.reason);
    let reasonLogged = false;
    if (input.logStart !== undefined && reason !== '') {
      const logged = (await tasks.read(taskId)).log.slice(input.logStart);
      reasonLogged = logged.some((entry) => entry.includes(reason));
    }
    await tasks.appendLog(taskId, exitLogLine(run !== undefined ? `run ${run.n}` : 'run', ending, reasonLogged, pr));
  });

  const message = taskEndingMessage(taskId, ending, input.relaunch);
  if (message !== undefined) await attempt('post to thread', () => deps.channel.post(thread, message + metricsSummary(input.metrics)));

  const home = deps.factory.home;
  if (ending.kind === 'completed' || status === 'discarded') {
    await attempt('clear order', () => clearOrder(createWorkDir(home, taskId)));
    await attempt('clear sessions', () => clearSessions(createWorkDir(home, taskId)));
    await attempt('clear escalation', () => clearEscalation(home, taskId));
  }
  // What an aborted attempt left uncommitted is kept on its branch: a later run can continue from it.
  if (input.workspacePath !== undefined && (ending.kind === 'aborted' || ending.status === 'blocked' || ending.status === 'waiting') && ending.step !== 'prepare') {
    const path = input.workspacePath;
    await attempt('keep unfinished work', () => commitAll(path, `${taskId}: unfinished work${run !== undefined ? ` of run ${run.n}` : ''}`));
  }
  // A stop that came too late leaves no marker behind (FAC-28).
  if (removed || !(ending.kind === 'stopped' && ending.status === 'blocked')) await attempt('clear stop marker', () => clearStopMarker(home, taskId));
  const paths = new Set<string>();
  if (input.workspacePath !== undefined) paths.add(input.workspacePath);
  if (run !== undefined) {
    const expected = worktreePath(home, taskId, run.n);
    if (existsSync(expected)) paths.add(expected);
  }
  const readOnly = worktreePath(home, taskId, 'base');
  if (existsSync(readOnly)) paths.add(readOnly);
  for (const path of paths) {
    await attempt('remove worktree', () => removeWorktree(repoPath(home, deps.project.name), path));
  }

  return { status, errors };
}

export interface TaskRunOptions {
  startAt?: string;
  keepResults?: boolean;
  /** Run the task in unsupervised mode (FACTORY_SPEC §4.5): no person sign-off. Sets the task field. */
  unsupervised?: boolean;
}

export interface TaskPipeline {
  /** The steps, in order. The array is live: insert, replace or remove elements before calling `run`. */
  steps: Step[];
  /**
   * Runs one task through the steps and the exit routine. It never throws. A task with status
   * `waiting` and a `suspended.json` in its work directory starts at the suspended step.
   * `options.startAt` starts at that step instead, after `resetFrom` has set aside the results of
   * that step and the later ones, so the step runs again. With `options.keepResults` those results
   * stand and only `suspended.json` is cleared. A standing order (`order.json`) applies to every run.
   */
  run(taskId: string, thread: ThreadRef, options?: TaskRunOptions): Promise<TaskRunResult>;
}

/**
 * Builds the task pipeline for a set of dependencies. Every run gets a new
 * run directory `<home>/runs/<ID>/<n>` and ends in the exit routine, whatever
 * the ending — a thrown error included. The context carries the task's work
 * directory `<home>/work/<ID>/` as `ctx.work` (ROUTE_SPEC §3).
 */
export function createTaskPipeline(deps: PipelineDeps, steps: Step[] = taskSteps(deps)): TaskPipeline {
  const tasks = tasksOf(deps);
  const pipeline: TaskPipeline = {
    steps,
    async run(taskId: string, thread: ThreadRef, options: TaskRunOptions = {}): Promise<TaskRunResult> {
      let run: (RunDir & { n: number }) | undefined;
      let ctx: RunContext | undefined;
      let ending: RunEnding;
      let logStart: number | undefined;
      const startErrors: string[] = [];
      activeTasks.add(taskId);
      const signal = openRunSignal(taskId);
      try {
        let task = await tasks.read(taskId);
        logStart = task.log.length;
        try {
          await deps.channel.setStatus?.(thread, 'working');
        } catch (err) {
          startErrors.push(`set status reaction: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (options.unsupervised === true && task.unsupervised !== true) {
          await tasks.update(taskId, { unsupervised: true });
          await tasks.appendLog(taskId, 'run: unsupervised mode set by the caller');
          task = await tasks.read(taskId);
        }
        const work = createWorkDir(deps.factory.home, taskId);
        if (options.startAt !== undefined) {
          if (options.keepResults === true) await clearSuspended(work);
          else await resetFrom(tasks, work, task, options.startAt);
          task = await tasks.read(taskId);
        }
        // A waiting task resumes at the step it suspended at (ROUTE_SPEC §7); an explicit start wins.
        const suspended = options.startAt === undefined && task.status === 'waiting' ? await readSuspended(work) : undefined;
        run = await createTaskRunDir(deps.factory.home, taskId);
        await run.write('process', { pid: process.pid } satisfies ProcessArtifact);
        await run.write('factory', { commit: await (deps.factoryCommit ?? (() => factoryCommit()))() } satisfies FactoryArtifact);
        const order = await readOrder(work);
        if (order !== undefined) await run.write('order', order);
        const context: RunContext = {
          factory: deps.factory,
          // The size limits follow the task's flow once `judge` has recorded it (FACTORY_SPEC §4.2).
          get project() {
            const limits = { ...deps.project.limits, ...flowLimits(context.task?.flow, deps.project.limits) };
            const overridden = overriddenLimits(limits, order?.overrides);
            // A revision goes back to `revise` at most REVISION_ROUNDS times (FAC-24).
            return context.task?.flow === 'revision'
              ? { ...deps.project, limits: { ...overridden, rewinds: Math.min(order?.overrides?.rewinds ?? REVISION_ROUNDS, REVISION_ROUNDS) } }
              : { ...deps.project, limits: overridden };
          },
          channel: deps.channel,
          thread: { channel: thread.channel, threadTs: thread.threadTs },
          tasks,
          agents: deps.agents,
          run,
          task,
          work,
          signal,
          ...(order !== undefined ? { order } : {}),
          rewinds: 0,
          escalate: (step, message) => escalate(context, step, message, { ...(deps.dispatch !== undefined ? { dispatch: deps.dispatch } : {}), ...(deps.pullRequestStatus !== undefined ? { pullRequestStatus: deps.pullRequestStatus } : {}) }),
        };
        ctx = context;
        ending = await runPipeline(steps, context, {
          ...(options.startAt !== undefined ? { startAt: options.startAt } : suspended === undefined ? {} : { startAt: suspended.step }),
          stopRequested: async () => {
            const marker = await readStopMarker(deps.factory.home, taskId);
            return signal.aborted || marker !== undefined ? `stopped by ${marker?.requestedBy ?? 'a controller request'}` : undefined;
          },
          includes: (step) => inFlow(context.task?.flow ?? DEFAULT_FLOW, step.name) && !(step.name === implementerOf(context.task?.flow) && codeStands(context)),
        });
      } catch (err) {
        ending = {
          kind: 'aborted',
          step: 'task-pipeline',
          reason: `${HARNESS_ERROR_PREFIX} in the task pipeline`,
          detail: err instanceof Error ? (err.stack ?? err.message) : String(err),
        };
      }

      let relaunch: { startAt: string; keepResults: boolean } | undefined;
      if (ending.kind === 'stopped' && ending.status === 'blocked') {
        relaunch = await readEscalation(deps.factory.home, taskId).then((record) => record?.relaunch, () => undefined);
      }
      const exit = await exitRoutine({ deps, tasks, thread, taskId, ending, run, logStart, workspacePath: ctx?.workspace?.path, metrics: ctx?.metrics, ...(relaunch !== undefined ? { relaunch } : {}) });
      activeTasks.delete(taskId);
      closeRunSignal(taskId);
      const result: TaskRunResult = {
        taskId,
        ending,
        runDir: run?.path,
        status: exit.status,
        harnessError: isHarnessError(ending) || exit.errors.length > 0 || startErrors.length > 0,
        exitErrors: [...startErrors, ...exit.errors],
      };
      if (relaunch !== undefined && exit.status !== 'discarded') {
        // The controller halted the task to run it again: the next run keeps this one's dispatcher slot.
        await (async () => {
          const record = await readEscalation(deps.factory.home, taskId);
          if (record !== undefined) await writeEscalation(deps.factory.home, taskId, { ...record, relaunch: undefined });
        })().catch(() => undefined);
        return pipeline.run(taskId, thread, { startAt: relaunch.startAt, keepResults: relaunch.keepResults });
      }
      const cause = failureCause(ending);
      if (cause !== undefined) {
        try {
          deps.bus?.publish('job.failed', {
            taskId,
            project: deps.project.name,
            thread: { channel: thread.channel, threadTs: thread.threadTs },
            ending,
            status: result.status,
            runDir: result.runDir,
            harnessError: result.harnessError,
            exitErrors: result.exitErrors,
            cause,
            at: new Date().toISOString(),
          });
        } catch {
          // Publishing never fails the run.
        }
      }
      return result;
    },
  };
  return pipeline;
}
