import { metricsSummary } from '../metrics.js';
import type { RunContext, Step, StepResult } from '../types.js';
import type { PrArtifact } from './open-pr.js';

/** The thread message for a finished run: the pull request link, or the dry-run note with the report path. */
export function reportMessage(taskId: string, pr: PrArtifact, reportPath: string): string {
  if (pr.url === null) return `${taskId}: dry run — no pull request opened. Report: ${reportPath}`;
  return `${taskId}: pull request opened — ${pr.url}`;
}

/** The `report` step: posts the outcome of `open-pr` to the thread. It leaves the task status alone. */
export const reportStep: Step = {
  name: 'report',
  async run(ctx: RunContext): Promise<StepResult> {
    if (!ctx.task) throw new Error('report: no task in the run context');
    const pr = await ctx.run.read<PrArtifact>('pr');
    await ctx.channel.post(ctx.thread, reportMessage(ctx.task.id, pr, ctx.run.reportPath) + metricsSummary(ctx.metrics));
    return { kind: 'continue' };
  },
};
