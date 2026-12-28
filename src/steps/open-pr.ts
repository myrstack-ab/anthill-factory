import { writeFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { openPullRequest, pushBranch } from '../git/github.js';
import { renderReport, rewindHistory, slackThreadLink } from '../report.js';
import type { ReviewArtifact } from '../report.js';
import { flowHasStep } from '../types.js';
import type { ChangeType, RunContext, Step, StepResult } from '../types.js';
import { requireTaskAndWorkspace, stepTimeoutMs, tailLines } from './gates.js';
import type { GatesArtifact } from './gates.js';
import type { ClassifyArtifact } from './classify.js';
import type { ProofReportArtifact } from './proof-report.js';
import type { BaselineArtifact } from './prepare.js';
import type { ProveArtifact } from './prove.js';
import { readIntentSlot, readSignoffSlot, readSpecSlot, SIGNOFF_SLOTS } from '../work/slots.js';
import type { SignoffRecord } from '../work/slots.js';

/** The `pr` artifact. */
export type PrArtifact = { url: string } | { url: null; dryRun: true };

/** The report path as written in the task's Evidence: relative to the factory home, forward slashes. */
export function reportEvidencePath(home: string, reportPath: string): string {
  return relative(home, reportPath).replace(/\\/g, '/');
}

/**
 * The `open-pr` step: writes the verification report into the run directory,
 * records it as the task's evidence (with the spec summary and the sign-offs from the work directory, when there are any), pushes the branch and opens the pull
 * request with the report as its body. With `dry-run` it stops after the report.
 */
export const openPrStep: Step = {
  name: 'open-pr',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'open-pr');
    const gates = await ctx.run.read<GatesArtifact>('gates');
    const prove = flowHasStep(ctx.task?.flow, 'prove') ? await ctx.run.read<ProveArtifact>('prove') : undefined;
    const review = await ctx.run.read<ReviewArtifact>('review');
    const classify = flowHasStep(ctx.task?.flow, 'classify') && (await ctx.run.has('classify')) ? await ctx.run.read<ClassifyArtifact>('classify') : undefined;
    const proofReport = flowHasStep(ctx.task?.flow, 'proof-report') && (await ctx.run.has('proof-report')) ? await ctx.run.read<ProofReportArtifact>('proof-report') : undefined;
    // The config-change flow changes only configuration, and no proof kind belongs to it.
    const changeTypes: ChangeType[] | undefined = ctx.task?.flow === 'config-change' ? ['config'] : classify?.changeTypes ?? proofReport?.changeTypes;
    // A run whose steps were replaced may have no baseline; the report then says nothing about it.
    const baseline = (await ctx.run.has('baseline')) ? await ctx.run.read<BaselineArtifact>('baseline') : undefined;
    const work = ctx.work;
    const spec = work !== undefined ? await readSpecSlot(work) : undefined;
    const intent = work !== undefined ? await readIntentSlot(work) : undefined;
    const specSummary = spec?.sections.get('Summary');
    const signoffs: SignoffRecord[] = [];
    if (work !== undefined) {
      for (const slot of [SIGNOFF_SLOTS.intent, SIGNOFF_SLOTS.plan, SIGNOFF_SLOTS.sketches]) {
        const record = await readSignoffSlot(work, slot);
        if (record !== undefined) signoffs.push(record);
      }
    }

    const report = renderReport({
      task,
      gates,
      prove,
      review,
      rewinds: rewindHistory(await ctx.run.timeline()),
      threadLink: slackThreadLink(task.source),
      ...(baseline !== undefined ? { baseline } : {}),
      ...(changeTypes !== undefined ? { changeTypes } : {}),
      ...(proofReport !== undefined ? { proofReport } : {}),
      ...(intent !== undefined ? { intent: intent.body } : {}),
      ...(specSummary !== undefined ? { specSummary } : {}),
      ...(signoffs.length > 0 ? { signoffs } : {}),
    });
    await writeFile(ctx.run.reportPath, report, 'utf8');
    const evidencePath = reportEvidencePath(ctx.factory.home, ctx.run.reportPath);

    if (ctx.factory.dryRun) {
      ctx.task = await ctx.tasks.setEvidence(task.id, `dry run, no pull request — ${evidencePath}`);
      const artifact: PrArtifact = { url: null, dryRun: true };
      await ctx.run.write('pr', artifact);
      return { kind: 'continue' };
    }

    ctx.task = await ctx.tasks.setEvidence(task.id, evidencePath);
    const timeoutMs = stepTimeoutMs(ctx);

    const push = await pushBranch(workspace.path, workspace.branch, timeoutMs);
    if (push.exitCode !== 0) {
      return { kind: 'abort', reason: `push failed: ${workspace.branch}`, detail: tailLines(push.output) };
    }

    const pr = await openPullRequest({
      cwd: workspace.path,
      repo: ctx.project.repo,
      base: ctx.project.base,
      head: workspace.branch,
      title: `${task.id}: ${task.title}`,
      bodyFile: ctx.run.reportPath,
      timeoutMs,
    });
    if (pr.exitCode !== 0 || pr.url === undefined) {
      const why = pr.exitCode !== 0 ? `gh exited ${pr.exitCode}` : 'gh printed no pull request URL';
      return { kind: 'abort', reason: `pull request failed: ${why}`, detail: tailLines(pr.output) };
    }

    ctx.task = await ctx.tasks.setEvidence(task.id, `${pr.url} — ${evidencePath}`);
    const artifact: PrArtifact = { url: pr.url };
    await ctx.run.write('pr', artifact);
    return { kind: 'continue' };
  },
};
