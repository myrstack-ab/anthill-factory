import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { createDetachedWorktree, ensureClone, git, quoteArg, worktreePath } from '../git/workspace.js';
import { flowRefusal, flowsFor, isFactoryProject } from '../factory-project.js';
import { CRITERION_METHODS, FLOW_NAMES, SKETCH_PLANS, flowLimits } from '../types.js';
import type { CriterionMethod, FlowName, RunContext, SizeLimits, SketchPlan, Step, StepResult, Task } from '../types.js';
import type { TaskUpdate } from '../tasks/store.js';
import { approvedSketchCriterion, readSignoffSlot } from '../work/slots.js';
import type { WorkDir } from '../work/workdir.js';
import { stepTimeoutMs } from './gates.js';
import { openPullRequestUrl } from './revision.js';
import { recordSession } from './session.js';
import type { ThreadArtifact } from './read-thread.js';

/** The judge's answer; the flow it may name depends on the project (`flowsFor`). */
export function judgeSchemaFor(isFactory: boolean) {
  return judgeShape(flowsFor(isFactory) as [FlowName, ...FlowName[]]);
}

function judgeShape<F extends [FlowName, ...FlowName[]]>(flows: F) {
  return z.object({
  auto: z.boolean(),
  reason: z.string(),
  criteria: z.array(z.object({ method: z.enum(CRITERION_METHODS), text: z.string() })),
  /** The task description revised from the thread; left out when the description stands. */
  description: z.string().optional(),
  /** The route (FACTORY_SPEC §4.5): the `sketch` plan field as the agent decides it. */
  plan: z.object({ sketch: z.enum(SKETCH_PLANS), reason: z.string() }),
  /** The flow (FACTORY_SPEC §4.2): the sequence of steps the task runs. */
  flow: z.object({ name: z.enum(flows), reason: z.string() }),
  });
}

export const judgeSchema = judgeShape(FLOW_NAMES as unknown as [FlowName, ...FlowName[]]);
export type JudgeOutput = z.infer<typeof judgeSchema>;

/**
 * The `judge` artifact: the decision as recorded on the task. `auto` and
 * `reason` differ from the agent's own answer (`agent`) when the harness
 * overruled an `auto: true` that breaks a rule it can check itself.
 * `description` is the revised description the step wrote to the task; it is
 * absent when the description was left as it was.
 */
export interface JudgeArtifact {
  auto: boolean;
  reason: string;
  criteria: { method: CriterionMethod; text: string }[];
  agent: { auto: boolean; reason: string };
  costUsd: number;
  description?: string;
  /** The `sketch` field after the step (decided by a person, by this run, or still undecided) and what this run wrote. */
  plan: { sketch?: SketchPlan; written: PlanDecision | null };
  /** The flow on the task after the step, what this run wrote, and the agent's own answer. */
  flow: { name?: FlowName; written: FlowDecision | null; agent?: { name: FlowName; reason: string } };
}

/** The flow one `judge` run wrote to a task. */
export interface FlowDecision {
  flow: FlowName;
  reason: string;
}

/**
 * The flow `judge` writes (FACTORY_SPEC §4.2). A decided `task.flow` stands; no answer writes nothing;
 * an answer of `one-shot` becomes `solution` when mock-ups (`sketch` single or options) or a sign-off
 * are due, which one-shot would drop; otherwise the answer is used.
 */
export function flowDecision(
  task: Pick<Task, 'flow' | 'signoff'> & { status?: Task['status'] },
  answer: { name: FlowName; reason: string } | undefined,
  sketch: SketchPlan | undefined,
  prUrl?: string,
): FlowDecision | undefined {
  // A task with an open pull request runs the revision flow or nothing (FAC-24), even over a decided flow.
  if (task.status === 'validation' && prUrl !== undefined) {
    if (answer?.name !== 'revision') return undefined;
    return { flow: 'revision', reason: answer.reason.replace(/\s+/g, ' ').trim() || 'no reason given' };
  }
  if (task.flow !== undefined || answer === undefined) return undefined;
  const reason = answer.reason.replace(/\s+/g, ' ').trim() || 'no reason given';
  if (answer.name === 'revision') return { flow: 'solution', reason: 'no open pull request to revise' };
  if (answer.name === 'one-shot' && (sketch === 'single' || sketch === 'options' || task.signoff === true)) {
    return { flow: 'solution', reason: `mock-ups or a sign-off are due, which one-shot skips; the judge said: ${reason}` };
  }
  return { flow: answer.name, reason };
}

/** The plan field one `judge` run wrote to a task, and the Plan entry it appended. */
export interface PlanDecision {
  sketch: SketchPlan;
  entry: string;
}

/** The agent's plan answer. */
export interface PlanAnswer {
  sketch: SketchPlan;
  reason: string;
}

