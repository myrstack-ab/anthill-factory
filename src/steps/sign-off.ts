import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, taskBlock } from '../agents/prompt.js';
import type { ThreadMessage } from '../channel/channel.js';
import { sketchRoundsOf } from '../config.js';
import { slackMessageLink } from '../report.js';
import type { RunContext, Step, StepResult, Task } from '../types.js';
import { approvedSketchCriterion, readSketchesSlot, renderSignoffSlot, slotFile } from '../work/slots.js';
import type { SignoffRecord, SketchesSlot } from '../work/slots.js';
import { readSuspended } from '../work/workdir.js';
import { parseTaskSource } from './file.js';
import { noSignoffReason, wantsSketches } from './sketch.js';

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

/** What `sign-off` waits on: the newest sketch round, or the plan (ROUTE_SPEC §5). */
export type SignOffSubject = { kind: 'sketches'; sketches: SketchesSlot } | { kind: 'plan' };

/** The `sign-off` artifact: what this run of the step did. */
export type SignOffArtifact =
  | { phase: 'posted'; subject: 'sketches' | 'plan'; round?: number; postedAt: string; requester?: string }
  | {
      phase: 'resumed';
      subject: 'sketches' | 'plan';
      round?: number;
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

/** Longest `md` option shown inline in the subject message; a longer one is cut. */
export const MAX_INLINE_MD_CHARS = 3000;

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
  const user = messages.find((m) => m.ts === messageTs)?.user;
  return user === undefined || user === '' || user === 'unknown' ? undefined : user;
}

/** The valid option numbers as words: `1`, `1 or 2`, `1, 2 or 3`. */
export function numbersText(numbers: readonly number[]): string {
  if (numbers.length <= 1) return numbers.map(String).join('');
  return `${numbers.slice(0, -1).join(', ')} or ${numbers[numbers.length - 1]}`;
}

/** How to answer a subject (ROUTE_SPEC §5): the closing line of every subject message and of the reminder. */
export function howToAnswer(subject: SignOffSubject): string {
  if (subject.kind === 'sketches' && subject.sketches.plan === 'options') {
    return 'Mention me with the option number, *no-go*, or what to change.';
  }
  return 'Mention me with *go*, *no-go*, or what to change.';
}

function codeBlock(text: string): string {
  const body = text.replaceAll('```', "'''").replace(/\s+$/, '');
  return ['```', body, '```'].join('\n');
}

/**
 * The subject message (ROUTE_SPEC §5). Sketches: a heading line, then per option `<n>. *<title>* —
 * <summary>`, an `md` option's text below it as a code block; the pictures go with the message as
 * files. Plan: the description, the plan reason and the numbered criteria. Either way the message
 * starts with the requester's mention (when known) and ends with how to answer.
 */
export function subjectMessage(
  task: Pick<Task, 'id' | 'title' | 'description' | 'plan' | 'acceptance'>,
  subject: SignOffSubject,
  requester: string | undefined,
  inline: ReadonlyMap<number, string> = new Map(),
): string {
  const ping = requester === undefined ? '' : `<@${requester}> `;
  const out: string[] = [];
  if (subject.kind === 'sketches') {
    const { round, options, plan } = subject.sketches;
    const count = options.length === 1 ? '1 option' : `${options.length} options`;
    const kind = plan === 'single' ? 'a sketch' : 'sketches';
    out.push(`${ping}${task.id}: ${kind} for "${oneLine(task.title, 200)}" — round ${round}, ${count}. I build it once you sign off.`, '');
    for (const option of options) {
      out.push(`${option.n}. *${oneLine(option.title, 200)}* — ${oneLine(option.summary, 600)}`);
      const md = inline.get(option.n);
      if (md !== undefined) {
        const cut = md.length > MAX_INLINE_MD_CHARS ? `${md.slice(0, MAX_INLINE_MD_CHARS)}\n… (cut)` : md;
        out.push(codeBlock(cut));
      }
    }
  } else {
    out.push(`${ping}${task.id}: sign-off needed before I build "${oneLine(task.title, 200)}".`, '');
    out.push(task.description.trim(), '');
    const entry = task.plan?.[task.plan.length - 1];
    if (entry !== undefined) out.push(`Plan: ${entry.replace(/^\d{4}-\d{2}-\d{2}\s+/, '')}`, '');
    out.push('Acceptance criteria:');
    if (task.acceptance.length === 0) out.push('(none)');
    for (const c of task.acceptance) out.push(`${c.n}. [${c.method}] ${c.text}`);
  }
  out.push('', howToAnswer(subject));
  return out.join('\n');
}

/** The one-line reminder posted when the answers so far decide nothing (ROUTE_SPEC §5). */
export function reminderMessage(taskId: string, subject: SignOffSubject, invalidOption?: number): string {
  if (subject.kind === 'sketches' && subject.sketches.plan === 'options') {
    const numbers = numbersText(subject.sketches.options.map((o) => o.n));
    const lead = invalidOption === undefined ? `${taskId}: still waiting for sign-off` : `${taskId}: there is no option ${invalidOption}`;
    return `${lead} — mention me with the option number (${numbers}), *no-go*, or what to change.`;
  }
  return `${taskId}: still waiting for sign-off — mention me with *go*, *no-go*, or what to change.`;
}

