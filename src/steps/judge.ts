import { z } from 'zod';
import { callAgent, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { ensureClone, git, quoteArg } from '../git/workspace.js';
import { CRITERION_METHODS } from '../types.js';
import type { CriterionMethod, RunContext, Step, StepResult } from '../types.js';
import { stepTimeoutMs } from './gates.js';

export const judgeSchema = z.object({
  auto: z.boolean(),
  reason: z.string(),
  criteria: z.array(z.object({ method: z.enum(CRITERION_METHODS), text: z.string() })),
});
export type JudgeOutput = z.infer<typeof judgeSchema>;

/**
 * The `judge` artifact: the decision as recorded on the task. `auto` and
 * `reason` differ from the agent's own answer (`agent`) when the harness
 * overruled an `auto: true` that breaks a rule it can check itself.
 */
export interface JudgeArtifact {
  auto: boolean;
  reason: string;
  criteria: { method: CriterionMethod; text: string }[];
  agent: { auto: boolean; reason: string };
  costUsd: number;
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
 * out at `origin/<base>`) writes the acceptance criteria and decides `auto`.
 * The step records both on the task, sets it `triaged` and logs the decision;
 * `auto: no` stops the run with the reason.
 */
export function createJudgeStep(options: JudgeOptions = {}): Step {
  return {
    name: 'judge',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('judge: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;

      const timeoutMs = stepTimeoutMs(ctx);
      const repo = await ensureClone({
        home: ctx.factory.home,
        project: ctx.project.name,
        repo: ctx.project.repo,
        timeoutMs,
        ...(options.remote !== undefined ? { remote: options.remote } : {}),
      });
      await git(repo, `checkout --detach --force ${quoteArg(`origin/${ctx.project.base}`)}`, timeoutMs);

      const called = await callAgent(ctx, {
        step: 'judge',
        access: 'read',
        cwd: repo,
        schema: judgeSchema,
        vars: { ...projectVars(ctx.project), task: taskBlock(task) },
      });
      if (!called.ok) return called.result;

      const output = called.output;
      const criteria = output.criteria
        .map((c) => ({ method: c.method, text: oneLine(c.text, 1000) }))
        .filter((c) => c.text !== '');
      // The reason is kept whole (spec §4.3); only its whitespace is collapsed to one line.
      const agentReason = output.reason.replace(/\s+/g, ' ').trim() || (output.auto ? 'routine change' : 'no reason given');
      const override = output.auto ? autoOverride(criteria, ctx.project.commands.test !== undefined) : undefined;
      const auto = output.auto && override === undefined;
      const reason = override ?? agentReason;

      await ctx.tasks.setAcceptance(task.id, criteria);
      await ctx.tasks.update(task.id, { auto, status: 'triaged' });
      ctx.task = await ctx.tasks.appendLog(task.id, auto ? 'judge: auto yes' : `judge: auto no — ${reason}`);

      const artifact: JudgeArtifact = {
        auto,
        reason,
        criteria,
        agent: { auto: output.auto, reason: agentReason },
        costUsd: called.costUsd,
      };
      await ctx.run.write('judge', artifact);

      if (!auto) return { kind: 'stop', reason };
      return { kind: 'continue' };
    },
  };
}

/** `judge` cloning from the project's GitHub repository. */
export const judgeStep: Step = createJudgeStep();
