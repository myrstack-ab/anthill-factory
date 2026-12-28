import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, taskBlock } from '../agents/prompt.js';
import { planButtons } from '../channel/buttons.js';
import { fromPeople } from '../channel/channel.js';
import type { Button, ThreadMessage } from '../channel/channel.js';
import { revisionRoundsOf } from '../config.js';
import { clearOrder, readOrder, writeOrder } from '../work/order.js';
import { slackMessageLink } from '../report.js';
import { taskKeysIn } from './mention.js';
import type { CriterionMethod, RunContext, Step, StepResult, Task } from '../types.js';
import {
  approvedSketchCriterion,
  readIntentSlot,
  readSketchesSlot,
  readSpecSlot,
  renderSignoffSlot,
  SIGNOFF_SLOTS,
  slotFile,
  specDir,
} from '../work/slots.js';
import type { IntentSlot, SignoffSlotName, SignoffSubject, SketchesSlot, SpecSlot } from '../work/slots.js';
import { readSuspended } from '../work/workdir.js';
import type { WorkDir } from '../work/workdir.js';
import { parseTaskSource } from './file.js';

export const SIGN_OFF_DECISIONS = ['approve', 'revise', 'reject', 'none'] as const;
export type SignOffDecision = (typeof SIGN_OFF_DECISIONS)[number];

export const signOffSchema = z.object({
  decision: z.enum(SIGN_OFF_DECISIONS),
  // A plain number: an integer type adds numeric bounds to the JSON Schema sent to the SDK.
  option: z.number().optional(),
  feedback: z.string().optional(),
  by: z.string().optional(),
  quote: z.string().optional(),
});
export type SignOffOutput = z.infer<typeof signOffSchema>;

// ---- the gate definition ----

/** What a gate's functions get: the run, the task as read at the start of the step, its work directory. */
export interface GateInput {
  ctx: RunContext;
  task: Task;
  work: WorkDir;
}

/** The subject message's body and attachments, without the requester's ping and the how-to-answer line. */
export interface GatePost {
  text: string;
  files: { path: string; title: string }[];
}

/** An approving answer: the option picked (when the gate has options) and the deciding message. */
export interface GateApproval {
  option?: number;
  /** Slack user id of the person who approved. */
  by: string;
  /** ISO 8601, from the deciding message's ts. */
  when: string;
  /** Link to the deciding message; empty when unknown. */
  link: string;
  quote: string;
}

/** What a gate writes on approval: the slot's text, criteria to add to the task, the log line. */
export interface GateApproved {
  slotBody: string;
  criteria?: { method: CriterionMethod; text: string }[];
  log: string;
}

/**
 * A sign-off gate (FACTORY_SPEC §4.5): one definition per subject. `createSignOffGate` turns it
 * into a step; the gate behaviour (post, suspend, classify, act) is the same for every definition.
 */
export interface SignOffGate {
  /** The step name, e.g. `plan-sign-off`. */
  name: string;
  /** The decision slot the gate fills. */
  slot: SignoffSlotName;
  /** Written to the slot's `Subject` line. */
  subject: SignoffSubject;
  /** True when the task's route includes this gate. */
  applies(task: Task): boolean;
  /** The step a revision rewinds to. */
  revise: string;
  /** The subject's current round. */
  roundOf(input: GateInput): Promise<number>;
  /** The subject message. */
  post(input: GateInput): Promise<GatePost>;
  /** The option numbers an answer may pick; `[]` for a go/no-go answer. */
  options(input: GateInput): Promise<number[]>;
  /** What to write on approval. */
  approved(input: GateInput, decision: GateApproval): Promise<GateApproved>;
  /** Optional: a short second message with buttons, posted right after the subject (the plan gate only). */
  buttons?(task: Task, postedAt: string): { text: string; buttons: Button[] };
}

/** A button decision waiting for the gate: `<work>/signoff-click.json`, written by the click handler. */
export interface SignOffClick {
  step: string;
  postedAt: string;
  decision: 'approve' | 'reject';
  by: string;
  at: string;
}

const CLICK_FILE = 'signoff-click.json';

