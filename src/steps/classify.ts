import { z } from 'zod';
import { callAgent, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { changedFiles, pendingFiles } from '../git/workspace.js';
import { changeTypesSchema, uniqueTypes } from '../proof.js';
import { CHANGE_TYPES } from '../types.js';
import type { ChangeType, RunContext, Step, StepResult } from '../types.js';
import { requireTaskAndWorkspace } from './gates.js';
import type { ImplementArtifact } from './implement.js';

export const classifySchema = z.object({
  changeTypes: changeTypesSchema,
  proposedTypes: z.array(z.string().min(1)).default([]),
  reason: z.string(),
});

/** The `classify` artifact (FACTORY_SPEC §7.6), rewritten on every attempt. */
export interface ClassifyArtifact {
  changeTypes: ChangeType[];
  proposedTypes: string[];
  reason: string;
  costUsd: number;
}

/** One line per change type, for the prompt. */
export const CHANGE_TYPE_DEFINITIONS: Readonly<Record<ChangeType, string>> = {
  'business-logic': 'expected behaviour in some situation is changing; the spec has changed.',
  fix: 'the solution did not follow the specification and now does; the spec has not changed.',
  feature: 'a new behaviour or scenario has been implemented.',
  'non-functional': 'no change to specs or UI; for example performance improvements or refactoring.',
  docs: 'prose or comment changes only.',
  ui: 'a visual component: a change to existing UI or a new feature, page or component. Copywriting alone does not count; styling, components, composition or flow changes do.',
  config: 'non-code changes that may still affect what or how the application does.',
  infra: 'infrastructure definitions: declarative IaC, deployment templates, pipelines; may include code (for example CDK).',
  model: 'domain, database or DTO models, or business concepts, have changed.',
  api: 'the public, programmatic or integration surface the application exposes has changed.',
  integration: 'the application consumes another API differently, for example a new client library or endpoint version.',
  dependencies: 'adds or changes the version of dependencies in the build tool.',
  other: 'escape hatch, rarely used; propose the missing category in `proposedTypes`.',
};

/**
 * The `classify` step (FACTORY_SPEC §7.6): a cheap agent reads the implementer's summary and the
 * changed files and labels the change with one or more change types.
 */
export const classifyStep: Step = {
  name: 'classify',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'classify');
    // A run that starts after `implement` on an earlier run's code has no summary of its own.
    const implement = (await ctx.run.has('implement')) ? await ctx.run.read<ImplementArtifact>('implement') : undefined;
    // The uncommitted files, and those an earlier attempt or run committed on this branch.
    const files = [...(await pendingFiles(workspace.path))];
    for (const file of await changedFiles(workspace.path, workspace.baseSha)) {
      if (!files.some((f) => f.path === file.path)) files.push({ path: file.path, status: file.status });
    }

    const called = await callAgent(ctx, {
      step: 'classify',
      access: 'read',
      cwd: workspace.path,
      gitReadOnly: true,
      schema: classifySchema,
      vars: {
        ...projectVars(ctx.project, ctx.task?.flow),
        task: taskBlock(task),
        summary: dataBlock('summary', implement?.summary ?? '(none: the code is from an earlier run)'),
        files: dataBlock('files', files.length > 0 ? files.map((f) => `${f.status} ${f.path}`).join('\n') : '(none)'),
        types: CHANGE_TYPES.map((type) => `- \`${type}\`: ${CHANGE_TYPE_DEFINITIONS[type]}`).join('\n'),
      },
    });
    if (!called.ok) return called.result;

    const artifact: ClassifyArtifact = {
      changeTypes: uniqueTypes(called.output.changeTypes),
      proposedTypes: called.output.proposedTypes,
      reason: called.output.reason,
      costUsd: called.costUsd,
    };
    await ctx.run.write('classify', artifact);
    return { kind: 'continue' };
  },
};