/**
 * The plan field `judge` writes (FACTORY_SPEC §4.5): `sketch`, from the agent's answer, only when it
 * is undecided. Returns undefined when nothing is written (the field is decided, or there is no
 * answer). The Plan entry reads `sketch: <value> — <reason>`.
 */
export function planDecision(task: Pick<Task, 'sketch'>, answer: PlanAnswer | undefined): PlanDecision | undefined {
  if (task.sketch !== undefined || answer === undefined) return undefined;
  const reason = answer.reason.replace(/\s+/g, ' ').trim() || 'no reason given';
  return { sketch: answer.sketch, entry: `sketch: ${answer.sketch} — ${reason}` };
}

/**
 * The factory's clone of the project, fetched and checked out detached at `origin/<base>`
 * (FACTORY_SPEC §4.2): what `judge`, `plan` and `sketch` read.
 */
export async function cloneAtBase(ctx: RunContext, remote: string | undefined): Promise<string> {
  const timeoutMs = stepTimeoutMs(ctx);
  const repo = await ensureClone({
    home: ctx.factory.home,
    project: ctx.project.name,
    repo: ctx.project.repo,
    timeoutMs,
    ...(remote !== undefined ? { remote } : {}),
  });
  // The task's own detached worktree: no step checks out the shared clone, so parallel runs never share a tree.
  // A thread run with no task (a question) gets a worktree named for the mention; `investigate` removes it.
  const owner = ctx.task?.id ?? `thread-${ctx.mentionTs ?? ctx.thread.threadTs}`;
  const path = worktreePath(ctx.factory.home, owner, 'base');
  const target = `origin/${ctx.project.base}`;
  if (existsSync(join(path, '.git'))) {
    await git(path, `checkout --detach --force ${quoteArg(target)}`, timeoutMs);
  } else {
    await createDetachedWorktree(repo, path, target);
  }
  return path;
}

/** The task's `sketch` field and Plan entries as the judge prompt shows them. */
export function planFieldsText(task: Pick<Task, 'sketch' | 'plan' | 'flow'>, limits: SizeLimits | undefined, isFactory: boolean, prUrl?: string): string {
  const size = (flow: FlowName): string => {
    const l = flowLimits(flow, limits!);
    return `${flow}: at most ${l.files} files and ${l.lines} lines added plus removed`;
  };
  const lines = [
    task.flow === undefined
      ? '- `flow`: undecided — decide it.'
      : `- \`flow\`: ${task.flow} — decided; it stands whatever you answer.`,
    task.sketch === undefined
      ? '- `sketch`: undecided — decide it.'
      : `- \`sketch\`: ${task.sketch} — decided; it stands whatever you answer.`,
  ];
  if (prUrl !== undefined) {
    lines.push(`- The task has an open pull request ${prUrl}. Answer \`revision\` to revise it; any other flow stops the run.`);
  }
  if (limits !== undefined) {
    const flows = (task.flow === undefined ? flowsFor(isFactory) : [task.flow]).filter((f) => f !== 'investigate' && f !== 'revision');
    if (flows.length > 0) lines.push('', 'Size limits for one change:', ...flows.map((f) => `- ${size(f)}`));
  }
  if (task.plan !== undefined && task.plan.length > 0) {
    lines.push('', 'Earlier Plan entries:', ...task.plan.map((entry) => `- ${entry}`));
  }
  return lines.join('\n');
}

/** What `factory-debug` is, for the judge prompt of the factory's own project. */
const FACTORY_FLOWS_TEXT = `- \`factory-debug\` — a request to debug or diagnose what went wrong in an interaction with the factory in a Slack thread (a link to the thread, or "this thread"): a failed run, a wrong answer, a stuck task. An agent reads the thread and the data files of its runs, then fixes the problem itself when the diagnosis is unambiguous and the fix is small, local and low-risk, or else files its findings with suggested next steps. Answer \`sketch: none\`, write criteria that either a fix or a filed diagnosis can meet, and keep any Slack link in the description. A plain question about the code is \`investigate\`, not this flow.`;

/** The vars of the judge prompt. */
export function judgeVars(ctx: RunContext, task: Task, messages: unknown, isFactory: boolean, prUrl?: string): Record<string, string> {
  return {
    ...projectVars(ctx.project),
    task: taskBlock(task),
    thread: dataBlock('thread', JSON.stringify(messages, null, 2)),
    planFields: planFieldsText(task, ctx.project.limits, isFactory, prUrl),
    factoryFlows: isFactory ? `\n${FACTORY_FLOWS_TEXT}\n` : '',
  };
}

