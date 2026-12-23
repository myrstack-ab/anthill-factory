import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel, revisionRoundsOf } from '../config.js';
import { revParse } from '../git/workspace.js';
import type { AgentActivity, RunContext, Step, StepResult, Task } from '../types.js';
import { changeBodyLines, parseChangeLine, readIntentSlot, parseSpecSlot, renderSpecSlot, SPEC_SECTIONS, specDocumentOf } from '../work/slots.js';
import type { SpecDocument } from '../work/slots.js';
import type { WorkDir } from '../work/workdir.js';
import { briefBlock } from './brief.js';
import { cloneAtBase } from './judge.js';
import { recordSession, samePath, stepSession } from './session.js';
import { noSignoffReason } from './sign-off.js';

/** What the `plan` agent returns; the design itself it writes to the draft file (EVAL_SPEC.md A6b). */
export const planSchema = z.object({
  signoff: z.object({ needed: z.boolean(), reason: z.string() }),
  /** One or two sentences on what this round did, for the task log. */
  note: z.string(),
  /** Unsupervised mode only: the change is dangerous or ill-advised, or a product ambiguity stays open. Ends the run. */
  stop: z.object({ reason: z.string() }).optional(),
});
export type PlanOutput = z.infer<typeof planSchema>;

/** The draft directory of a work directory: `<work>/plan-draft`. The `plan` agent writes only there. */
export function planDraftDir(work: WorkDir): string {
  return join(work.path, 'plan-draft');
}

/** The draft file the `plan` agent edits: `<work>/plan-draft/spec.md`. */
export function planDraftFile(work: WorkDir): string {
  return join(planDraftDir(work), 'spec.md');
}

/** A spec document with every section empty, which renders with `(none)` bodies. */
export function emptySpec(id: string, round: number): SpecDocument {
  return { id, round, summary: '', design: '', changes: [], implications: '', risks: '', alternatives: '', testing: '' };
}

/**
 * The draft a `plan` call starts from: round 1 the skeleton (the title, the round line, every
 * section `(none)`); a later round the previous `spec` slot, normalised, with the round line set to
 * `round`.
 */
export function planDraftText(id: string, round: number, previous: string | undefined): string {
  if (previous === undefined) return renderSpecSlot(emptySpec(id, round));
  return renderSpecSlot(specDocumentOf(parseSpecSlot(previous), id, round));
}

/** The result of checking a draft: the parsed document, or the problems found. */
export type DraftCheck = { ok: true; spec: SpecDocument } | { ok: false; problems: string[] };

/**
 * Checks the draft file's text for round `round` (EVAL_SPEC.md A6b): the title `# Spec — <id>`, every
 * section of `SPEC_SECTIONS` exactly once and no other `## ` section, `Summary` and `Design` not
 * `(none)`, the round line equal to `round`, every `Changes` line readable by `parseChangeLine`.
 */
