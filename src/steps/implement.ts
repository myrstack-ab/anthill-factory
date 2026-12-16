import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { requireTaskAndWorkspace } from './gates.js';
import { buildReferences } from './references.js';

export const implementSchema = z.object({ summary: z.string() });
export type ImplementOutput = z.infer<typeof implementSchema>;

/**
 * The `implement` artifact, rewritten by every attempt: the agent's own
 * summary, the attempt number (1 + rewinds so far) and, on a rewind, the step
 * whose findings the attempt worked on.
 */
export interface ImplementArtifact {
  summary: string;
  attempt: number;
  findingsFrom: string | null;
  costUsd: number;
}

export const NO_FINDINGS = 'None. This is the first attempt.';

/**
 * The `implement` step: an agent with write access makes the change in the
 * run's worktree. It leaves the change uncommitted; `gates` commits it. The
 * prompt carries the task's references (FACTORY_SPEC §4.5: context, the spec to
 * implement according to, the sign-offs, the approved sketch), with the work
 * directory as a read root when there are any.
 */
export const implementStep: Step = {
  name: 'implement',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'implement');
    // An earlier run's code in the worktree counts as a rejected attempt: its ending is the findings.
    const findings = ctx.findings ?? ctx.continued?.findings;
    const references = await buildReferences(ctx);

    const called = await callAgent(ctx, {
      step: 'implement',
      access: 'write',
      cwd: workspace.path,
      ...(references.readRoots.length > 0 ? { readRoots: references.readRoots } : {}),
      schema: implementSchema,
      vars: {
        ...projectVars(ctx.project),
        task: taskBlock(task),
        criteria: criteriaBlock(task),
        references: references.text,
        findings:
          findings === undefined
            ? NO_FINDINGS
            : `The \`${findings.from}\` step rejected the previous attempt with these findings:\n\n${dataBlock('findings', findings.text)}`,
      },
    });
    if (!called.ok) return called.result;

    const artifact: ImplementArtifact = {
      summary: called.output.summary,
      attempt: ctx.rewinds + 1,
      findingsFrom: findings?.from ?? null,
      costUsd: called.costUsd,
    };
    await ctx.run.write('implement', artifact);
    return { kind: 'continue' };
  },
};