export interface JudgeOptions {
  /** Clone source used when the factory has no clone of the project yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
}

/**
 * Why an `auto: true` cannot stand, from the rules of spec §7.1 the harness
 * can check without a model; undefined when it stands.
 */
export function autoOverride(criteria: readonly { method: CriterionMethod }[], hasTestCommand: boolean): string | undefined {
  if (!criteria.some((c) => c.method === 'test' || c.method === 'inspect')) {
    return 'no acceptance criterion can be checked by a test or by reading the diff';
  }
  if (!hasTestCommand && criteria.some((c) => c.method === 'test')) {
    return 'a criterion needs an automated test and the project has no test command';
  }
  return undefined;
}

/** Adds the criterion of an approved sketch to a replaced list of criteria when it is missing. */
export async function keepApprovedSketch(work: WorkDir, criteria: { method: CriterionMethod; text: string }[]): Promise<void> {
  const signoff = await readSignoffSlot(work, 'signoff-sketches');
  if (signoff?.subject !== 'sketches' || signoff.option === undefined || signoff.round === undefined) return;
  const text = approvedSketchCriterion(signoff.option, signoff.round);
  if (!criteria.some((c) => c.text === text)) criteria.push({ method: 'human', text });
}

/**
 * The `judge` step: an agent with read access to the project clone (checked
 * out at `origin/<base>`) reads the task and the current thread (spec §3),
 * writes the acceptance criteria and decides `auto`; it may revise the task's
 * description from the thread. The step reads the thread from the channel and
 * writes it as the artifact `thread`, records criteria, `auto` and a revised
 * description on the task, sets it `triaged` and logs the decision; `auto: no`
 * stops the run with the reason. It also decides the plan field `sketch` when it
 * is undecided (`planDecision`, FACTORY_SPEC §4.5) and appends a dated Plan entry
 * when it wrote it. When the `signoff-sketches` slot holds an approved sketch, its
 * `[human]` criterion is kept in the criteria. After an `ok` call it writes the `judge` session
 * record (not resumable), whose reads and searches `survey` starts from (SURVEY_SPEC.md §6).
 */
export function createJudgeStep(options: JudgeOptions = {}): Step {
  return {
    name: 'judge',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('judge: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;

      const isFactory = isFactoryProject(ctx.project);
      const messages = (await ctx.channel.readThread(ctx.thread)).map(({ ts, user, text }) => ({ ts, user, text }));
      const thread: ThreadArtifact = { channel: ctx.thread.channel, threadTs: ctx.thread.threadTs, messages };
      await ctx.run.write('thread', thread);

      const repo = await cloneAtBase(ctx, options.remote);
      // The open pull request of a shipped task: only the revision flow may run on it (FAC-24).
      const prUrl = task.status === 'validation' ? await openPullRequestUrl(ctx.factory.home, task.id) : undefined;

      const called = await callAgent(ctx, {
        step: 'judge',
        access: 'read',
        cwd: repo,
        schema: judgeSchemaFor(isFactory),
        vars: judgeVars(ctx, task, messages, isFactory, prUrl),
      });
      if (!called.ok) return called.result;
      // What the judge examined seeds the `survey` step (SURVEY_SPEC.md §6).
      await recordSession(ctx, 'judge', called, { cwd: repo, session: undefined });

      const output = called.output;
      const agentFlow = (output as Partial<JudgeOutput>).flow;
      if (prUrl !== undefined && agentFlow?.name !== 'revision') {
        const why = output.reason.replace(/\s+/g, ' ').trim() || agentFlow?.reason.replace(/\s+/g, ' ').trim() || 'no reason given';
        return { kind: 'stop', status: 'validation', reason: `${task.id} has an open pull request; only the revision flow runs on it — ${why}` };
      }
      const criteria = output.criteria
        .map((c) => ({ method: c.method, text: oneLine(c.text, 1000) }))
        .filter((c) => c.text !== '');
      // An approved sketch stays part of the acceptance when judge runs again (FACTORY_SPEC §4.5).
      if (ctx.work !== undefined) await keepApprovedSketch(ctx.work, criteria);
      // The reason is kept whole (spec §4.3); only its whitespace is collapsed to one line.
      const agentReason = output.reason.replace(/\s+/g, ' ').trim() || (output.auto ? 'routine change' : 'no reason given');
      // The flow is decided first: an investigation has no change to verify, so it needs no criteria.
      const flowAnswer = (output as Partial<JudgeOutput>).flow;
      const answer = (output as Partial<JudgeOutput>).plan;
      const flow = flowDecision(task, flowAnswer, task.sketch ?? answer?.sketch, prUrl);
      const chosen = flow?.flow ?? task.flow;
      if (chosen === 'revision') return finishRevision(ctx, task, output, flow, agentFlow, called.costUsd);
      const refused = chosen === undefined ? undefined : flowRefusal(chosen, isFactory);
      if (refused !== undefined) return { kind: 'stop', reason: refused };
      const override =
        output.auto && chosen !== 'investigate' ? autoOverride(criteria, ctx.project.commands.test !== undefined) : undefined;
      // A person sent the task past the judge, and that order stands: a later plain re-run still brings
      // description and criteria up to date here, but a refusal does not stop it (FACTORY_SPEC §4.2).
      const overruled = ctx.order !== undefined && ctx.order.from !== 'judge' && task.auto === true;
      if (overruled && chosen !== 'investigate' && autoOverride(criteria, ctx.project.commands.test !== undefined) !== undefined) {
        criteria.splice(0, criteria.length, ...task.acceptance.map(({ method, text }) => ({ method, text })));
      }
      const auto = overruled || (output.auto && override === undefined);
      const reason = overruled ? agentReason : (override ?? agentReason);

      const revised = (output.description ?? '').trim();
      const description = revised !== '' && revised !== task.description.trim() ? revised : undefined;

      // The fake agents of older callers may answer without a plan; that decides no field.
      const plan = planDecision(task, answer);
      const planUpdate: TaskUpdate = plan !== undefined ? { sketch: plan.sketch } : {};
      const flowUpdate: TaskUpdate = flow !== undefined ? { flow: flow.flow } : {};

      await ctx.tasks.setAcceptance(task.id, criteria);
      await ctx.tasks.update(task.id, {
        auto,
        status: 'triaged',
        ...planUpdate,
        ...flowUpdate,
        ...(description !== undefined ? { description } : {}),
      });
      if (plan !== undefined) await ctx.tasks.appendPlan(task.id, plan.entry);
      if (description !== undefined) await ctx.tasks.appendLog(task.id, 'judge: description revised');
      if (flow !== undefined) await ctx.tasks.appendLog(task.id, `judge: flow ${flow.flow} — ${flow.reason}`);
      ctx.task = await ctx.tasks.appendLog(task.id, overruled && !output.auto ? `judge: overruled by the order of ${ctx.order!.requestedBy} — ${reason}` : auto ? 'judge: auto yes' : `judge: auto no — ${reason}`);

      const artifact: JudgeArtifact = {
        auto,
        reason,
        criteria,
        agent: { auto: output.auto, reason: agentReason },
        costUsd: called.costUsd,
        ...(description !== undefined ? { description } : {}),
        plan: {
          ...(ctx.task.sketch !== undefined ? { sketch: ctx.task.sketch } : {}),
          written: plan ?? null,
        },
        flow: {
          ...(ctx.task.flow !== undefined ? { name: ctx.task.flow } : {}),
          written: flow ?? null,
          ...(flowAnswer !== undefined ? { agent: flowAnswer } : {}),
        },
      };
      await ctx.run.write('judge', artifact);

      if (!auto) return { kind: 'stop', reason };
      return { kind: 'continue' };
    },
  };
}

/**
 * The end of `judge` for the revision flow (FAC-24): the task keeps its criteria, description and
 * plan fields and its status `validation`; the judge's answer decides `auto` and the flow is recorded.
 */
async function finishRevision(
  ctx: RunContext,
  task: Task,
  output: JudgeOutput,
  flow: FlowDecision | undefined,
  flowAnswer: JudgeOutput['flow'] | undefined,
  costUsd: number,
): Promise<StepResult> {
  const reason = output.reason.replace(/\s+/g, ' ').trim() || (output.auto ? 'routine change' : 'no reason given');
  await ctx.tasks.update(task.id, { auto: output.auto, ...(flow !== undefined ? { flow: flow.flow } : {}) });
  if (flow !== undefined) await ctx.tasks.appendLog(task.id, `judge: flow ${flow.flow} — ${flow.reason}`);
  ctx.task = await ctx.tasks.appendLog(task.id, output.auto ? 'judge: auto yes' : `judge: auto no — ${reason}`);
  const artifact: JudgeArtifact = {
    auto: output.auto,
    reason,
    criteria: task.acceptance.map(({ method, text }) => ({ method, text })),
    agent: { auto: output.auto, reason },
    costUsd,
    plan: { ...(ctx.task.sketch !== undefined ? { sketch: ctx.task.sketch } : {}), written: null },
    flow: {
      ...(ctx.task.flow !== undefined ? { name: ctx.task.flow } : {}),
      written: flow ?? null,
      ...(flowAnswer !== undefined ? { agent: flowAnswer } : {}),
    },
  };
  await ctx.run.write('judge', artifact);
  if (!output.auto) return { kind: 'stop', status: 'validation', reason };
  return { kind: 'continue' };
}

/** `judge` cloning from the project's GitHub repository. */
export const judgeStep: Step = createJudgeStep();