/** The `waitingFor` of the suspend. */
function waitingFor(subject: SignOffSubject): string {
  return subject.kind === 'sketches' ? `sign-off of sketch round ${subject.sketches.round}` : 'sign-off of the plan';
}

/** The thread message the decision came from: `by`'s message quoting `quote`, else `by`'s last, else the last. */
export function decidingMessage(messages: readonly ThreadMessage[], by: string | undefined, quote: string | undefined): ThreadMessage | undefined {
  const fromBy = by === undefined ? [] : messages.filter((m) => m.user === by);
  const needle = (quote ?? '').trim().slice(0, 60);
  const quoted = needle === '' ? undefined : [...fromBy, ...messages].reverse().find((m) => m.text.includes(needle));
  return quoted ?? fromBy[fromBy.length - 1] ?? messages[messages.length - 1];
}

/**
 * The decision the step acts on: the agent's, except that an `approve` of `options` without a
 * number, or with a number no option has, is `none` (with the number, to name it in the
 * reminder). An `approve` of `single` chooses option 1.
 */
export function effectiveDecision(
  output: SignOffOutput,
  subject: SignOffSubject,
): { decision: SignOffDecision; option?: number; invalidOption?: number } {
  if (output.decision !== 'approve') {
    if (output.decision === 'revise' && (output.feedback ?? output.quote ?? '').trim() === '') return { decision: 'none' };
    return { decision: output.decision };
  }
  if (subject.kind === 'plan') return { decision: 'approve' };
  const numbers = subject.sketches.options.map((o) => o.n);
  if (subject.sketches.plan === 'single') return { decision: 'approve', option: numbers[0] ?? 1 };
  if (output.option === undefined) return { decision: 'none' };
  if (!numbers.includes(output.option)) return { decision: 'none', invalidOption: output.option };
  return { decision: 'approve', option: output.option };
}

/** True when the task's route has a sign-off: `signoff: yes`, or a `sketch` other than `none`. */
export function wantsSignOff(task: Pick<Task, 'signoff' | 'sketch'>): boolean {
  return task.signoff === true || wantsSketches(task);
}

function subjectKindText(subject: SignOffSubject): string {
  if (subject.kind === 'plan') {
    return 'The plan for the task: its description, the reason it needs a sign-off and its acceptance criteria. There are no options.';
  }
  const { round, plan, options } = subject.sketches;
  return plan === 'single'
    ? `Sketch round ${round}: ONE mock-up (option 1). The answer is go or no-go, or what to change.`
    : `Sketch round ${round}: options ${numbersText(options.map((o) => o.n))}. The answer picks one by number, or says no-go, or what to change.`;
}

/**
 * The `sign-off` step (ROUTE_SPEC §5): a person approves the newest sketch round, or the plan, in
 * the thread before the build starts. Runs when the task has `signoff: yes` (or sketches) and the
 * `signoff` slot is empty; otherwise `continue` at once.
 *
 * - First entry (no `suspended.json` naming this step with a `postedAt`): posts the subject,
 *   pinging the requester, and returns `suspend` with the message's ts and the round.
 * - Resume: an agent without tools classifies the thread messages after the subject message
 *   (the channel never returns the bot's own) and the step acts on the decision: `approve` writes
 *   the `signoff` slot (sketches: adds the `[human]` criterion) and continues; `revise` rewinds to
 *   `sketch` with the feedback (plan: stops with `auto: no`; past `limits.sketch-rounds`: aborts);
 *   `reject` stops and discards the task; `none` posts a reminder and suspends again.
 */
