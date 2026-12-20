import { shutdownButtons } from '../channel/buttons.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { callAgent, dataBlock, oneLine, projectVars } from '../agents/prompt.js';
import type { AgentCall } from '../agents/prompt.js';
import { createPullRequestStatusReader } from '../git/github.js';
import type { PullRequestStatusReader } from '../git/github.js';
import type { SessionControl } from '../session/manager.js';
import { earlierCode, isRunLive, lastRefusal, lastRunOf } from '../runs/diagnosis.js';
import type { EarlierCode } from '../runs/diagnosis.js';
import { clearStopMarker, readStopMarker, signalStop, writeStopMarker } from '../runs/stop.js';
import { CRITERION_METHODS, DEFAULT_FLOW, FLOW_NAMES, FLOWS, SKETCH_PLANS, flowLimits } from '../types.js';
import type { CriterionMethod, FlowName, RunContext, SdkTool, Step, StepResult, Task, TaskStatus } from '../types.js';
import { clearQuestion, overridesSchema, overridesText, readOrder, readQuestion, writeOrder, writeQuestion, writeShutdown } from '../work/order.js';
import type { RunOrder } from '../work/order.js';
import { clearSuspended, createWorkDir, readSuspended } from '../work/workdir.js';
import type { WorkDir } from '../work/workdir.js';
import { autoOverride, keepApprovedSketch } from './judge.js';
import { listOpenTasks } from './open-tasks.js';
import { openPullRequestUrl } from './revision.js';
import { controllableKeys, triggerMessage } from './router.js';
import { parseTaskSource } from './file.js';
import type { StatusReaction } from '../channel/status.js';
import type { ThreadArtifact } from './read-thread.js';

/**
 * The statuses of a task a controller may change or resume; the others are finished. A task left
 * `in-progress` by a run that died is accepted too (`isRunLive`).
 */
export const CONTROLLABLE_STATUSES: readonly TaskStatus[] = ['new', 'triaged', 'blocked', 'waiting', 'discarded'];

/** The task parameters `update_task` can change, each with the values it accepts. */
export const UPDATABLE = {
  auto: z.enum(['yes', 'no']),
  flow: z.enum(FLOW_NAMES),
} as const;

/**
 * What `judge` would have decided, given by the controller when a run starts after `judge`. A field
 * left out keeps the task's recorded value; `decisionProblems` refuses a run whose result is incomplete.
 */
export const decisionSchema = z.strictObject({
  reason: z.string().trim().min(1).describe('Why the task runs without the judge, in one sentence, from what the person said.'),
  flow: z.enum(FLOW_NAMES).optional().describe('The flow the task runs.'),
  sketch: z.enum(SKETCH_PLANS).optional().describe('Mock-ups before the build: none, single or options. one-shot needs none.'),
  signoff: z.enum(['yes', 'no']).optional().describe('Whether a person approves the plan before the build. one-shot needs no.'),
  criteria: z
    .array(z.strictObject({ method: z.enum(CRITERION_METHODS), text: z.string().trim().min(1) }))
    .min(1)
    .optional()
    .describe('The complete list of acceptance criteria; it replaces the recorded one.'),
  description: z.string().trim().min(1).optional().describe('The complete task description; it replaces the recorded one.'),
});
export type ControllerDecision = z.infer<typeof decisionSchema>;

const resumeShape = {
  key: z.string().describe('The task key, for example FAC-12.'),
  step: z.string().describe("The step to start at: `judge`, or a later step of the task's flow to go past the judge."),
  guidance: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('What the person wants done differently, complete and in their terms. Every agent of the run reads it.'),
  decision: decisionSchema.optional().describe('Only for a step after `judge`: what the judge would have decided.'),
  code: z.enum(['fresh', 'continue']).optional().describe("Required when get_task shows earlierCode: start from the base branch, or from the earlier run's code."),
  plan: z.enum(['keep', 'redo']).optional().describe('Only for step `judge`, and required when get_task shows a plan: keep the plan and its sign-offs, or make them again.'),
  overrides: overridesSchema.optional().describe('Execution limits and models for this task, only when the person asks for them or the last run failed on one.'),
};
const resumeSchema = z.strictObject(resumeShape);

/** A run the controller asked for; the harness starts it after the agent has finished. */
export interface ResumeRequest {
  taskId: string;
  /** The step the person asked for. */
  requested: string;
  /** The step the run starts at: `prepare` for a step after it (no worktree outlives a run). */
  startAt: string;
  /** The results of `startAt` and later steps stand (a new judgement that keeps the plan). */
  keepResults: boolean;
  decision?: ControllerDecision;
  order: RunOrder;
  /** The thread the task was filed from; the run happens there. */
  thread: { channel: string; threadTs: string };
}

/** A stop the controller recorded; the harness carries it out once the agent has finished with outcome done. */
export interface StopRequest {
  taskId: string;
  requestedBy: string;
  request: string;
}

export interface ControllerSession {
  keys: string[];
  requestedBy: string;
  /** The person's message, verbatim. */
  request: string;
  updates: string[];
  resumes: Map<string, ResumeRequest>;
  stops: Map<string, StopRequest>;
}

