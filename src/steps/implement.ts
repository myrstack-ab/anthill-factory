import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel } from '../config.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { briefBlock } from './brief.js';
import { requireTaskAndWorkspace } from './gates.js';
import { buildReferences } from './references.js';
import { recordSession, runNumber, samePath, stepSession } from './session.js';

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
 * The `## Reading the code` section of a call without a brief (SURVEY_SPEC.md §4.4): the agent has
 * reader agents and delegates reading the code it does not know yet.
 */
export const READING_RULE = [
  '## Reading the code',
  'There is no brief for this task. Delegate finding and reading code you do not yet know to the `reader` agent: one focused question per call ("where is X defined and who calls it", "which tests cover Y and which helpers they use"), several calls in parallel when they are independent.',
  "Read yourself only the exact ranges you will edit or must match (`sed -n 'a,bp'` or `Read` with `offset` and `limit`), not whole files.",
  '',
  '',
].join('\n');

export interface ImplementOptions {
  /** The clock the session strategy and the session record use. Default the real one. */
  now?: () => Date;
}

/**
 * The `implement` step: an agent with write access makes the change in the
 * run's worktree. It leaves the change uncommitted; `gates` commits it. The
 * prompt carries the task's references (FACTORY_SPEC §4.5: context, the spec to
 * implement according to, the sign-offs, the approved sketch), with the work
 * directory as a read root when there are any.
 *
 * The prompt carries the `brief` slot (`briefBlock`, its drift measured against the worktree's base
 * commit; SURVEY_SPEC.md §4.3). Without a brief — the `one-shot` flow, an attached spec — the agent
 * gets reader agents on `models.reader` and the `## Reading the code` section (§4.4).
 *
 * A call with findings follows `agents.session` (EVAL_SPEC.md A5): `warm` resumes this run's
 * previous attempt in this worktree with `implement-followup.md`, `notes` adds the previous
 * attempt's reads to the full prompt, `cold` sends the full prompt, `auto` picks `warm` or `notes`
 * by the age of the previous attempt. Every `ok` call writes the `implement` session record.
 */
export function createImplementStep(options: ImplementOptions = {}): Step {
  const now = options.now ?? ((): Date => new Date());
  return {
    name: 'implement',
    async run(ctx: RunContext): Promise<StepResult> {
      const { task, workspace } = await requireTaskAndWorkspace(ctx, 'implement');
      // An earlier run's code in the worktree counts as a rejected attempt: its ending is the findings.
      const findings = ctx.findings ?? ctx.continued?.findings;
      const references = await buildReferences(ctx);
      const run = runNumber(ctx);
      const chosen = await stepSession(ctx, 'implement', findings !== undefined, (record) => record.run === run && samePath(record.cwd, workspace.path), now());
      const attempt = ctx.rewinds + 1;
      const brief = ctx.work === undefined ? 'None.' : await briefBlock(ctx.work, workspace.path, workspace.baseSha);
      const withoutBrief = brief === 'None.';

      const called = await callAgent(ctx, {
        step: 'implement',
        access: 'write',
        cwd: workspace.path,
        ...(references.readRoots.length > 0 ? { readRoots: references.readRoots } : {}),
        ...(withoutBrief ? { readers: { model: readerModel(ctx.factory) } } : {}),
        schema: implementSchema,
        ...(chosen.session !== undefined ? { session: chosen.session } : {}),
        ...(chosen.followup ? { followup: 'implement-followup' as const } : {}),
        vars: {
          ...(chosen.followup && findings !== undefined ? { from: findings.from, findingsBlock: dataBlock('findings', findings.text) } : {}),
          ...projectVars(ctx.project),
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          references: references.text,
          brief,
          readingRule: withoutBrief ? READING_RULE : '',
          findings:
            findings === undefined
              ? NO_FINDINGS
              : `The \`${findings.from}\` step rejected the previous attempt with these findings:\n\n${dataBlock('findings', findings.text)}`,
          notes: chosen.notes,
        },
      });
      if (!called.ok) return called.result;
      await recordSession(ctx, 'implement', called, { cwd: workspace.path, attempt, session: chosen.session }, now());

      const artifact: ImplementArtifact = {
        summary: called.output.summary,
        attempt,
        findingsFrom: findings?.from ?? null,
        costUsd: called.costUsd,
      };
      await ctx.run.write('implement', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `implement` on the real clock. */
export const implementStep: Step = createImplementStep();