export const signOffStep: Step = {
  name: 'sign-off',
  async run(ctx: RunContext): Promise<StepResult> {
    if (!ctx.task) throw new Error('sign-off: no task in the run context');
    const task = await ctx.tasks.read(ctx.task.id);
    ctx.task = task;
    if (!wantsSignOff(task)) return { kind: 'continue' };
    if (!ctx.work) throw new Error('sign-off: no work directory in the run context');
    const work = ctx.work;
    if (await work.filled('signoff')) return { kind: 'continue' };

    const sketches = wantsSketches(task) ? await readSketchesSlot(work) : undefined;
    const subject: SignOffSubject = sketches !== undefined ? { kind: 'sketches', sketches } : { kind: 'plan' };
    const round = subject.kind === 'sketches' ? subject.sketches.round : undefined;
    const roundField = round !== undefined ? { round } : {};

    const messages = await ctx.channel.readThread(ctx.thread);
    const suspended = await readSuspended(work);

    // ---- first entry: post the subject ----
    if (suspended?.step !== 'sign-off' || suspended.postedAt === undefined) {
      const requester = requesterOf(messages, task.source);
      const inline = new Map<number, string>();
      const files: { path: string; title: string }[] = [];
      if (subject.kind === 'sketches') {
        for (const option of subject.sketches.options) {
          if (option.picture !== undefined) {
            files.push({ path: slotFile(work, option.picture), title: `${option.n}. ${oneLine(option.title, 200)}` });
          } else {
            inline.set(option.n, await readFile(slotFile(work, option.source), 'utf8'));
          }
        }
      }
      const text = subjectMessage(task, subject, requester, inline);
      const postOptions = requester !== undefined ? { mentions: [requester] } : {};
      const { ts } =
        files.length > 0
          ? await ctx.channel.postFiles(ctx.thread, text, files, postOptions)
          : await ctx.channel.post(ctx.thread, text, postOptions);
      const artifact: SignOffArtifact = {
        phase: 'posted',
        subject: subject.kind,
        ...roundField,
        postedAt: ts,
        ...(requester !== undefined ? { requester } : {}),
      };
      await ctx.run.write('sign-off', artifact);
      return { kind: 'suspend', waitingFor: waitingFor(subject), postedAt: ts, ...roundField };
    }

    // ---- resume: classify the answers ----
    const postedAt = suspended.postedAt;
    const answers = messages.filter((m) => tsAfter(m.ts, postedAt)).map(({ ts, user, text }) => ({ ts, user, text }));
    let agent: SignOffOutput | undefined;
    let costUsd = 0;
    if (answers.length > 0) {
      const called = await callAgent(ctx, {
        step: 'sign-off',
        access: 'none',
        schema: signOffSchema,
        vars: {
          id: task.id,
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          subjectKind: subjectKindText(subject),
          subject: dataBlock('subject', subjectMessage(task, subject, undefined)),
          messages: dataBlock('messages', JSON.stringify(answers, null, 2)),
        },
      });
      if (!called.ok) return called.result;
      agent = called.output;
      costUsd = called.costUsd;
    }
    const acted = agent === undefined ? { decision: 'none' as const } : effectiveDecision(agent, subject);
    const artifact: SignOffArtifact = {
      phase: 'resumed',
      subject: subject.kind,
      ...roundField,
      postedAt,
      messages: answers.length,
      ...(agent !== undefined ? { agent } : {}),
      decision: acted.decision,
      ...(acted.option !== undefined ? { option: acted.option } : {}),
      costUsd,
    };
    await ctx.run.write('sign-off', artifact);

    const message = decidingMessage(answers, agent?.by, agent?.quote);
    const quote = (agent?.quote ?? '').trim() || message?.text.trim() || '';
    const by = message?.user ?? agent?.by ?? 'unknown';

    switch (acted.decision) {
      case 'approve': {
        const option = subject.kind === 'sketches' ? subject.sketches.options.find((o) => o.n === acted.option) : undefined;
        const record: SignoffRecord = {
          subject: subject.kind,
          ...roundField,
          ...(option !== undefined
            ? { option: option.n, title: option.title, source: option.source, ...(option.picture !== undefined ? { picture: option.picture } : {}) }
            : {}),
          by,
          when: message !== undefined ? tsToIso(message.ts) : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          link: message !== undefined ? slackMessageLink(ctx.thread.channel, message.ts, ctx.thread.threadTs) : '',
          quote: quote || '(no message)',
        };
        await work.write('signoff', renderSignoffSlot(record));
        if (option !== undefined && round !== undefined) {
          const text = approvedSketchCriterion(option.n, round);
          if (!task.acceptance.some((c) => c.text === text)) {
            await ctx.tasks.setAcceptance(task.id, [
              ...task.acceptance.map(({ method, text: t }) => ({ method, text: t })),
              { method: 'human', text },
            ]);
          }
        }
        ctx.task = await ctx.tasks.appendLog(
          task.id,
          option !== undefined
            ? `sign-off: option ${option.n} (round ${round}) approved by ${by}`
            : `sign-off: plan approved by ${by}`,
        );
        return { kind: 'continue' };
      }
      case 'revise': {
        const feedback = (agent?.feedback ?? '').trim() || quote;
        if (subject.kind === 'plan') {
          ctx.task = await ctx.tasks.update(task.id, { auto: false });
          return { kind: 'stop', reason: oneLine(feedback, 2000) };
        }
        const limit = sketchRoundsOf(ctx.project);
        if (subject.sketches.round >= limit) return { kind: 'abort', reason: noSignoffReason(limit), detail: feedback };
        ctx.task = await ctx.tasks.appendLog(task.id, `sign-off: round ${subject.sketches.round} to revise — ${oneLine(feedback, 400)}`);
        return { kind: 'rewind', to: 'sketch', findings: feedback, budget: false };
      }
      case 'reject':
        return { kind: 'stop', reason: oneLine(quote || 'no-go', 2000), status: 'discarded' };
      case 'none': {
        await ctx.channel.post(ctx.thread, reminderMessage(task.id, subject, acted.invalidOption));
        return { kind: 'suspend', waitingFor: waitingFor(subject), postedAt, ...roundField };
      }
    }
  },
};