/** The `controller` artifact. */
export interface ControllerArtifact {
  /** `ask`: the agent needs an answer; nothing it recorded was carried out. */
  outcome: 'done' | 'ask';
  reply: string;
  updates: string[];
  resumes: ResumeRequest[];
  /** Runs stopped (FAC-28); optional so that older artifacts still read. */
  stops?: StopRequest[];
  costUsd: number;
}

export const controllerSchema = z.object({
  outcome: z.enum(['done', 'ask']),
  reply: z.string().trim().min(1),
  keys: z.array(z.string()).optional().describe('With outcome ask only: the exact task keys the question proposes to act on.'),
});

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

function flowOf(task: Task): FlowName {
  return task.flow ?? DEFAULT_FLOW;
}

/** The step a run for `step` starts at in `flow`: steps after `prepare` start at `prepare`. */
export function startStepFor(flow: FlowName, step: string): string {
  const steps = FLOWS[flow];
  // The revision flow's worktree is made by `pr-checkout`, as the other flows' is by `prepare` (FAC-24).
  const first = ['prepare', 'pr-checkout'].find((name) => steps.includes(name));
  return first !== undefined && steps.indexOf(step) > steps.indexOf(first) ? first : step;
}

/** The task as it would be with the decision applied. */
function decided(task: Task, decision: ControllerDecision | undefined): Task {
  return {
    ...task,
    ...(decision?.flow !== undefined ? { flow: decision.flow } : {}),
    ...(decision?.sketch !== undefined ? { sketch: decision.sketch } : {}),
    ...(decision?.signoff !== undefined ? { signoff: decision.signoff === 'yes' } : {}),
    ...(decision?.criteria !== undefined ? { acceptance: decision.criteria.map((c, i) => ({ n: i + 1, ...c })) } : {}),
  };
}

/**
 * Why a run of `task` (the decision applied) cannot start at `step`, a step after `judge`: what the
 * judge would have decided is missing or contradicts itself, or the run would pass over a plan or a
 * sign-off that does not exist. Empty when it can start.
 */
export async function decisionProblems(task: Task, step: string, work: WorkDir, hasTestCommand: boolean): Promise<string[]> {
  if (task.flow === undefined) return [`decision.flow is missing: the task has no recorded flow (${FLOW_NAMES.join(', ')})`];
  const flow = task.flow;
  const steps = FLOWS[flow];
  if (!steps.includes(step)) return [`${JSON.stringify(step)} is not a step of the ${flow} flow; valid steps: ${steps.join(', ')}`];
  if (flow === 'investigate' || flow === 'revision') return [];

  const problems: string[] = [];
  if (task.sketch === undefined) problems.push(`decision.sketch is missing: the task has none recorded (${SKETCH_PLANS.join(', ')})`);
  if (task.acceptance.length === 0) problems.push('decision.criteria is missing: the task has no acceptance criteria');
  else {
    const refused = autoOverride(task.acceptance, hasTestCommand);
    if (refused !== undefined) problems.push(`the acceptance criteria cannot be used: ${refused}`);
  }

  if (flow === 'one-shot') {
    if (task.sketch !== undefined && task.sketch !== 'none') problems.push(`one-shot makes no mock-ups but sketch is ${task.sketch}: give decision.sketch none, or use solution`);
    if (task.signoff === true) problems.push('one-shot has no sign-off but signoff is yes: give decision.signoff no if the person accepts that, or use solution');
    return problems;
  }

  const after = (name: string): boolean => steps.indexOf(step) > steps.indexOf(name);
  if (after('plan')) {
    if (!(await work.filled('spec'))) problems.push('there is no plan yet: start at plan, or use the one-shot flow');
    else if (task.signoff === undefined && !existsSync(join(work.path, 'spec.attach'))) problems.push('decision.signoff is missing: whether the plan needs a sign-off is undecided');
  }
  if (after('plan-sign-off') && task.signoff === true && !(await work.filled('signoff-plan'))) {
    problems.push('the plan is not approved: start at plan-sign-off, or give decision.signoff no if the person explicitly waives it');
  }
  if (after('sketch') && task.sketch !== undefined && task.sketch !== 'none') {
    if (!(await work.filled('sketches'))) problems.push('there are no mock-ups yet: start at sketch, or give decision.sketch none if the person explicitly waives them');
    else if (after('sketch-sign-off') && !(await work.filled('signoff-sketches'))) {
      problems.push('no mock-up is approved: start at sketch-sign-off, or give decision.sketch none if the person explicitly waives it');
    }
  }
  return problems;
}

/** Read-only access to GitHub for `list_tasks`; default the GitHub CLI. Tests pass a fake. */
export interface ControllerOptions {
  pullRequestStatus?: PullRequestStatusReader;
  /** Stops the factory watch process; absent outside the watch listener, where `shutdown_factory` refuses. */
  shutdown?: () => Promise<void>;
  /** Lists and ends interactive sessions; absent outside the Slack listener, where the session tools refuse. */
  sessions?: SessionControl;
}

/** Why the session tools and the `session` step refuse outside the Slack listener. */
export const NO_SESSIONS = 'interactive sessions need the Slack listener';

