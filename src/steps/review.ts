import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { diffFromBase } from '../git/workspace.js';
import type { ReviewArtifact } from '../report.js';
import { flowHasStep, implementerOf } from '../types.js';
import type { Criterion, RunContext, Step, StepResult } from '../types.js';
import { requireTaskAndWorkspace } from './gates.js';
import { buildReferences } from './references.js';
import type { GatesArtifact } from './gates.js';
import type { ConfigCheckArtifact } from './config-check.js';
import type { ProveArtifact } from './prove.js';
import type { AcceptArtifact } from './accept.js';

export const reviewSchema = z.object({
  criteria: z.array(
    z.object({
      // A plain number: an integer type adds numeric bounds to the JSON Schema sent to the SDK.
      n: z.number(),
      verdict: z.enum(['met', 'not-met', 'cannot-tell']),
      evidence: z.string(),
      manualSteps: z.string().optional(),
    }),
  ),
  scopeFindings: z.array(z.object({ text: z.string(), blocking: z.boolean() })),
  summary: z.string(),
});
export type ReviewOutput = z.infer<typeof reviewSchema>;

/** The diff handed to the reviewer is cut at this many characters; the reviewer can read the files themselves. */
export const MAX_DIFF_CHARS = 150_000;

/** What the review prompt says in place of the proof in a flow without a prove step. */
export const NO_PROOF_NOTE = 'No red/green proof: this flow has no prove step (config-change).';

/** What the review prompt says in place of the acceptance test when there is none. */
export const NO_ACCEPT_NOTE = 'No acceptance test: this flow has no accept step.';

/** What the review prompt says in place of the config check in a flow without a config-check step. */
export const NO_CONFIG_CHECK_NOTE = 'No config check: this flow has no config-check step.';

/**
 * What keeps a review from passing (spec §7.4): every `test` and `inspect`
 * criterion that is not `met` (one the review left out counts), and every
 * blocking scope finding. Empty when the review passes.
 */
export function reviewFailures(acceptance: readonly Criterion[], review: ReviewArtifact): string[] {
  const failures: string[] = [];
  for (const criterion of acceptance) {
    if (criterion.method === 'human') continue;
    const verdict = review.criteria.find((c) => c.n === criterion.n);
    if (verdict?.verdict === 'met') continue;
    const label = `criterion ${criterion.n} [${criterion.method}] ${criterion.text}`;
    failures.push(
      verdict === undefined ? `${label}: not reviewed` : `${label}: ${verdict.verdict} — ${oneLine(verdict.evidence, 600)}`,
    );
  }
  for (const finding of review.scopeFindings) {
    if (finding.blocking) failures.push(`out of scope: ${oneLine(finding.text, 600)}`);
  }
  return failures;
}

/**
 * The `review` step: an agent with read access to the worktree checks the
 * diff against the acceptance criteria. Its input is the task, the criteria,
 * the diff from the base commit and the `gates`, `prove` and `accept` artifacts — never
 * the `implement` artifact or transcript — and the task's references (FACTORY_SPEC §4.5),
 * with the work directory as a read root when there are any. A failed review rewinds to `implement`.
 */
export const reviewStep: Step = {
  name: 'review',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'review');
    const gates = await ctx.run.read<GatesArtifact>('gates');
    // A flow without a prove step (config-change) has no proof to read.
    const prove = flowHasStep(ctx.task?.flow, 'prove') ? await ctx.run.read<ProveArtifact>('prove') : undefined;
    const configCheck = flowHasStep(ctx.task?.flow, 'config-check') ? await ctx.run.read<ConfigCheckArtifact>('config-check') : undefined;
    const accept = flowHasStep(ctx.task?.flow, 'accept') && (await ctx.run.has('accept')) ? await ctx.run.read<AcceptArtifact>('accept') : undefined;
    const references = await buildReferences(ctx);

    let diff = await diffFromBase(workspace.path, workspace.baseSha);
    if (diff.length > MAX_DIFF_CHARS) {
      diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff cut after ${MAX_DIFF_CHARS} characters; read the changed files in the working directory for the rest]`;
    }

    const called = await callAgent(ctx, {
      step: 'review',
      access: 'read',
      cwd: workspace.path,
      ...(references.readRoots.length > 0 ? { readRoots: references.readRoots } : {}),
      schema: reviewSchema,
      vars: {
        ...projectVars(ctx.project, ctx.task?.flow),
        task: taskBlock(task),
        criteria: criteriaBlock(task),
        references: references.text,
        diff: dataBlock('diff', diff),
        gates: dataBlock('gates', JSON.stringify(gates, null, 2)),
        configCheck: configCheck === undefined ? NO_CONFIG_CHECK_NOTE : dataBlock('config-check', JSON.stringify(configCheck, null, 2)),
        prove: prove === undefined ? NO_PROOF_NOTE : dataBlock('prove', JSON.stringify(prove, null, 2)),
        accept: accept === undefined ? NO_ACCEPT_NOTE : dataBlock('accept', JSON.stringify(accept, null, 2)),
      },
    });
    if (!called.ok) return called.result;

    const artifact: ReviewArtifact = {
      criteria: called.output.criteria.map((c) => ({
        n: c.n,
        verdict: c.verdict,
        evidence: c.evidence,
        ...(c.manualSteps !== undefined ? { manualSteps: c.manualSteps } : {}),
      })),
      scopeFindings: called.output.scopeFindings,
      summary: called.output.summary,
    };
    await ctx.run.write('review', artifact);

    const failures = reviewFailures(task.acceptance, artifact);
    if (failures.length > 0) {
      return { kind: 'rewind', to: implementerOf(ctx.task?.flow), findings: `review failed\n${failures.join('\n')}` };
    }
    return { kind: 'continue' };
  },
};