export async function readSignOffClick(work: WorkDir): Promise<SignOffClick | undefined> {
  try {
    return JSON.parse(await readFile(join(work.path, CLICK_FILE), 'utf8')) as SignOffClick;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeSignOffClick(work: WorkDir, click: SignOffClick): Promise<void> {
  await mkdir(work.path, { recursive: true });
  await writeFile(join(work.path, CLICK_FILE), `${JSON.stringify(click, null, 2)}\n`, 'utf8');
}

export async function clearSignOffClick(work: WorkDir): Promise<void> {
  await rm(join(work.path, CLICK_FILE), { force: true });
}

/** The `<gate>` artifact: what this run of the gate did. */
export type SignOffArtifact =
  | { phase: 'posted'; subject: SignoffSubject; round: number; postedAt: string; requester?: string }
  | {
      phase: 'resumed';
      subject: SignoffSubject;
      round: number;
      postedAt: string;
      /** Thread messages after the subject message the agent classified. */
      messages: number;
      /** The agent's answer; absent when there was nothing to classify. */
      agent?: SignOffOutput;
      /** The decision the step acted on (an `approve` without a valid option becomes `none`). */
      decision: SignOffDecision;
      option?: number;
      costUsd: number;
    };

// ---- helpers ----

/** Longest `md` option shown inline in the sketch subject message; a longer one is cut. */
export const MAX_INLINE_MD_CHARS = 3000;

/** Longest spec section shown in the plan subject message; a longer one is cut (the full spec is attached). */
export const MAX_SPEC_SECTION_CHARS = 1500;

/** True when Slack ts `a` is later than ts `b` (`<seconds>.<micros>`, compared exactly). */
export function tsAfter(a: string, b: string): boolean {
  const split = (ts: string): [bigint, bigint] => {
    const [s = '0', f = ''] = ts.split('.');
    return [BigInt(/^\d+$/.test(s) ? s : '0'), BigInt((f.replace(/\D/g, '') + '000000').slice(0, 6))];
  };
  const [as, af] = split(a);
  const [bs, bf] = split(b);
  return as === bs ? af > bf : as > bs;
}

/** A Slack ts as an ISO 8601 time to the second, e.g. `2026-12-16T10:02:11Z`. */
export function tsToIso(ts: string): string {
  const seconds = Number(ts.split('.')[0]);
  if (!Number.isFinite(seconds)) return ts;
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The author of the task's source message (the requester), when the thread still holds it. */
export function requesterOf(messages: readonly ThreadMessage[], source: string): string | undefined {
  const messageTs = parseTaskSource(source)?.messageTs;
  if (messageTs === undefined) return undefined;
  const sourceMessage = messages.find((m) => m.ts === messageTs);
  if (sourceMessage?.factory === true) return undefined;
  const user = sourceMessage?.user;
  return user === undefined || user === '' || user === 'unknown' ? undefined : user;
}

/** The valid option numbers as words: `1`, `1 or 2`, `1, 2 or 3`. */
export function numbersText(numbers: readonly number[]): string {
  if (numbers.length <= 1) return numbers.map(String).join('');
  return `${numbers.slice(0, -1).join(', ')} or ${numbers[numbers.length - 1]}`;
}

/** How to answer: the closing line of every subject message. */
export function howToAnswer(options: readonly number[], taskId?: string): string {
  const several = taskId === undefined ? '' : ` (or *go ${taskId}* when several tasks wait here)`;
  return options.length > 0
    ? `Mention me with the option number${taskId === undefined ? '' : ` (or *${taskId} option n* when several tasks wait here)`}, *no-go*, or what to change.`
    : `Mention me with *go*${several}, *no-go*, or what to change.`;
}

/** False when the text names task keys and none of them is `taskId`: the message is for another task (FAC-30). */
export function addressedTo(text: string, taskId: string, prefix: string): boolean {
  const keys = taskKeysIn(text, prefix);
  return keys.length === 0 || keys.includes(taskId.toUpperCase());
}

/** The subject message as posted: the requester's ping (when known), the gate's text, how to answer. */
export function gateMessage(text: string, requester: string | undefined, options: readonly number[], taskId?: string): string {
  const ping = requester === undefined ? '' : `<@${requester}> `;
  return `${ping}${text.replace(/\s+$/, '')}\n\n${howToAnswer(options, taskId)}`;
}

/** The one-line reminder posted when the answers so far decide nothing. */
export function reminderMessage(taskId: string, options: readonly number[], invalidOption?: number): string {
  if (options.length > 0) {
    const lead = invalidOption === undefined ? `${taskId}: still waiting for sign-off` : `${taskId}: there is no option ${invalidOption}`;
    return `${lead} — mention me with the option number (${numbersText(options)}), *no-go*, or what to change.`;
  }
  return `${taskId}: still waiting for sign-off — mention me with *go*, *no-go*, or what to change.`;
}

/** The subject's name in round counts and reasons: `plan` or `sketch`. */
export function roundNoun(subject: SignoffSubject): 'plan' | 'sketch' | 'intent' {
  return subject === 'plan' ? 'plan' : subject === 'intent' ? 'intent' : 'sketch';
}

/** The abort reason when a subject needs more rounds than `limits.revision-rounds`. */
export function noSignoffReason(rounds: number, noun: 'plan' | 'sketch' | 'intent'): string {
  return `no sign-off after ${rounds} ${noun} rounds`;
}

/** The `waitingFor` of the gate's suspend: `sign-off of plan round <k>`, `sketch round <k>` or `intent round <k>`. */
export function waitingForText(subject: SignoffSubject, round: number): string {
  return `sign-off of ${roundNoun(subject)} round ${round}`;
}

/** The thread message the decision came from: `by`'s message quoting `quote`, else `by`'s last, else the last. */
export function decidingMessage(messages: readonly ThreadMessage[], by: string | undefined, quote: string | undefined): ThreadMessage | undefined {
  const fromBy = by === undefined ? [] : messages.filter((m) => m.user === by);
  const needle = (quote ?? '').trim().slice(0, 60);
  const quoted = needle === '' ? undefined : [...fromBy, ...messages].reverse().find((m) => m.text.includes(needle));
  return quoted ?? fromBy[fromBy.length - 1] ?? messages[messages.length - 1];
}

/**
 * The decision the gate acts on: the agent's, except that with options an `approve` without a
 * number, or with a number no option has, is `none` (with the number, to name it in the reminder),
 * and a `revise` without feedback or quote is `none`. Without options an `approve` carries no option.
 */
export function effectiveDecision(
  output: SignOffOutput,
  options: readonly number[],
): { decision: SignOffDecision; option?: number; invalidOption?: number } {
  if (output.decision !== 'approve') {
    if (output.decision === 'revise' && (output.feedback ?? output.quote ?? '').trim() === '') return { decision: 'none' };
    return { decision: output.decision };
  }
  if (options.length === 0) return { decision: 'approve' };
  if (output.option === undefined) return { decision: 'none' };
  if (!options.includes(output.option)) return { decision: 'none', invalidOption: output.option };
  return { decision: 'approve', option: output.option };
}

/** The `subjectKind` placeholder of the sign-off prompt. */
export function subjectKindText(subject: SignoffSubject, round: number, options: readonly number[]): string {
  const what =
    subject === 'plan'
      ? `The plan (solution design) for the task, round ${round}.`
      : subject === 'intent'
        ? `The intent (what to build and why, not how) for the task, round ${round}.`
        : `Sketch round ${round}: ${options.length > 0 ? `options ${numbersText(options)}` : 'ONE mock-up (option 1)'}.`;
  return options.length > 0
    ? `${what} The answer picks one by number, or says no-go, or what to change.`
    : `${what} There are no options to pick: the answer is go or no-go, or what to change.`;
}

// ---- the gate step ----

/**
 * Builds a sign-off gate step from its definition (FACTORY_SPEC §4.5). It runs when
 * `gate.applies(task)` and the gate's slot is empty; otherwise `continue` at once.
 *
 * - First entry (no `suspended.json` naming this step with a `postedAt`): posts the subject,
 *   pinging the requester, and returns `suspend` with the message's ts and the round.
 * - Resume: an agent without tools (`sign-off`) classifies the thread messages after the subject
 *   message (the people's messages; factory posts are ignored) and the step acts on the decision: `approve`
 *   fills the slot, adds the gate's criteria and continues; `revise` rewinds to `gate.revise` with
 *   the feedback (`budget: false`), or aborts at `limits.revision-rounds`; `reject` stops and
 *   discards the task; `none` posts a reminder and suspends again.
 */
export function createSignOffGate(gate: SignOffGate): Step {
  return {
    name: gate.name,
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error(`${gate.name}: no task in the run context`);
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      if (!gate.applies(task)) return { kind: 'continue' };
      if (!ctx.work) throw new Error(`${gate.name}: no work directory in the run context`);
      const work = ctx.work;
      if (await work.filled(gate.slot)) return { kind: 'continue' };

      const input: GateInput = { ctx, task, work };
      const round = await gate.roundOf(input);
      const options = await gate.options(input);
      const waitingFor = waitingForText(gate.subject, round);

      const messages = await ctx.channel.readThread(ctx.thread);
      const suspended = await readSuspended(work);

      // ---- first entry: post the subject ----
      if (suspended?.step !== gate.name || suspended.postedAt === undefined) {
        const requester = requesterOf(messages, task.source);
        const post = await gate.post(input);
        const text = gateMessage(post.text, requester, options);
        const postOptions = requester !== undefined ? { mentions: [requester] } : {};
        const { ts } =
          post.files.length > 0
            ? await ctx.channel.postFiles(ctx.thread, text, post.files, postOptions)
            : await ctx.channel.post(ctx.thread, text, postOptions);
        const artifact: SignOffArtifact = {
          phase: 'posted',
          subject: gate.subject,
          round,
          postedAt: ts,
          ...(requester !== undefined ? { requester } : {}),
        };
        await ctx.run.write(gate.name, artifact);
        if (gate.buttons !== undefined) {
          try {
            const extra = gate.buttons(task, ts);
            await ctx.channel.post(ctx.thread, extra.text, { buttons: extra.buttons });
          } catch (err) {
            ctx.task = await ctx.tasks.appendLog(task.id, `${gate.name}: could not post the buttons — ${oneLine(err instanceof Error ? err.message : String(err), 300)}`);
          }
        }
        return { kind: 'suspend', waitingFor, postedAt: ts, round };
      }

      // ---- resume: classify the answers ----
      const postedAt = suspended.postedAt;
      const click = await readSignOffClick(work);
      if (click !== undefined) await clearSignOffClick(work);
      const clicked = click !== undefined && click.step === gate.name && click.postedAt === postedAt ? click : undefined;
      const answers = clicked !== undefined ? [] : fromPeople(messages).filter((m) => tsAfter(m.ts, postedAt) && addressedTo(m.text, task.id, ctx.factory.taskPrefix)).map(({ ts, user, text }) => ({ ts, user, text }));
      let agent: SignOffOutput | undefined;
      let costUsd = 0;
      if (answers.length > 0) {
        const post = await gate.post(input);
        const called = await callAgent(ctx, {
          step: 'sign-off',
          as: gate.name,
          access: 'none',
          schema: signOffSchema,
          vars: {
            id: task.id,
            task: taskBlock(task),
            criteria: criteriaBlock(task),
            subjectKind: subjectKindText(gate.subject, round, options),
            subject: dataBlock('subject', gateMessage(post.text, undefined, options)),
            messages: dataBlock('messages', JSON.stringify(answers, null, 2)),
          },
        });
        if (!called.ok) return called.result;
        agent = called.output;
        costUsd = called.costUsd;
      }
      const acted: { decision: SignOffDecision; option?: number; invalidOption?: number } =
        clicked !== undefined ? { decision: clicked.decision } : agent === undefined ? { decision: 'none' as const } : effectiveDecision(agent, options);
      const artifact: SignOffArtifact = {
        phase: 'resumed',
        subject: gate.subject,
        round,
        postedAt,
        messages: answers.length,
        ...(agent !== undefined ? { agent } : {}),
        decision: acted.decision,
        ...(acted.option !== undefined ? { option: acted.option } : {}),
        costUsd,
      };
      await ctx.run.write(gate.name, artifact);

      const message = decidingMessage(answers, agent?.by, agent?.quote);
      const quote = clicked !== undefined ? (clicked.decision === 'approve' ? 'Go button' : 'Abandon button') : (agent?.quote ?? '').trim() || message?.text.trim() || '';
      const by = clicked?.by ?? message?.user ?? agent?.by ?? 'unknown';

      // A person's answer (thread reply or button click) supersedes the standing order's message and guidance.
      const answered = clicked !== undefined || answers.length > 0;
      const supersede = async (): Promise<void> => {
        if (!answered || (acted.decision !== 'approve' && acted.decision !== 'revise')) return;
        const standing = await readOrder(work);
        if (standing === undefined) return;
        const { request: _request, guidance: _guidance, refusal: _refusal, ...kept } = standing;
        if (kept.overrides === undefined && kept.continueFrom === undefined) await clearOrder(work);
        else await writeOrder(work, kept);
        if (ctx.order !== undefined) {
          const { request: _r, guidance: _g, refusal: _f, ...rest } = ctx.order;
          ctx.order = rest;
        }
        ctx.task = await ctx.tasks.appendLog(task.id, `${gate.name}: the person's answer replaces the standing order's guidance`);
      };

      switch (acted.decision) {
        case 'approve': {
          const approval: GateApproval = {
            ...(acted.option !== undefined ? { option: acted.option } : {}),
            by,
            when: clicked !== undefined ? clicked.at : message !== undefined ? tsToIso(message.ts) : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            link: clicked !== undefined ? slackMessageLink(ctx.thread.channel, postedAt, ctx.thread.threadTs) : message !== undefined ? slackMessageLink(ctx.thread.channel, message.ts, ctx.thread.threadTs) : '',
            quote: quote || '(no message)',
          };
          const approved = await gate.approved(input, approval);
          await work.write(gate.slot, approved.slotBody);
          const added = (approved.criteria ?? []).filter((c) => !task.acceptance.some((a) => a.text === c.text));
          if (added.length > 0) {
            await ctx.tasks.setAcceptance(task.id, [
              ...task.acceptance.map(({ method, text }) => ({ method, text })),
              ...added,
            ]);
          }
          ctx.task = await ctx.tasks.appendLog(task.id, approved.log);
          await supersede();
          return { kind: 'continue' };
        }
        case 'revise': {
          const feedback = (agent?.feedback ?? '').trim() || quote;
          const limit = revisionRoundsOf(ctx.project);
          if (round >= limit) return { kind: 'abort', reason: noSignoffReason(limit, roundNoun(gate.subject)), detail: feedback };
          ctx.task = await ctx.tasks.appendLog(task.id, `${gate.name}: round ${round} to revise — ${oneLine(feedback, 400)}`);
          await supersede();
          return { kind: 'rewind', to: gate.revise, findings: feedback, budget: false };
        }
        case 'reject':
          return { kind: 'stop', reason: oneLine(quote || 'no-go', 2000), status: 'discarded' };
        case 'none': {
          await ctx.channel.post(ctx.thread, reminderMessage(task.id, options, acted.invalidOption));
          return { kind: 'suspend', waitingFor, postedAt, round };
        }
      }
    },
  };
}

// ---- plan-sign-off ----

function cut(text: string, max: number, tail: string): string {
  return text.length > max ? `${text.slice(0, max).replace(/\s+$/, '')}\n… (cut; ${tail})` : text;
}

/** The sections of the spec the plan subject message shows, in order. */
export const PLAN_MESSAGE_SECTIONS = ['Summary', 'Implications', 'Risks', 'Changes'] as const;

/** The file name of a posted spec round: `<ID>-spec-round-<k>.md`. */
export function specFileName(taskId: string, round: number): string {
  return `${taskId}-spec-round-${round}.md`;
}

/**
 * The plan subject message's text (FACTORY_SPEC §4.5): `<ID>: plan for "<title>" — round <k>. I
 * start once you sign off.`, then the spec's Summary, Implications, Risks and Changes, each under a
 * bold heading and cut at `MAX_SPEC_SECTION_CHARS`. A spec without these sections (an attached
 * document) says the spec is attached.
 */
export function planSubjectText(task: Pick<Task, 'id' | 'title'>, spec: SpecSlot, round: number): string {
  const out = [`${task.id}: plan for "${oneLine(task.title, 200)}" — round ${round}. I start once you sign off.`];
  let shown = 0;
  for (const heading of PLAN_MESSAGE_SECTIONS) {
    const body = spec.sections.get(heading)?.trim();
    if (body === undefined || body === '') continue;
    out.push('', `*${heading}*`, cut(body, MAX_SPEC_SECTION_CHARS, 'the full spec is attached'));
    shown += 1;
  }
  if (shown === 0) out.push('', 'The spec is attached.');
  return out.join('\n');
}

async function requireSpec(work: WorkDir): Promise<SpecSlot> {
  const spec = await readSpecSlot(work);
  if (spec === undefined) throw new Error('plan-sign-off: the spec slot is empty');
  return spec;
}

/** The plan gate: posts the `spec` slot for a go/no-go before the build; a revision rewinds to `plan`. */
export const planSignOffGate: SignOffGate = {
  name: 'plan-sign-off',
  slot: SIGNOFF_SLOTS.plan,
  subject: 'plan',
  revise: 'plan',
  applies: (task) => task.signoff === true && task.unsupervised !== true,
  async roundOf({ work }) {
    return (await requireSpec(work)).round ?? 1;
  },
  async options() {
    return [];
  },
  async post({ task, work }) {
    const spec = await requireSpec(work);
    const round = spec.round ?? 1;
    const dir = specDir(work);
    await mkdir(dir, { recursive: true });
    const file = join(dir, specFileName(task.id, round));
    const source = await work.location('spec');
    if (source !== undefined) await copyFile(source, file);
    else await writeFile(file, spec.text, 'utf8');
    return {
      text: planSubjectText(task, spec, round),
      files: [{ path: file, title: `${task.id} spec, round ${round}` }],
    };
  },
  buttons: (task, postedAt) => ({
    text: `${task.id}: sign off the plan here or reply in the thread.`,
    buttons: planButtons(task.id, postedAt),
  }),
  async approved({ work }, decision) {
    const round = (await requireSpec(work)).round ?? 1;
    return {
      slotBody: renderSignoffSlot({ subject: 'plan', round, by: decision.by, when: decision.when, link: decision.link, quote: decision.quote }),
      log: `plan-sign-off: plan round ${round} approved by ${decision.by}`,
    };
  },
};

// ---- sketch-sign-off ----

function codeBlock(text: string): string {
  const body = text.replaceAll('```', "'''").replace(/\s+$/, '');
  return ['```', body, '```'].join('\n');
}

/**
 * The sketch subject message's text (FACTORY_SPEC §4.5): a heading line, then per option `<n>.
 * *<title>* — <summary>`, an `md` option's text (from `inline`) below it as a code block, cut at
 * `MAX_INLINE_MD_CHARS`. The pictures go with the message as files.
 */
export function sketchSubjectText(
  task: Pick<Task, 'id' | 'title'>,
  sketches: SketchesSlot,
  inline: ReadonlyMap<number, string> = new Map(),
): string {
  const { round, options, plan } = sketches;
  const count = options.length === 1 ? '1 option' : `${options.length} options`;
  const kind = plan === 'single' ? 'a sketch' : 'sketches';
  const out = [`${task.id}: ${kind} for "${oneLine(task.title, 200)}" — round ${round}, ${count}. I build it once you sign off.`, ''];
  for (const option of options) {
    out.push(`${option.n}. *${oneLine(option.title, 200)}* — ${oneLine(option.summary, 600)}`);
    const md = inline.get(option.n);
    if (md !== undefined) {
      const text = md.length > MAX_INLINE_MD_CHARS ? `${md.slice(0, MAX_INLINE_MD_CHARS)}\n… (cut)` : md;
      out.push(codeBlock(text));
    }
  }
  return out.join('\n');
}

/** True when a task's plan asks for sketches. */
function hasSketches(task: Pick<Task, 'sketch'>): boolean {
  return task.sketch === 'single' || task.sketch === 'options';
}

async function requireSketches(work: WorkDir): Promise<SketchesSlot> {
  const sketches = await readSketchesSlot(work);
  if (sketches === undefined) throw new Error('sketch-sign-off: the sketches slot is empty or unreadable');
  return sketches;
}

/**
 * The sketch gate: posts the newest sketch round (pictures, numbered options for `options`); an
 * approval adds the `[human]` criterion of the approved option; a revision rewinds to `sketch`.
 */
export const sketchSignOffGate: SignOffGate = {
  name: 'sketch-sign-off',
  slot: SIGNOFF_SLOTS.sketches,
  subject: 'sketches',
  revise: 'sketch',
  applies: (task) => hasSketches(task) && task.unsupervised !== true,
  async roundOf({ work }) {
    return (await requireSketches(work)).round;
  },
  async options({ work }) {
    const sketches = await requireSketches(work);
    return sketches.plan === 'options' ? sketches.options.map((o) => o.n) : [];
  },
  async post({ task, work }) {
    const sketches = await requireSketches(work);
    const inline = new Map<number, string>();
    const files: GatePost['files'] = [];
    for (const option of sketches.options) {
      if (option.picture !== undefined) {
        files.push({ path: slotFile(work, option.picture), title: `${option.n}. ${oneLine(option.title, 200)}` });
      } else {
        inline.set(option.n, await readFile(slotFile(work, option.source), 'utf8'));
      }
    }
    return { text: sketchSubjectText(task, sketches, inline), files };
  },
  async approved({ work }, decision) {
    const sketches = await requireSketches(work);
    const option = sketches.options.find((o) => o.n === (decision.option ?? sketches.options[0]?.n));
    if (option === undefined) throw new Error('sketch-sign-off: the approved option is not in the sketches slot');
    const round = sketches.round;
    return {
      slotBody: renderSignoffSlot({
        subject: 'sketches',
        round,
        option: option.n,
        title: option.title,
        source: option.source,
        ...(option.picture !== undefined ? { picture: option.picture } : {}),
        by: decision.by,
        when: decision.when,
        link: decision.link,
        quote: decision.quote,
      }),
      criteria: [{ method: 'human', text: approvedSketchCriterion(option.n, round) }],
      log: `sketch-sign-off: option ${option.n} (round ${round}) approved by ${decision.by}`,
    };
  },
};

// ---- intent-sign-off ----

async function requireIntent(work: WorkDir): Promise<IntentSlot> {
  const intent = await readIntentSlot(work);
  if (intent === undefined) throw new Error('intent-sign-off: the intent slot is empty or unreadable');
  return intent;
}

/** The intent gate (FAC-39): posts the `intent` slot for a go/no-go before the design; a revision rewinds to `ideation`. */
export const intentSignOffGate: SignOffGate = {
  name: 'intent-sign-off',
  slot: SIGNOFF_SLOTS.intent,
  subject: 'intent',
  revise: 'ideation',
  applies: (task) => task.ideation === true && task.unsupervised !== true,
  async roundOf({ work }) {
    return (await requireIntent(work)).round;
  },
  async options() {
    return [];
  },
  async post({ task, work }) {
    const intent = await requireIntent(work);
    return {
      text: `${task.id}: intent for "${oneLine(task.title, 200)}" — round ${intent.round}. I design the solution once you sign off.\n\n${intent.body}`,
      files: [],
    };
  },
  buttons: (task, postedAt) => ({
    text: `${task.id}: sign off the intent here or reply in the thread.`,
    buttons: planButtons(task.id, postedAt),
  }),
  async approved({ work }, decision) {
    const round = (await requireIntent(work)).round;
    return {
      slotBody: renderSignoffSlot({ subject: 'intent', round, by: decision.by, when: decision.when, link: decision.link, quote: decision.quote }),
      log: `intent-sign-off: intent round ${round} approved by ${decision.by}`,
    };
  },
};

/** The `plan-sign-off` step. */
export const planSignOffStep: Step = createSignOffGate(planSignOffGate);

/** The `sketch-sign-off` step. */
export const sketchSignOffStep: Step = createSignOffGate(sketchSignOffGate);

/** The `intent-sign-off` step. */
export const intentSignOffStep: Step = createSignOffGate(intentSignOffGate);