export const SHUTDOWN_QUESTION =
  'Are you sure you want to shut down the factory watch process completely? Click Confirm, or reply "yes" and mention me in this thread. Any other reply cancels.';

/** The task `raw` names in this project, or the error text. Normalising the key rules out paths. */
async function findTask(ctx: RunContext, raw: string): Promise<{ task: Task } | { error: string }> {
  const prefix = ctx.factory.taskPrefix;
  const match = new RegExp(`^${prefix}-(\\d+)$`, 'i').exec(raw.trim());
  if (match === null) return { error: `not a task key: ${raw} (expected ${prefix}-<number>)` };
  const key = `${prefix.toUpperCase()}-${Number(match[1])}`;
  let task: Task;
  try {
    task = await ctx.tasks.read(key);
  } catch {
    return { error: `task not found: ${key}` };
  }
  if (task.project !== ctx.project.name) return { error: `task not found: ${key}` };
  return { task };
}

/** The ten tools of the controller agent: `get_task`, `list_tasks`, `update_task`, `resume_task`, `stop_task`, `close_task`, `reopen_task`, `shutdown_factory`, `list_sessions`, `terminate_session`. */
export function createControllerTools(ctx: RunContext, session: ControllerSession, options: ControllerOptions = {}): SdkTool[] {
  const lookup = (raw: string): Promise<{ task: Task } | { error: string }> => findTask(ctx, raw);

  /** Extra checks for a tool that changes something. */
  const mutable = async (task: Task, options: { resume?: boolean } = {}): Promise<string | undefined> => {
    if (!session.keys.includes(task.id)) {
      return `${task.id} is not named in the request or its thread; you may only change ${session.keys.join(', ') || '(no task)'}`;
    }
    if (await isRunLive(ctx.factory.home, task.id)) return `${task.id} has a run in flight; it can be changed or resumed when that run ends`;
    if (task.status === 'in-progress' && (await lastRunOf(ctx.factory.home, task.id))?.ended === 'crashed') return undefined;
    // A task with an open pull request can be resumed into the revision flow, and nothing else (FAC-24).
    if (options.resume === true && task.status === 'validation') return undefined;
    if (!CONTROLLABLE_STATUSES.includes(task.status)) {
      return `${task.id} is ${task.status}: only tasks that are ${CONTROLLABLE_STATUSES.join(', ')} can be changed or resumed`;
    }
    return undefined;
  };

  const getTask = tool(
    'get_task',
    'Reads a filed task of this project by its key (for example FAC-12): status, parameters, description, acceptance criteria, recent log, how its last run ended, why the judge turned it down, its plan, earlier code and standing order.',
    { key: z.string().describe('The task key, for example FAC-12.') },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const suspended = task.status === 'waiting' ? await readSuspended(createWorkDir(ctx.factory.home, task.id)).catch(() => undefined) : undefined;
      const work = createWorkDir(ctx.factory.home, task.id);
      const live = await isRunLive(ctx.factory.home, task.id);
      const last = await lastRunOf(ctx.factory.home, task.id);
      const refusal = await lastRefusal(ctx.factory.home, task.id);
      const code = live ? undefined : await earlierCode(ctx.factory.home, ctx.project, task);
      const order = await readOrder(work);
      const stopMarker = await readStopMarker(ctx.factory.home, task.id);
      const pullRequest = task.status === 'validation' ? await openPullRequestUrl(ctx.factory.home, task.id) : undefined;
      return ok(
        JSON.stringify(
          {
            id: task.id,
            title: task.title,
            type: task.type,
            status: task.status,
            auto: task.auto === undefined ? 'undecided' : task.auto ? 'yes' : 'no',
            flow: task.flow ?? `${DEFAULT_FLOW} (default)`,
            sketch: task.sketch ?? 'undecided',
            signoff: task.signoff === undefined ? 'undecided' : task.signoff ? 'yes' : 'no',
            description: task.description,
            acceptance: task.acceptance.map((c) => `${c.n}. [${c.method}] ${c.text}`),
            log: task.log.slice(-10),
            steps: task.status === 'validation' && pullRequest !== undefined ? FLOWS.revision : FLOWS[flowOf(task)],
            limits: { ...ctx.project.limits, ...flowLimits(flowOf(task), ctx.project.limits) },
            ...(live ? { lastRun: 'in flight' } : last === undefined ? {} : { lastRun: { ...last, ...(last.detail !== undefined ? { detail: last.detail.slice(-4000) } : {}) } }),
            ...(refusal === undefined ? {} : { judgeRefusal: refusal }),
            plan: (await work.filled('spec')) ? `exists, ${(await work.filled('signoff-plan')) ? 'approved' : 'not approved'}` : 'none',
            sketches: (await work.filled('sketches')) ? `exist, ${(await work.filled('signoff-sketches')) ? 'one approved' : 'none approved'}` : 'none',
            ...(task.status === 'validation' && pullRequest !== undefined ? { pullRequest } : {}),
            ...(code === undefined ? {} : { earlierCode: code }),
            ...(order === undefined ? {} : { standingOrder: order }),
            ...(stopMarker === undefined ? {} : { stoppedBy: { requestedBy: stopMarker.requestedBy, at: stopMarker.at } }),
            ...(suspended === undefined ? {} : { waitingAt: suspended.step, waitingFor: suspended.waitingFor }),
          },
          null,
          2,
        ),
      );
    },
  );

  const listTasks = tool(
    'list_tasks',
    'Lists the open tasks of this project (not done; closed (discarded) tasks only with includeClosed true): key, title, status, whether a run is in flight (active), what each waits for from a person (waitsFor, detail) and, for a task with a pull request, its failing checks and merge conflicts. Read-only.',
    { includeClosed: z.boolean().optional().describe('true to list closed (discarded) tasks too; default false.') },
    async (args) => {
      const reader = options.pullRequestStatus ?? createPullRequestStatusReader(ctx.project.repo);
      return ok(JSON.stringify(await listOpenTasks(ctx, reader, { includeClosed: args.includeClosed === true }), null, 2));
    },
  );

  // `field`, `value` and `step` are plain strings validated in the handler: the SDK's object schema
  // would silently drop an unknown key, and an invented field must be a real error.
  const updateTask = tool(
    'update_task',
    `Changes one parameter of a task. Allowed fields: ${Object.keys(UPDATABLE).join(', ')} (auto: yes|no; flow: ${FLOW_NAMES.join('|')}). Nothing else can be changed.`,
    {
      key: z.string().describe('The task key, for example FAC-12.'),
      field: z.string().describe(`One of: ${Object.keys(UPDATABLE).join(', ')}.`),
      value: z.string().describe('The new value.'),
    },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const refused = await mutable(task);
      if (refused !== undefined) return fail(refused);
      if (args.field === 'flow' && args.value === 'revision') {
        return fail('flow revision cannot be set with update_task: only resume_task starts a revision of a task in validation');
      }
      if (!Object.hasOwn(UPDATABLE, args.field)) {
        return fail(`field ${JSON.stringify(args.field)} cannot be updated; allowed fields: ${Object.keys(UPDATABLE).join(', ')}`);
      }
      const field = args.field as keyof typeof UPDATABLE;
      const parsed = UPDATABLE[field].safeParse(args.value);
      if (!parsed.success) {
        const allowed = UPDATABLE[field].options.join(', ');
        return fail(`${JSON.stringify(args.value)} is not a valid ${field}; allowed values: ${allowed}`);
      }
      const before = field === 'auto' ? (task.auto === undefined ? undefined : task.auto ? 'yes' : 'no') : task.flow;
      if (before === parsed.data) return ok(`${task.id}: ${field} is already ${parsed.data}; nothing changed`);
      if (session.resumes.has(task.id)) {
        return fail(`${task.id} already has a resume recorded; update before resuming (a change now could make the recorded step invalid)`);
      }
      await ctx.tasks.update(task.id, field === 'auto' ? { auto: parsed.data === 'yes' } : { flow: parsed.data as FlowName });
      const after = await ctx.tasks.read(task.id);
      const now = field === 'auto' ? (after.auto ? 'yes' : 'no') : after.flow;
      const line = `${field} ${now} (was ${before ?? 'undecided'})`;
      await ctx.tasks.appendLog(task.id, `controller: ${line}, asked by ${session.requestedBy}`);
      session.updates.push(`${task.id}: ${line}`);
      return ok(`${task.id}: ${line}`);
    },
  );

  const resumeTask = tool(
    'resume_task',
    "Records that a task is to run again. Nothing runs until you have finished with outcome done; the harness then starts the run. At step `judge` the judge decides again. At a later step the judge is passed over, and the task's recorded decision completed by `decision` must be whole. Call it again for the same task to replace the recorded run.",
    resumeShape,
    async (args) => {
      // The SDK validates the shape too; a second check here makes every unknown field an error.
      const parsed = resumeSchema.safeParse(args);
      if (!parsed.success) {
        return fail(`nothing recorded:\n${parsed.error.issues.map((i) => `- ${i.path.join('.') || 'arguments'}: ${i.message}`).join('\n')}`);
      }
      const { guidance, decision, code, plan, overrides } = parsed.data;
      const found = await lookup(parsed.data.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      const refused = await mutable(task, { resume: true });
      if (refused !== undefined) return fail(refused);
      if (session.stops.has(task.id)) return fail(`${task.id} has a stop recorded; stop and resume are separate requests`);
      const source = parseTaskSource(task.source);
      if (source === undefined || source.thread.channel !== ctx.thread.channel) {
        return fail(`${task.id} was not filed from a thread of this channel; it cannot be resumed from here`);
      }

      const home = ctx.factory.home;
      const step = parsed.data.step.trim();
      const work = createWorkDir(home, task.id);
      const refusal = await lastRefusal(home, task.id);
      const standing = await readOrder(work);
      const result = decided(task, decision);
      const problems: string[] = [];
      const validating = task.status === 'validation';
      if (validating && (await openPullRequestUrl(home, task.id)) === undefined) {
        return fail(`${task.id} has no open pull request; a task in validation can only be revised through one`);
      }
      if (!validating && decision?.flow === 'revision') problems.push(`decision.flow revision applies to a task in validation with an open pull request only; ${task.id} is ${task.status}`);

      if (step === 'judge') {
        if (decision !== undefined) problems.push('decision contradicts step judge, which decides itself: put what the person said in guidance, or start at a later step');
        const planned = !validating && (await work.filled('spec'));
        if (validating && plan !== undefined) problems.push('plan does not apply to a task in validation');
        if (planned && plan === undefined) problems.push('plan is missing: the task has a plan; say keep or redo');
        if (!planned && plan !== undefined) problems.push('plan does not apply: the task has no plan');
        // The judge must not be asked the same question over and over.
        if (refusal !== undefined && standing?.from === 'judge' && (guidance === undefined || guidance === standing.guidance)) {
          problems.push('the judge already refused this very request: add guidance that answers its refusal, start at a later step if the person overrules it, or ask the person');
        }
      } else {
        if (plan !== undefined) problems.push('plan applies to step judge only: a later start step already says what is made again');
        if (task.auto !== true && decision === undefined) {
          problems.push(`decision is missing: the judge ${task.auto === false ? 'turned this task down' : 'has not judged this task'}, so going past it needs a decision with a reason`);
        }
        if (validating && result.flow !== 'revision') problems.push(`${task.id} is validation: only the revision flow can run on it; give decision.flow revision`);
        problems.push(...(await decisionProblems(result, step, work, ctx.project.commands.test !== undefined)));
      }

      const earlier: EarlierCode | undefined = validating ? undefined : await earlierCode(home, ctx.project, task);
      const steps = FLOWS[flowOf(result)];
      const needsCode = steps.includes('implement') && steps.indexOf(step) > steps.indexOf('implement');
      if (validating) {
        if (code !== undefined) problems.push('code does not apply to a task in validation: the revision starts from the pull request branch');
      } else if (earlier === undefined) {
        if (code === 'continue') problems.push('there is no earlier code to continue from');
        else if (needsCode) problems.push(`there is no earlier code to run ${step} on: start at prepare`);
      } else if (code === undefined && steps.includes('implement')) {
        problems.push(`code is missing: run ${earlier.run} left ${earlier.commits} commit(s); say fresh or continue`);
      } else if (code === 'fresh' && needsCode) {
        problems.push(`${step} needs code to work on: use code continue, or start at prepare`);
      }
      if (problems.length > 0) return fail(`${task.id}: nothing recorded:\n${problems.map((p) => `- ${p}`).join('\n')}`);

      const order: RunOrder = {
        from: step,
        requestedBy: session.requestedBy,
        request: session.request,
        ...(guidance !== undefined ? { guidance } : {}),
        ...(task.auto === false && refusal !== undefined ? { refusal } : {}),
        ...(overrides !== undefined && overridesText(overrides) !== '' ? { overrides } : {}),
        ...(code === 'continue' && earlier !== undefined ? { continueFrom: { run: earlier.run, branch: earlier.branch } } : {}),
      };
      const startAt = step === 'judge' ? 'judge' : startStepFor(flowOf(result), step);
      const resume: ResumeRequest = {
        taskId: task.id,
        requested: step,
        startAt,
        keepResults: step === 'judge' && (validating || plan !== 'redo'),
        ...(decision !== undefined ? { decision } : {}),
        order,
        thread: source.thread,
      };
      session.resumes.set(task.id, resume);
      const notes = [`${task.id}: recorded, will run when you are done:`, ...resumeLines(resume)];
      if (steps.indexOf(startAt) <= steps.indexOf('plan') && existsSync(join(work.path, 'spec.attach'))) {
        notes.push('The task has an attached spec; it still stands and plan will pass over it.');
      }
      return ok(notes.join('\n'));
    },
  );

  const stopTask = tool(
    'stop_task',
    "Records that a task's run in flight is to be stopped and the task set to blocked. Nothing happens until you finish with outcome done. The task then stays blocked until a later request resumes it with resume_task.",
    { key: z.string().describe('The task key, for example FAC-12.') },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      if (!session.keys.includes(task.id)) {
        return fail(`${task.id} is not named in the request or its thread; you may only change ${session.keys.join(', ') || '(no task)'}`);
      }
      if (task.status === 'done' || task.status === 'discarded' || task.status === 'validation') {
        return fail(`${task.id} is ${task.status}: it is finished, there is no run to stop`);
      }
      if (!(await isRunLive(ctx.factory.home, task.id))) return fail(`${task.id} has no run in flight; nothing to stop`);
      if (session.resumes.has(task.id)) return fail(`${task.id} already has a resume recorded; stop and resume are separate requests`);
      session.stops.set(task.id, { taskId: task.id, requestedBy: session.requestedBy, request: session.request });
      return ok(`${task.id}: recorded, its run will be stopped when you are done`);
    },
  );

  /** Shows the status on the task's own thread; a failure goes to the task log and fails nothing. */
  const showStatus = async (task: Task, status: StatusReaction): Promise<void> => {
    const source = parseTaskSource(task.source);
    if (source === undefined) return;
    try {
      await ctx.channel.setStatus?.(source.thread, status);
    } catch (err) {
      await ctx.tasks.appendLog(task.id, `status reaction failed: ${err instanceof Error ? err.message : String(err)}`).catch(() => undefined);
    }
  };

  const closeTask = tool(
    'close_task',
    'Closes a task: sets its status to discarded, so that it is not implemented. It takes effect at once and stands, also when you finish with outcome ask. A waiting or queued run is cancelled. Refuses a task with a run in flight (stop it first), in validation (close its pull request first) or done. Close only tasks the person confirmed by key.',
    { key: z.string().describe('The task key, for example FAC-12.'), reason: z.string().describe('Why the task is closed, in one sentence.') },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      if (!session.keys.includes(task.id)) {
        return fail(`${task.id} is not named in the request or its thread; you may only change ${session.keys.join(', ') || '(no task)'}`);
      }
      if (task.status === 'discarded') return ok(`${task.id} is already discarded; nothing changed`);
      if (task.status === 'validation') return fail(`${task.id} is in validation: it has an open pull request; close its pull request first`);
      if (task.status === 'done') return fail(`${task.id} is done; nothing to close`);
      const refused = await mutable(task);
      if (refused !== undefined) return fail(refused);
      if (session.resumes.has(task.id)) return fail(`${task.id} already has a resume recorded; close and resume are separate requests`);
      if (session.stops.has(task.id)) return fail(`${task.id} has a stop recorded; close and stop are separate requests`);
      const reason = oneLine(args.reason, 400).trim();
      if (reason === '') return fail('give a reason');
      await ctx.tasks.update(task.id, { status: 'discarded' });
      await showStatus(task, 'rejected');
      await clearSuspended(createWorkDir(ctx.factory.home, task.id));
      const cancelled = ctx.cancelJob?.(task.id) === true;
      await ctx.tasks.appendLog(task.id, `controller: closed — ${reason}, asked by ${session.requestedBy}`);
      if (cancelled) await ctx.tasks.appendLog(task.id, 'controller: pending run cancelled, its slot freed');
      session.updates.push(`${task.id}: closed (was ${task.status})`);
      return ok(`${task.id}: closed (was ${task.status})${cancelled ? '; its suspended or queued run is cancelled' : ''}`);
    },
  );

  const reopenTask = tool(
    'reopen_task',
    'Sets a closed (discarded) task back to triaged. It starts no run; use resume_task to run it.',
    { key: z.string().describe('The task key, for example FAC-12.'), reason: z.string().describe('Why the task is reopened, in one sentence.') },
    async (args) => {
      const found = await lookup(args.key);
      if ('error' in found) return fail(found.error);
      const { task } = found;
      if (!session.keys.includes(task.id)) {
        return fail(`${task.id} is not named in the request or its thread; you may only change ${session.keys.join(', ') || '(no task)'}`);
      }
      if (task.status !== 'discarded') return ok(`${task.id} is ${task.status}, not discarded; nothing changed`);
      const refused = await mutable(task);
      if (refused !== undefined) return fail(refused);
      if (session.resumes.has(task.id)) return fail(`${task.id} already has a resume recorded; reopen and resume are separate requests`);
      const reason = oneLine(args.reason, 400).trim();
      if (reason === '') return fail('give a reason');
      await ctx.tasks.update(task.id, { status: 'triaged' });
      await showStatus(task, 'reported');
      await ctx.tasks.appendLog(task.id, `controller: reopened — ${reason}, asked by ${session.requestedBy}`);
      session.updates.push(`${task.id}: reopened (was discarded)`);
      return ok(`${task.id}: reopened (was discarded)`);
    },
  );

  const shutdownFactory = tool(
    'shutdown_factory',
    'Asks the person to confirm shutting down the whole factory watch process. It posts an "are you sure" message and shuts nothing down; the harness checks the reply itself. Call it only when the person asks to shut down or stop the whole factory.',
    {},
    async () => {
      if (options.shutdown === undefined) return fail('this factory is not running under the watch listener; there is nothing to shut down');
      await writeShutdown(ctx.factory.home, ctx.thread, { requestedBy: session.requestedBy, askedAt: new Date().toISOString() });
      await ctx.channel.post(ctx.thread, SHUTDOWN_QUESTION, { buttons: shutdownButtons() });
      return ok('The confirmation question is posted. Nothing is shut down until the person replies "yes". Finish with outcome done and a short reply.');
    },
  );

  const sameThread = (a: { channel: string; threadTs: string }, b: { channel: string; threadTs: string }): boolean =>
    a.channel === b.channel && a.threadTs === b.threadTs;

  const listSessions = tool(
    'list_sessions',
    'Lists the interactive sessions open in the Slack listener for this project: thread (channel and threadTs), model, who started it, last activity, turns, pending messages, whether a turn is running, and which one is your own. It only reads.',
    {},
    async () => {
      if (options.sessions === undefined) return fail(NO_SESSIONS);
      const open = options.sessions.list().filter((s) => s.project === ctx.project.name);
      if (open.length === 0) return ok('No interactive sessions are open.');
      const rows = open.map((s) => ({
        channel: s.thread.channel,
        threadTs: s.thread.threadTs,
        model: s.model,
        startedBy: s.startedBy,
        startedAt: s.startedAt,
        lastActivityAt: s.lastActivityAt,
        turns: s.turns,
        pending: s.pending,
        busy: s.busy,
        current: sameThread(s.thread, ctx.thread),
      }));
      return ok(JSON.stringify(rows, null, 2));
    },
  );

  const terminateSession = tool(
    'terminate_session',
    'Ends one open interactive session at once: its thread is told and its messages no longer go to the agent. Take channel and threadTs from list_sessions. Not for shutting down the factory or stopping a task run.',
    { channel: z.string().describe('The session thread channel, from list_sessions.'), threadTs: z.string().describe('The session thread ts, from list_sessions.') },
    async (args) => {
      if (options.sessions === undefined) return fail(NO_SESSIONS);
      const thread = { channel: args.channel.trim(), threadTs: args.threadTs.trim() };
      if (sameThread(thread, ctx.thread)) return fail('this is the session you are in; set close to true in your answer to end it');
      const notOpen = `no interactive session is open in ${thread.channel}/${thread.threadTs}; nothing changed`;
      const found = options.sessions.list().find((s) => s.project === ctx.project.name && sameThread(s.thread, thread));
      if (found === undefined) return fail(notOpen);
      let by = session.requestedBy;
      try {
        by = (await ctx.channel.userName?.(session.requestedBy)) ?? by;
      } catch {
        by = session.requestedBy;
      }
      const ended = await options.sessions.terminate(thread, by);
      if (!ended) return fail(notOpen);
      return ok(`Interactive session in ${thread.channel}/${thread.threadTs} ended; its thread is told.`);
    },
  );

  return [getTask, listTasks, updateTask, resumeTask, stopTask, closeTask, reopenTask, shutdownFactory, listSessions, terminateSession] as unknown as SdkTool[];
}

