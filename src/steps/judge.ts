import { z } from 'zod';
import { callAgent, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { ensureClone, git, quoteArg } from '../git/workspace.js';
import { CRITERION_METHODS, SKETCH_PLANS } from '../types.js';
import type { CriterionMethod, RunContext, SketchPlan, Step, StepResult, Task } from '../types.js';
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
  /** The route (ROUTE_SPEC §2): the plan fields as the agent decides them. */
  plan: z.object({ sketch: z.enum(SKETCH_PLANS), signoff: z.boolean(), reason: z.string() }),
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
  /** The plan fields after the step (decided by a person, by this run, or still undecided) and what this run wrote. */
  plan: { sketch?: SketchPlan; signoff?: boolean; written: PlanDecision | null };
}

/** The plan fields one `judge` run wrote to a task, and the Plan entry it appended. */
export interface PlanDecision {
  sketch?: SketchPlan;
  signoff?: boolean;
  entry: string;
}

/** The agent's plan answer. */
export interface PlanAnswer {
  sketch: SketchPlan;
  signoff: boolean;
  reason: string;
}

/**
 * The plan fields `judge` writes (ROUTE_SPEC §2): only the undecided ones, from the agent's answer;
 * then `sketch` other than `none` forces `signoff: yes`, whoever decided either field. Returns
 * undefined when nothing is written (both fields decided and consistent, or no answer while both
 * are decided). An absent answer decides nothing but the forced `signoff`.
 */
export function planDecision(task: Pick<Task, 'sketch' | 'signoff'>, answer: PlanAnswer | undefined): PlanDecision | undefined {
  const written: { sketch?: SketchPlan; signoff?: boolean } = {};
  if (task.sketch === undefined && answer !== undefined) written.sketch = answer.sketch;
  if (task.signoff === undefined && answer !== undefined) written.signoff = answer.signoff;
  const sketch = written.sketch ?? task.sketch;
  const signoff = written.signoff ?? task.signoff;
  const answered = written.sketch !== undefined || written.signoff !== undefined;
  let forced = false;
  if (sketch !== undefined && sketch !== 'none' && signoff !== true) {
    written.signoff = true;
    forced = true;
  }
  if (written.sketch === undefined && written.signoff === undefined) return undefined;
  const values: string[] = [];
  if (written.sketch !== undefined) values.push(`sketch: ${written.sketch}`);
  if (written.signoff !== undefined) values.push(`signoff: ${written.signoff ? 'yes' : 'no'}`);
  const reasons: string[] = [];
  const agentReason = (answer?.reason ?? '').replace(/\s+/g, ' ').trim();
  if (answered && agentReason !== '') reasons.push(agentReason);
  if (forced) reasons.push('mock-ups are always signed off');
  return { ...written, entry: `${values.join(', ')} — ${reasons.join('; ') || 'no reason given'}` };
}

/**
 * The factory's clone of the project, fetched and checked out detached at `origin/<base>`
 * (spec §4.2): what `judge` and `sketch` read.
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

/** The task's plan fields and Plan entries as the judge prompt shows them. */
export function planFieldsText(task: Pick<Task, 'sketch' | 'signoff' | 'plan'>): string {
  const field = (name: string, value: string | undefined): string =>
    value === undefined ? `- \`${name}\`: undecided — decide it.` : `- \`${name}\`: ${value} — decided; it stands whatever you answer.`;
  const lines = [
    field('sketch', task.sketch),
    field('signoff', task.signoff === undefined ? undefined : task.signoff ? 'yes' : 'no'),
  ];
  if (task.plan !== undefined && task.plan.length > 0) {
    lines.push('', 'Earlier Plan entries:', ...task.plan.map((entry) => `- ${entry}`));
  }
  return lines.join('\n');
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
 * stops the run with the reason. It also decides the route (ROUTE_SPEC §2): it
 * writes the undecided plan fields `sketch` and `signoff` (`planDecision`) and
 * appends a dated Plan entry when it wrote one. When the `signoff` slot holds an
 * approved sketch, its `[human]` criterion is kept in the criteria.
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
          planFields: planFieldsText(task),
        },
      });
      if (!called.ok) return called.result;

      const output = called.output;
      const criteria = output.criteria
        .map((c) => ({ method: c.method, text: oneLine(c.text, 1000) }))
        .filter((c) => c.text !== '');
      // An approved sketch stays part of the acceptance when judge runs again (ROUTE_SPEC §5).
      const signoff = ctx.work !== undefined ? await readSignoffSlot(ctx.work) : undefined;
      if (signoff?.subject === 'sketches' && signoff.option !== undefined && signoff.round !== undefined) {
        const text = approvedSketchCriterion(signoff.option, signoff.round);
        if (!criteria.some((c) => c.text === text)) criteria.push({ method: 'human', text });
      }
      // The reason is kept whole (spec §4.3); only its whitespace is collapsed to one line.
      const agentReason = output.reason.replace(/\s+/g, ' ').trim() || (output.auto ? 'routine change' : 'no reason given');
      const override = output.auto ? autoOverride(criteria, ctx.project.commands.test !== undefined) : undefined;
      const auto = output.auto && override === undefined;
      const reason = override ?? agentReason;

      const revised = (output.description ?? '').trim();
      const description = revised !== '' && revised !== task.description.trim() ? revised : undefined;

      // The fake agents of older callers may answer without a plan; that decides no field.
      const answer = (output as Partial<JudgeOutput>).plan;
      const plan = planDecision(task, answer);
      const planUpdate: TaskUpdate = {
        ...(plan?.sketch !== undefined ? { sketch: plan.sketch } : {}),
        ...(plan?.signoff !== undefined ? { signoff: plan.signoff } : {}),
      };

      await ctx.tasks.setAcceptance(task.id, criteria);
      await ctx.tasks.update(task.id, {
        auto,
        status: 'triaged',
        ...planUpdate,
        ...(description !== undefined ? { description } : {}),
      });
      if (plan !== undefined) await ctx.tasks.appendPlan(task.id, plan.entry);
      if (description !== undefined) await ctx.tasks.appendLog(task.id, 'judge: description revised');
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
          ...(ctx.task.signoff !== undefined ? { signoff: ctx.task.signoff } : {}),
          written: plan ?? null,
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
