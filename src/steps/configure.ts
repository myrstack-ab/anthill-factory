import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel } from '../config.js';
import { projectConfigReference } from '../config-reference.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { briefBlock } from './brief.js';
import { requireTaskAndWorkspace } from './gates.js';
import { buildReferences } from './references.js';
import { NO_FINDINGS } from './implement.js';
import type { ImplementArtifact } from './implement.js';

export const configureSchema = z.object({ summary: z.string() });

/**
 * The `configure` step of the config-change flow: a write-access agent (sonnet by default) changes
 * `projects/*.yml` in the run's worktree. It gets the survey brief and reader agents, and every call is
 * cold. It leaves the change uncommitted; `config-check` commits it.
 */
export function createConfigureStep(): Step {
  return {
    name: 'configure',
    async run(ctx: RunContext): Promise<StepResult> {
      const { task, workspace } = await requireTaskAndWorkspace(ctx, 'configure');
      const findings = ctx.findings ?? ctx.continued?.findings;
      const references = await buildReferences(ctx);
      const brief = ctx.work === undefined ? 'None.' : await briefBlock(ctx.work, workspace.path, workspace.baseSha);

      const called = await callAgent(ctx, {
        step: 'configure',
        access: 'write',
        cwd: workspace.path,
        ...(references.readRoots.length > 0 ? { readRoots: references.readRoots } : {}),
        readers: { model: readerModel(ctx.factory) },
        schema: configureSchema,
        vars: {
          ...projectVars(ctx.project, 'config-change'),
          configReference: projectConfigReference(),
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          references: references.text,
          brief,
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
      await ctx.run.write('configure', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `configure` as the pipeline uses it. */
export const configureStep: Step = createConfigureStep();