/** The controller's agent call: its tools, its output schema and the prompt vars. */
export function buildControllerCall(
  ctx: RunContext,
  session: ControllerSession,
  input: { message: unknown; thread: unknown; question: string | undefined; keys: string[] },
  options: ControllerOptions = {},
): AgentCall<z.infer<typeof controllerSchema>> {
  return {
    step: 'controller',
    access: 'none',
    tools: createControllerTools(ctx, session, options),
    schema: controllerSchema,
    vars: {
      ...projectVars(ctx.project),
      message: dataBlock('message', JSON.stringify(input.message, null, 2)),
      thread: dataBlock('thread', JSON.stringify(input.thread, null, 2)),
      question: input.question === undefined ? 'None.' : dataBlock('question', input.question),
      keys: input.keys.join(', '),
      flows: flowsText(),
    },
  };
}

/** The flows and their steps, one line each, for the prompt. */
function flowsText(): string {
  return FLOW_NAMES.map((name) => `- ${name}: ${FLOWS[name].join(', ')}`).join('\n');
}

/** Carries out one recorded run request: the decision on the task, then the order for its next run. */
export async function applyResume(ctx: RunContext, resume: ResumeRequest): Promise<void> {
  const { taskId, decision, order } = resume;
  const work = createWorkDir(ctx.factory.home, taskId);
  if (resume.requested !== 'judge') {
    const before = await ctx.tasks.read(taskId);
    await ctx.tasks.update(taskId, {
      auto: true,
      ...(decision?.flow !== undefined ? { flow: decision.flow } : {}),
      ...(decision?.sketch !== undefined ? { sketch: decision.sketch } : {}),
      ...(decision?.signoff !== undefined ? { signoff: decision.signoff === 'yes' } : {}),
      ...(decision?.description !== undefined ? { description: decision.description } : {}),
    });
    if (decision?.criteria !== undefined) {
      const criteria: { method: CriterionMethod; text: string }[] = decision.criteria.map((c) => ({ method: c.method, text: oneLine(c.text, 1000) }));
      await keepApprovedSketch(work, criteria);
      await ctx.tasks.setAcceptance(taskId, criteria);
    }
    if (decision !== undefined) {
      const over = before.auto === false ? 'judge overruled' : 'judge passed over';
      await ctx.tasks.appendLog(taskId, `controller: ${over} — ${decisionText(decision)}, asked by ${order.requestedBy}`);
    }
  }
  await clearStopMarker(ctx.factory.home, taskId);
  await writeOrder(work, order);
  await ctx.tasks.appendLog(taskId, `controller: run from ${resume.requested}, asked by ${order.requestedBy}${order.guidance !== undefined ? ` — ${oneLine(order.guidance, 400)}` : ''}`);
}

