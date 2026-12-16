import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { revisionRoundsOf } from '../config.js';
import type { RunContext, Step, StepResult, Task } from '../types.js';
import { parseSpecSlot, renderSpecSlot } from '../work/slots.js';
import type { SpecDocument } from '../work/slots.js';
import type { WorkDir } from '../work/workdir.js';
import { cloneAtBase } from './judge.js';
import { noSignoffReason } from './sign-off.js';

export const planSchema = z.object({
  summary: z.string(),
  design: z.string(),
  changes: z.array(z.object({ path: z.string(), intent: z.string() })),
  implications: z.string(),
  risks: z.string(),
  alternatives: z.string(),
  testing: z.string(),
  signoff: z.object({ needed: z.boolean(), reason: z.string() }),
});
export type PlanOutput = z.infer<typeof planSchema>;

/** The `signoff` plan field one `plan` run wrote to a task, and the Plan entry it appended. */
export interface SignoffDecision {
  signoff: boolean;
  entry: string;
}

/** The `plan` artifact: the round written, the agent's sign-off answer and what the run wrote. */
export interface PlanArtifact {
  round: number;
  spec: SpecDocument;
  /** The agent's sign-off answer. */
  signoff: { needed: boolean; reason: string };
  /** The `signoff` field this run wrote; null when the field was already decided. */
  written: SignoffDecision | null;
  costUsd: number;
}

export interface PlanOptions {
  /** Clone source used when the factory has no clone of the project yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
}

/**
 * The `signoff` field `plan` writes (FACTORY_SPEC §4.5): the agent's `signoff.needed`, only when the
 * field is undecided. The Plan entry reads `signoff: yes — <reason>`. Undefined when the field is
 * decided.
 */
export function signoffDecision(task: Pick<Task, 'signoff'>, answer: PlanOutput['signoff']): SignoffDecision | undefined {
  if (task.signoff !== undefined) return undefined;
  const reason = answer.reason.replace(/\s+/g, ' ').trim() || 'no reason given';
  return { signoff: answer.needed, entry: `signoff: ${answer.needed ? 'yes' : 'no'} — ${reason}` };
}

/** The `signoffRule` placeholder: the decided field, or the rules to decide it by. */
export function signoffRuleText(task: Pick<Task, 'signoff'>): string {
  if (task.signoff !== undefined) {
    return `The plan field \`signoff\` is decided: ${task.signoff ? 'yes' : 'no'}. It stands whatever you answer; answer \`signoff.needed\` as decided.`;
  }
  return [
    'The plan field `signoff` is undecided: decide whether a person signs this plan off in the thread before the build starts.',
    '',
    '`needed: true` when the change is significant or non-obvious:',
    '- a new feature or concept;',
    '- a change to data, a schema, a public interface, or behaviour that is hard to undo;',
    '- a choice between materially different designs;',
    '- an interpretation of an unclear request.',
    '',
    '`needed: false` otherwise: a routine change whose design follows from the request and the code.',
  ].join('\n');
}

/** The `planEntries` placeholder: the plan fields and the task's Plan entries. */
export function planEntriesText(task: Pick<Task, 'sketch' | 'signoff' | 'plan'>): string {
  const lines = [
    `sketch: ${task.sketch ?? 'undecided'}`,
    `signoff: ${task.signoff === undefined ? 'undecided' : task.signoff ? 'yes' : 'no'}`,
  ];
  for (const entry of task.plan ?? []) lines.push(`- ${entry}`);
  return dataBlock('plan', lines.join('\n'));
}

/** The `previous` placeholder: the earlier spec and the person's feedback on a revision round. */
function previousText(previous: string | undefined, round: number, feedback: string | undefined): string {
  if (previous === undefined || feedback === undefined) return 'None. This is the first round.';
  return [
    `This is a revision. Round ${round - 1} of the spec was posted to the thread and the person answered with what to change.`,
    '',
    `Round ${round - 1}:`,
    dataBlock('spec', previous.trim()),
    '',
    'The feedback:',
    dataBlock('feedback', feedback),
    '',
    'Make the new round answer the feedback; keep what it did not ask to change.',
  ].join('\n');
}

/** True when the `spec` slot is an attached document rather than the slot's own file. */
async function specAttached(work: WorkDir): Promise<boolean> {
  const location = await work.location('spec');
  return location !== undefined && location !== join(work.path, 'spec.md');
}

/**
 * The `plan` step (FACTORY_SPEC §4.5). Runs when the `spec` slot is empty, or the run carries
 * findings from `plan-sign-off` (a revision round); otherwise `continue` at once. An agent with
 * `read` access to the project clone (fetched and checked out at `origin/<base>`, the cwd) and the
 * work directory researches the change and returns the solution design. The harness writes the
 * `spec` slot, writes `signoff` from the agent's answer when undecided (with a Plan entry), logs
 * `plan: round <k>` and writes the artifact `plan`. A round beyond `limits.revision-rounds` aborts
 * with reason `no sign-off after <n> plan rounds`; a revision of an attached spec aborts with
 * reason `the spec is an attached document: revise it and retry the task`.
 */
export function createPlanStep(options: PlanOptions = {}): Step {
  return {
    name: 'plan',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('plan: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      if (!ctx.work) throw new Error('plan: no work directory in the run context');
      const work = ctx.work;

      const feedback = ctx.findings?.from === 'plan-sign-off' ? ctx.findings.text : undefined;
      const previous = await work.read('spec');
      if (previous !== undefined && feedback === undefined) return { kind: 'continue' };
      if (previous !== undefined && (await specAttached(work))) {
        return { kind: 'abort', reason: 'the spec is an attached document: revise it and retry the task', detail: feedback };
      }

      const round = previous === undefined ? 1 : (parseSpecSlot(previous).round ?? 1) + 1;
      const limit = revisionRoundsOf(ctx.project);
      if (round > limit) return { kind: 'abort', reason: noSignoffReason(limit, 'plan'), ...(feedback !== undefined ? { detail: feedback } : {}) };

      const clone = await cloneAtBase(ctx, options.remote);
      await mkdir(work.path, { recursive: true });
      const context = await work.read('context');

      const called = await callAgent(ctx, {
        step: 'plan',
        access: 'read',
        cwd: clone,
        readRoots: [work.path],
        schema: planSchema,
        vars: {
          ...projectVars(ctx.project),
          clone,
          workDir: work.path,
          task: taskBlock(task),
          planEntries: planEntriesText(task),
          criteria: criteriaBlock(task),
          context: context === undefined ? 'None.' : dataBlock('context', context.trim()),
          previous: previousText(previous, round, feedback),
          signoffRule: signoffRuleText(task),
        },
      });
      if (!called.ok) return called.result;
      const output = called.output;

      const spec: SpecDocument = {
        id: task.id,
        round,
        summary: output.summary,
        design: output.design,
        changes: output.changes.filter((c) => c.path.trim() !== ''),
        implications: output.implications,
        risks: output.risks,
        alternatives: output.alternatives,
        testing: output.testing,
      };
      await work.write('spec', renderSpecSlot(spec));

      const written = signoffDecision(task, output.signoff);
      if (written !== undefined) {
        await ctx.tasks.update(task.id, { signoff: written.signoff });
        await ctx.tasks.appendPlan(task.id, written.entry);
      }
      ctx.task = await ctx.tasks.appendLog(task.id, `plan: round ${round}`);

      const artifact: PlanArtifact = { round, spec, signoff: output.signoff, written: written ?? null, costUsd: called.costUsd };
      await ctx.run.write('plan', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `plan` cloning from the project's GitHub repository. */
export const planStep: Step = createPlanStep();
