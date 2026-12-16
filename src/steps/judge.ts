import { z } from 'zod';
import { callAgent, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { ensureClone, git, quoteArg } from '../git/workspace.js';
import { CRITERION_METHODS, FLOW_NAMES, SKETCH_PLANS, flowLimits } from '../types.js';
import type { CriterionMethod, FlowName, RunContext, SizeLimits, SketchPlan, Step, StepResult, Task } from '../types.js';
import type { TaskUpdate } from '../tasks/store.js';
import { approvedSketchCriterion, readSignoffSlot } from '../work/slots.js';
import { stepTimeoutMs } from './gates.js';
import type { ThreadArtifact } from './read-thread.js';

export const judgeSchema = z.object({
  auto: z.boolean(),
  reason: z.string(),
  criteria: z.array(z.object({ method: z.enum(CRITERION_METHODS), text: z.string() })),
  /** The task description revised from the thread; left out when the description stands. */
  description: z.string().optional(),
  /** The route (FACTORY_SPEC §4.5): the `sketch` plan field as the agent decides it. */
  plan: z.object({ sketch: z.enum(SKETCH_PLANS), reason: z.string() }),
  /** The flow (FACTORY_SPEC §4.2): the sequence of steps the task runs. */
  flow: z.object({ name: z.enum(FLOW_NAMES), reason: z.string() }),
});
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
  task: Pick<Task, 'flow' | 'signoff'>,
  answer: { name: FlowName; reason: string } | undefined,
  sketch: SketchPlan | undefined,
): FlowDecision | undefined {
  if (task.flow !== undefined || answer === undefined) return undefined;
  const reason = answer.reason.replace(/\s+/g, ' ').trim() || 'no reason given';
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
  await git(repo, `checkout --detach --force ${quoteArg(`origin/${ctx.project.base}`)}`, timeoutMs);
  return repo;
}

/** The task's `sketch` field and Plan entries as the judge prompt shows them. */
export function planFieldsText(task: Pick<Task, 'sketch' | 'plan' | 'flow'>, limits?: SizeLimits): string {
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
  if (limits !== undefined) {
    const flows = (task.flow === undefined ? FLOW_NAMES : [task.flow]).filter((f) => f !== 'investigate');
    if (flows.length > 0) lines.push('', 'Size limits for one change:', ...flows.map((f) => `- ${size(f)}`));
  }
  if (task.plan !== undefined && task.plan.length > 0) {
    lines.push('', 'Earlier Plan entries:', ...task.plan.map((entry) => `- ${entry}`));
  }
  return lines.join('\n');
}

/** The most earlier tasks the judge prompt lists. */
export const EARLIER_TASKS_MAX = 50;
/** The longest description, in characters, shown per earlier task. */
export const EARLIER_DESCRIPTION_MAX = 600;

/**
 * The project's other registered tasks as the judge prompt shows them (FACTORY_SPEC §3): the most
 * recent `EARLIER_TASKS_MAX`, newest first, in a data block; `all` is ordered by id number.
 */
export function earlierTasksText(all: readonly Task[], current: Pick<Task, 'id' | 'project'>): string {
  const others = all.filter((t) => t.project === current.project && t.id !== current.id);
  if (others.length === 0) return 'No earlier tasks exist for this project.';
  const shown = others.slice(-EARLIER_TASKS_MAX).reverse();
  const entries = shown.map((t) => ({
    id: t.id,
    title: t.title,
    type: t.type,
    status: t.status,
    description: oneLine(t.description, EARLIER_DESCRIPTION_MAX),
  }));
  const block = dataBlock('earlier-tasks', JSON.stringify(entries, null, 2));
  if (shown.length === others.length) return block;
  return `The list is truncated: it shows the ${EARLIER_TASKS_MAX} most recent of ${others.length} earlier tasks.\n\n${block}`;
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
 * `[human]` criterion is kept in the criteria.
 */
export function createJudgeStep(options: JudgeOptions = {}): Step {
  return {
    name: 'judge',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('judge: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;

      const messages = (await ctx.channel.readThread(ctx.thread)).map(({ ts, user, text }) => ({ ts, user, text }));
      const thread: ThreadArtifact = { channel: ctx.thread.channel, threadTs: ctx.thread.threadTs, messages };
      await ctx.run.write('thread', thread);

      const repo = await cloneAtBase(ctx, options.remote);

      const called = await callAgent(ctx, {
        step: 'judge',
        access: 'read',
        cwd: repo,
        schema: judgeSchema,
        vars: {
          ...projectVars(ctx.project),
          task: taskBlock(task),
          thread: dataBlock('thread', JSON.stringify(messages, null, 2)),
          planFields: planFieldsText(task, ctx.project.limits),
          earlierTasks: earlierTasksText(await ctx.tasks.list(), task),
        },
      });
      if (!called.ok) return called.result;

      const output = called.output;
      const criteria = output.criteria
        .map((c) => ({ method: c.method, text: oneLine(c.text, 1000) }))
        .filter((c) => c.text !== '');
      // An approved sketch stays part of the acceptance when judge runs again (FACTORY_SPEC §4.5).
      const signoff = ctx.work !== undefined ? await readSignoffSlot(ctx.work, 'signoff-sketches') : undefined;
      if (signoff?.subject === 'sketches' && signoff.option !== undefined && signoff.round !== undefined) {
        const text = approvedSketchCriterion(signoff.option, signoff.round);
        if (!criteria.some((c) => c.text === text)) criteria.push({ method: 'human', text });
      }
      // The reason is kept whole (spec §4.3); only its whitespace is collapsed to one line.
      const agentReason = output.reason.replace(/\s+/g, ' ').trim() || (output.auto ? 'routine change' : 'no reason given');
      // The flow is decided first: an investigation has no change to verify, so it needs no criteria.
      const flowAnswer = (output as Partial<JudgeOutput>).flow;
      const answer = (output as Partial<JudgeOutput>).plan;
      const flow = flowDecision(task, flowAnswer, task.sketch ?? answer?.sketch);
      const chosen = task.flow ?? flow?.flow;
      const override =
        output.auto && chosen !== 'investigate' ? autoOverride(criteria, ctx.project.commands.test !== undefined) : undefined;
      const auto = output.auto && override === undefined;
      const reason = override ?? agentReason;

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
      ctx.task = await ctx.tasks.appendLog(task.id, auto ? 'judge: auto yes' : `judge: auto no — ${reason}`);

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

/** `judge` cloning from the project's GitHub repository. */
export const judgeStep: Step = createJudgeStep();