/** Carries out one recorded stop: the marker, the signal to the run of this process, the log line. */
export async function applyStop(ctx: RunContext, stop: StopRequest): Promise<void> {
  const home = ctx.factory.home;
  // The run may have ended since the tool checked; a marker then would keep a finished task blocked.
  if (!(await isRunLive(home, stop.taskId))) {
    await ctx.tasks.appendLog(stop.taskId, `controller: stop skipped, the run had ended, asked by ${stop.requestedBy}`);
    return;
  }
  await writeStopMarker(home, stop.taskId, { requestedBy: stop.requestedBy, request: stop.request, at: new Date().toISOString() });
  signalStop(stop.taskId);
  await ctx.tasks.appendLog(stop.taskId, `controller: run stopped, task blocked, asked by ${stop.requestedBy}`);
}

/** A decision on one line. */
function decisionText(decision: ControllerDecision): string {
  const fields = [
    decision.flow !== undefined ? `flow ${decision.flow}` : undefined,
    decision.sketch !== undefined ? `sketch ${decision.sketch}` : undefined,
    decision.signoff !== undefined ? `signoff ${decision.signoff}` : undefined,
    decision.criteria !== undefined ? `${decision.criteria.length} new acceptance criteria` : undefined,
    decision.description !== undefined ? 'new description' : undefined,
  ].filter((f) => f !== undefined);
  return [...fields, oneLine(decision.reason)].join(', ');
}

