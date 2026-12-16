import { z } from 'zod';
import { callAgent, projectVars, taskBlock } from '../agents/prompt.js';
import { metricsSummary } from '../metrics.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { cloneAtBase } from './judge.js';

export const investigateSchema = z.object({ answer: z.string(), sources: z.array(z.string()) });
export type InvestigateOutput = z.infer<typeof investigateSchema>;

/** The `investigate` artifact: the answer, the sources the agent cited and the cost. */
export interface InvestigateArtifact {
  answer: string;
  sources: string[];
  costUsd: number;
}

/** The thread message: `<ID>: <answer>`, then `Sources: <path:line>, …` when there are any. */
export function investigateMessage(taskId: string, answer: string, sources: readonly string[]): string {
  const text = `${taskId}: ${answer.trim()}`;
  return sources.length > 0 ? `${text}\n\nSources: ${sources.join(', ')}` : text;
}

/**
 * The `investigate` step (FACTORY_SPEC §4.2): an agent with read-only tools answers a question about
 * the project from the files of the clone at `origin/<base>`, and the answer is posted to the thread.
 * No branch, commit or pull request is made.
 */
export function createInvestigateStep(options: { remote?: string } = {}): Step {
  return {
    name: 'investigate',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('investigate: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;

      const clone = await cloneAtBase(ctx, options.remote);
      const called = await callAgent(ctx, {
        step: 'investigate',
        access: 'read',
        cwd: clone,
        schema: investigateSchema,
        vars: { ...projectVars(ctx.project), task: taskBlock(task) },
      });
      if (!called.ok) return called.result;

      const answer = called.output.answer.trim();
      if (answer === '') return { kind: 'abort', reason: 'investigate returned no answer' };
      const sources = called.output.sources.map((s) => s.trim()).filter((s) => s !== '');

      const artifact: InvestigateArtifact = { answer, sources, costUsd: called.costUsd };
      await ctx.run.write('investigate', artifact);
      await ctx.channel.post(ctx.thread, investigateMessage(task.id, answer, sources) + metricsSummary(ctx.metrics));
      return { kind: 'continue' };
    },
  };
}