export function checkSpecDraft(text: string, id: string, round: number): DraftCheck {
  const normalised = text.replace(/\r\n/g, '\n');
  const lines = normalised.split('\n');
  const problems: string[] = [];
  const title = `# Spec — ${id}`;
  if (!lines.some((line) => line.trim() === title)) problems.push(`the title line \`${title}\` is missing`);
  const slot = parseSpecSlot(normalised);
  if (slot.round !== round) problems.push(`the round line must read \`- Round: ${round}\``);
  const headings = lines.map((line) => /^## (.+?)\s*$/.exec(line)?.[1]).filter((h): h is string => h !== undefined);
  const known: readonly string[] = SPEC_SECTIONS.map(([heading]) => heading);
  for (const heading of known) {
    const count = headings.filter((h) => h === heading).length;
    if (count === 0) problems.push(`the section \`## ${heading}\` is missing`);
    if (count > 1) problems.push(`the section \`## ${heading}\` appears ${count} times`);
  }
  for (const heading of new Set(headings.filter((h) => !known.includes(h)))) {
    problems.push(`\`## ${heading}\` is not a section of the spec: move its text into one of ${known.join(', ')}`);
  }
  for (const heading of ['Summary', 'Design']) {
    const body = slot.sections.get(heading);
    if (body !== undefined && (body === '' || body === '(none)')) problems.push(`the section \`## ${heading}\` is still empty`);
  }
  for (const line of changeBodyLines(slot.sections.get('Changes') ?? '')) {
    if (parseChangeLine(line) === undefined) problems.push(`the \`## Changes\` line \`${line}\` does not read \`- \`<path>\` — <intent>\``);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, spec: specDocumentOf(slot, id, round) };
}

/** The retry text after a draft failed `checkSpecDraft`: the file and the problems. */
export function draftRetryText(file: string, problems: readonly string[]): string {
  return [
    `The harness rejected the spec file ${file}:`,
    ...problems.map((problem) => `- ${problem}`),
    'Changes lists only files that change, each as "- `<path>` — <intent>". Move any prose note in Changes (such as a file left unchanged) to Design; do not reword it into a Changes line.',
    'The file holds the earlier attempt. Fix these problems in it with `Edit` or `Write`, keep what is right, then return your output again.',
  ].join('\n');
}

async function readDraft(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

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
  /** The reason the run stopped instead of writing a spec (unsupervised mode). */
  stopped?: string;
}

export interface PlanOptions {
  /** Clone source used when the factory has no clone of the project yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
  /** The clock the session strategy and the session record use. Default the real one. */
  now?: () => Date;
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

/** The `unsupervisedRule` placeholder: whether a person signs the plan off, and when to stop instead. */
export function unsupervisedRuleText(task: Pick<Task, 'unsupervised'>): string {
  if (task.unsupervised !== true) {
    return "This task runs with a person's sign-off where the rules call for one. Leave `stop` out.";
  }
  return [
    'No person signs this plan off and the build starts right after it. Take your own recommendation on every design choice and name it in Alternatives.',
    'Return `stop: { reason }` instead, and the run ends, only when the change is dangerous or ill-advised, or a product ambiguity remains that the code, the task and the thread cannot settle. The reason says what is open, in words the requester can act on.',
  ].join(' ');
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

/** The `previous` placeholder: what the draft file holds on a revision round, and the person's feedback. */
function previousText(previous: string | undefined, round: number, feedback: string | undefined): string {
  if (previous === undefined || feedback === undefined) return 'None. This is the first round.';
  return [
    `This is a revision. Round ${round - 1} of the spec was posted to the thread and the person answered with what to change. The spec file holds round ${round - 1} as posted, its round line set to ${round}.`,
    '',
    'The feedback:',
    dataBlock('feedback', feedback),
    '',
    'Edit only what the feedback changes and keep the rest. Keep the design consistent: when a change makes another section wrong, fix that section too.',
  ].join('\n');
}

/** True when the `spec` slot is an attached document rather than the slot's own file. */
export async function specAttached(work: WorkDir): Promise<boolean> {
  const location = await work.location('spec');
  return location !== undefined && location !== join(work.path, 'spec.md');
}

/**
 * The `plan` step (FACTORY_SPEC §4.5). Runs when the `spec` slot is empty, or the run carries
 * findings from `plan-sign-off` (a revision round); otherwise `continue` at once. A round beyond
 * `limits.revision-rounds` aborts with reason `no sign-off after <n> plan rounds`; a revision of an
 * attached spec aborts with reason `the spec is an attached document: revise it and retry the task`.
 *
 * The harness writes the draft file `<work>/plan-draft/spec.md` (`planDraftText`). An agent with
 * `files` access — cwd the project clone (fetched and checked out at `origin/<base>`), the work
 * directory readable, the draft directory its only write root, reader agents on `models.reader`
 * (SURVEY_SPEC.md §4.1) — starts from the `brief` slot (`briefBlock`), researches the change, writes the
 * design into the draft file and returns `{ signoff, note }`. The harness checks the file
 * (`checkSpecDraft`); a failed check is retried once (the session resumed when the call ran in one
 * and reported it, else a new call with the full prompt), with the problems listed; a second failure
 * aborts with reason `plan wrote an invalid spec: <problems>`. A revision that leaves the document
 * as round `k-1` aborts with reason `plan revision changed nothing`. Otherwise the harness writes the
 * parsed document to the `spec` slot (`renderSpecSlot`), writes `signoff` from the agent's answer
 * when undecided (with a Plan entry), logs `plan: round <k> — <note>` (`plan: round <k>` for a blank
 * note) and writes the artifact `plan`.
 *
 * A revision round follows `agents.session` (EVAL_SPEC.md A4): `warm` resumes the previous round's
 * agent session (its record's cwd is this clone) with `plan-followup.md`, `notes` adds the previous
 * call's reads to the full prompt, `cold` sends the full prompt, `auto` picks `warm` or `notes` by the
 * age of the previous call. Every `ok` call writes the `plan` session record.
 */
export function createPlanStep(options: PlanOptions = {}): Step {
  const now = options.now ?? ((): Date => new Date());
  return {
    name: 'plan',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('plan: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      if (!ctx.work) throw new Error('plan: no work directory in the run context');
      const work = ctx.work;

      const feedback = ctx.findings?.from === 'plan-sign-off' ? ctx.findings.text : undefined;
      const detail = feedback !== undefined ? { detail: feedback } : {};
      const previous = await work.read('spec');
      if (previous !== undefined && feedback === undefined) return { kind: 'continue' };
      if (previous !== undefined && (await specAttached(work))) {
        return { kind: 'abort', reason: 'the spec is an attached document: revise it and retry the task', detail: feedback };
      }

      const round = previous === undefined ? 1 : (parseSpecSlot(previous).round ?? 1) + 1;
      const limit = revisionRoundsOf(ctx.project);
      if (round > limit) return { kind: 'abort', reason: noSignoffReason(limit, 'plan'), ...detail };

      const clone = await cloneAtBase(ctx, options.remote);
      const draftDir = planDraftDir(work);
      const specFile = planDraftFile(work);
      await mkdir(draftDir, { recursive: true });
      await writeFile(specFile, planDraftText(task.id, round, previous), 'utf8');
      const context = await work.read('context');
      const intent = await readIntentSlot(work);
      const chosen = await stepSession(ctx, 'plan', feedback !== undefined, (record) => samePath(record.cwd, clone), now());
      const followupVars: Record<string, string> = chosen.followup
        ? {
            previousRound: String(round - 1),
            round: String(round),
            feedback: dataBlock('feedback', feedback ?? ''),
            baseSha: await revParse(clone, 'HEAD'),
          }
        : {};

      const base = {
        step: 'plan' as const,
        access: 'files' as const,
        cwd: clone,
        readRoots: [work.path],
        writeRoots: [draftDir],
        readers: { model: readerModel(ctx.factory) },
        schema: planSchema,
        vars: {
          ...followupVars,
          ...projectVars(ctx.project),
          clone,
          workDir: work.path,
          specFile,
          task: taskBlock(task, intent !== undefined ? { intent: intent.body } : {}),
          planEntries: planEntriesText(task),
          criteria: criteriaBlock(task),
          brief: await briefBlock(work, clone),
          context: context === undefined ? 'None.' : dataBlock('context', context.trim()),
          previous: previousText(previous, round, feedback),
          signoffRule: signoffRuleText(task),
          unsupervisedRule: unsupervisedRuleText(task),
          notes: chosen.notes,
        },
      };
      const call = {
        ...base,
        ...(chosen.session !== undefined ? { session: chosen.session } : {}),
        ...(chosen.followup ? { followup: 'plan-followup' as const } : {}),
      };
      const first = await callAgent(ctx, call);
      if (!first.ok) return first.result;
      await recordSession(ctx, 'plan', first, { cwd: clone, round, session: chosen.session }, now());
      let output = first.output;
      let costUsd = first.costUsd;
      let checked = checkSpecDraft(await readDraft(specFile), task.id, round);

      if (!checked.ok) {
        const retry = draftRetryText(specFile, checked.problems);
        const session = chosen.session !== undefined && first.sessionId === chosen.session.id ? { id: first.sessionId, resume: true } : undefined;
        const again = await callAgent(ctx, session !== undefined ? { ...base, session, retry } : { ...base, retry });
        if (!again.ok) return again.result;
        const activity = mergeActivity(first.activity, again.activity);
        await recordSession(ctx, 'plan', { ...again, activity }, { cwd: clone, round, session }, now());
        output = again.output;
        costUsd += again.costUsd;
        checked = checkSpecDraft(await readDraft(specFile), task.id, round);
        if (!checked.ok) return { kind: 'abort', reason: `plan wrote an invalid spec: ${checked.problems.join('; ')}`, ...detail };
      }
      const spec = checked.spec;
      if (previous !== undefined && renderSpecSlot({ ...spec, round: round - 1 }) === planDraftText(task.id, round - 1, previous)) {
        return { kind: 'abort', reason: 'plan revision changed nothing', ...detail };
      }
      if (task.unsupervised === true && output.stop !== undefined) {
        const reason = oneLine(output.stop.reason) || 'no reason given';
        await ctx.tasks.update(task.id, { auto: false });
        ctx.task = await ctx.tasks.appendLog(task.id, `plan: stopped — ${reason}`);
        const stopped: PlanArtifact = { round, spec, signoff: output.signoff, written: null, costUsd, stopped: reason };
        await ctx.run.write('plan', stopped);
        return { kind: 'stop', reason };
      }
      await work.write('spec', renderSpecSlot(spec));

      const written = signoffDecision(task, output.signoff);
      if (written !== undefined) {
        await ctx.tasks.update(task.id, { signoff: written.signoff });
        await ctx.tasks.appendPlan(task.id, written.entry);
      }
      const note = oneLine(output.note);
      ctx.task = await ctx.tasks.appendLog(task.id, note === '' ? `plan: round ${round}` : `plan: round ${round} — ${note}`);

      const artifact: PlanArtifact = { round, spec, signoff: output.signoff, written: written ?? null, costUsd };
      await ctx.run.write('plan', artifact);
      return { kind: 'continue' };
    },
  };
}

/** The tool activity of two calls of one step, the second after the first. */
function mergeActivity(a: AgentActivity, b: AgentActivity): AgentActivity {
  const tools = { ...a.tools };
  for (const [name, count] of Object.entries(b.tools)) tools[name] = (tools[name] ?? 0) + count;
  return { tools, reads: [...a.reads, ...b.reads], searches: [...a.searches, ...b.searches] };
}

/** `plan` cloning from the project's GitHub repository. */
export const planStep: Step = createPlanStep();