/** What a recorded run will do, one line per fact. */
export function resumeLines(resume: ResumeRequest): string[] {
  const { order, decision } = resume;
  const lines = [`- Resuming ${resume.taskId} from ${resume.requested}${resume.requested === 'judge' ? ' (it decides again)' : ''}`];
  if (decision !== undefined) lines.push(`  - Without the judge: ${decisionText(decision)}`);
  if (order.guidance !== undefined) lines.push(`  - Guidance: ${oneLine(order.guidance)}`);
  if (order.overrides !== undefined) lines.push(`  - For this task: ${overridesText(order.overrides)}`);
  if (order.continueFrom !== undefined) lines.push(`  - Continues from the code of run ${order.continueFrom.run}`);
  return lines;
}

/**
 * The `controller` step: an agent whose only tools are `get_task`, `list_tasks`, `update_task`,
 * `resume_task`, `stop_task`, `close_task` and `reopen_task` reports on and operates filed tasks for a person. `resume_task` validates and records; once the agent has finished
 * with outcome `done` the step applies each decision and writes each order, and the thread pipeline
 * starts the runs. With outcome `ask` nothing recorded is carried out and the question is kept, so
 * that the answer in the thread comes back here (FACTORY_SPEC §4.2).
 */
export function createControllerStep(options: ControllerOptions = {}): Step {
  return {
  name: 'controller',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    const message = triggerMessage(thread.messages, ctx.mentionTs);
    if (message === undefined) return { kind: 'stop', reason: 'nothing to act on' };
    const asked = await readQuestion(ctx.factory.home, ctx.thread);
    const keys = await controllableKeys(ctx, thread.messages, message, asked);
    const session: ControllerSession = { keys, requestedBy: message.user, request: message.text, updates: [], resumes: new Map(), stops: new Map() };

    const called = await callAgent(ctx, buildControllerCall(ctx, session, { message, thread: thread.messages, question: asked?.question, keys }, options));
    if (!called.ok) {
      const result = called.result;
      if (result.kind === 'abort' && session.updates.length > 0) {
        return { ...result, reason: `${result.reason} (changes already made: ${session.updates.join('; ')})` };
      }
      return result;
    }

    const { outcome, reply } = called.output;
    const resumes = outcome === 'ask' ? [] : [...session.resumes.values()];
    const stops = outcome === 'ask' ? [] : [...session.stops.values()];
    for (const stop of stops) await applyStop(ctx, stop);
    for (const resume of resumes) await applyResume(ctx, resume);
    if (outcome === 'ask') {
      const proposed: string[] = [];
      for (const k of called.output.keys ?? []) {
        const found = await findTask(ctx, k);
        if ('task' in found) proposed.push(found.task.id.toUpperCase());
      }
      await writeQuestion(ctx.factory.home, ctx.thread, { question: reply, keys: [...new Set([...keys, ...proposed])] });
    }
    else await clearQuestion(ctx.factory.home, ctx.thread);

    const artifact: ControllerArtifact = { outcome, reply, updates: session.updates, resumes, stops, costUsd: called.costUsd };
    await ctx.run.write('controller', artifact);
    return { kind: 'continue' };
  },
  };
}

export const controllerStep: Step = createControllerStep();

/** The thread message for a controller run: the reply, each change, each run started. */
export function controllerMessage(artifact: ControllerArtifact, current: { channel: string; threadTs: string }): string {
  const lines: string[] = [artifact.reply.trim()];
  for (const update of artifact.updates) lines.push(`- Changed ${update}`);
  for (const stop of artifact.stops ?? []) {
    lines.push(`- Stopping ${stop.taskId}: its run ends at the current step; it stays blocked until a controller request resumes it`);
  }
  for (const resume of artifact.resumes) {
    lines.push(...resumeLines(resume));
    if (elsewhere(resume, current)) lines.push(`  - Replies will appear in its own thread (${resume.thread.threadTs})`);
  }
  if (artifact.outcome === 'ask') lines.push('Nothing was started. Mention me with your answer here.');
  return lines.filter((l) => l !== '').join('\n');
}

/** True when the task's own thread is not the one the request came from. */
export function elsewhere(resume: ResumeRequest, current: { channel: string; threadTs: string }): boolean {
  return resume.thread.channel !== current.channel || resume.thread.threadTs !== current.threadTs;
}
