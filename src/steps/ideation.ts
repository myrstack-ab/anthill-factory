import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { fromPeople, threadContext } from '../channel/channel.js';
import { readerModel, revisionRoundsOf } from '../config.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { MAX_INTENT_CHARS, readIntentSlot, renderIntentSlot } from '../work/slots.js';
import { readSuspended } from '../work/workdir.js';
import type { WorkDir } from '../work/workdir.js';
import { briefBlock } from './brief.js';
import { cloneAtBase } from './judge.js';
import { addressedTo, noSignoffReason, requesterOf, tsAfter } from './sign-off.js';

/** How many times the step may ask questions while it writes one round of the intent. */
export const MAX_QUESTION_ROUNDS = 3;

/** What the `ideation` agent returns: more questions, or the intent. */
export const ideationSchema = z.object({
  /** `ask`: `message` holds questions, assumptions and decisions for the requester; `intent`: `message` is the intent. */
  next: z.enum(['ask', 'intent']),
  message: z.string(),
  /** One sentence for the task log. */
  note: z.string(),
});
export type IdeationOutput = z.infer<typeof ideationSchema>;

/** One batch of questions posted to the thread and the replies it got. */
export interface IdeationExchange {
  round: number;
  /** Slack ts of the posted message. */
  postedAt: string;
  questions: string;
  answers: { ts: string; user: string; text: string }[];
}

/** `<work>/ideation.json`: the interview so far. */
export interface IdeationState {
  round: number;
  /** The intent of the round before, on a revision. */
  previous?: string;
  /** What the person asked to change, on a revision. */
  feedback?: string;
  exchanges: IdeationExchange[];
}

/** The `ideation` artifact. */
export interface IdeationArtifact {
  round: number;
  questions: number;
  costUsd: number;
}

const STATE_FILE = 'ideation.json';

export async function readIdeationState(work: WorkDir): Promise<IdeationState | undefined> {
  try {
    return JSON.parse(await readFile(join(work.path, STATE_FILE), 'utf8')) as IdeationState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeIdeationState(work: WorkDir, state: IdeationState): Promise<void> {
  await mkdir(work.path, { recursive: true });
  await writeFile(join(work.path, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export async function clearIdeationState(work: WorkDir): Promise<void> {
  await rm(join(work.path, STATE_FILE), { force: true });
}

/** The ts of every message the transcript shows: each exchange's question post and its answers. */
export function transcriptTs(exchanges: readonly IdeationExchange[]): string[] {
  return exchanges.flatMap((e) => [e.postedAt, ...e.answers.map((a) => a.ts)]);
}

/** The exchanges as text for the prompt: each batch of questions with the answers it got. */
export function transcriptText(exchanges: readonly IdeationExchange[]): string {
  if (exchanges.length === 0) return 'None.';
  const parts = exchanges.map((e, i) => {
    const answers = e.answers.length === 0 ? '(no answer yet)' : e.answers.map((a) => `- ${a.user}: ${a.text}`).join('\n');
    return `## Questions ${i + 1}\n${e.questions}\n\n## Answers ${i + 1}\n${answers}`;
  });
  return dataBlock('transcript', parts.join('\n\n'));
}

/** What is wrong with the agent's answer, or none. */
export function ideationProblems(output: IdeationOutput, questionsLeft: number): string[] {
  const message = output.message.trim();
  if (output.next === 'ask') {
    const problems: string[] = [];
    if (questionsLeft <= 0) problems.push(`no more questions are allowed (the limit is ${MAX_QUESTION_ROUNDS}): write the intent`);
    if (message === '') problems.push('the questions are empty');
    return problems;
  }
  if (message === '') return ['the intent is empty'];
  if (message.length > MAX_INTENT_CHARS) return [`the intent is ${message.length} characters; at most ${MAX_INTENT_CHARS} (one A4 page)`];
  return [];
}

export interface IdeationOptions {
  /** Clone source used when the factory has no clone of the project yet. */
  remote?: string;
}

/**
 * The `ideation` step (FAC-39): an interview that ends in the `intent` slot. It continues at once
 * when the task has no `ideation: yes`, in unsupervised mode, or when the slot already holds an
 * intent from ideation and no revision asks for another. Otherwise an agent reads the survey report
 * and either asks the requester questions (posted to the thread; the run suspends until they
 * answer) or writes the intent. A revision from `intent-sign-off` starts the next round.
 */
export function createIdeationStep(options: IdeationOptions = {}): Step {
  return {
    name: 'ideation',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('ideation: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      if (task.ideation !== true || task.unsupervised === true) return { kind: 'continue' };
      if (!ctx.work) throw new Error('ideation: no work directory in the run context');
      const work = ctx.work;

      const held = await readIntentSlot(work);
      const feedback = ctx.findings?.from === 'intent-sign-off' ? ctx.findings.text : undefined;
      if (held?.source === 'ideation' && feedback === undefined) return { kind: 'continue' };

      let state = (await readIdeationState(work)) ?? { round: 1, exchanges: [] };
      if (feedback !== undefined && held !== undefined) {
        const round = Math.max(state.round, held.round) + 1;
        const limit = revisionRoundsOf(ctx.project);
        if (round > limit) return { kind: 'abort', reason: noSignoffReason(limit, 'intent'), detail: feedback };
        state = { round, previous: held.body, feedback, exchanges: [] };
        await work.discard('intent');
        await writeIdeationState(work, state);
      }

      const messages = await ctx.channel.readThread(ctx.thread);
      const waitingFor = (n: number): string => `answers to ideation questions ${n}`;

      // ---- resume: collect the answers to the last questions ----
      const suspended = await readSuspended(work);
      const last = state.exchanges[state.exchanges.length - 1];
      if (last !== undefined && last.answers.length === 0 && suspended?.step === 'ideation' && suspended.postedAt === last.postedAt) {
        const answers = fromPeople(messages)
          .filter((m) => tsAfter(m.ts, last.postedAt) && addressedTo(m.text, task.id, ctx.factory.taskPrefix))
          .map(({ ts, user, text }) => ({ ts, user, text }));
        if (answers.length === 0) {
          await ctx.channel.post(ctx.thread, `${task.id}: still waiting for answers to my questions — mention me with them.`);
          return { kind: 'suspend', waitingFor: waitingFor(state.exchanges.length), postedAt: last.postedAt, round: state.round };
        }
        last.answers = answers;
        await writeIdeationState(work, state);
      }

      // ---- the agent ----
      const clone = await cloneAtBase(ctx, options.remote);
      const context = await work.read('context');
      const questionsLeft = MAX_QUESTION_ROUNDS - state.exchanges.length;
      const base = {
        step: 'ideation' as const,
        access: 'read' as const,
        cwd: clone,
        readers: { model: readerModel(ctx.factory) },
        schema: ideationSchema,
        vars: {
          ...projectVars(ctx.project),
          clone,
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          brief: await briefBlock(work, clone),
          context: context === undefined ? 'None.' : dataBlock('context', context.trim()),
          thread: dataBlock('thread', JSON.stringify(threadContext(messages, transcriptTs(state.exchanges)), null, 2)),
          transcript: transcriptText(state.exchanges),
          previous: state.previous === undefined ? 'None.' : dataBlock('previous-intent', state.previous),
          feedback: state.feedback === undefined ? 'None.' : dataBlock('feedback', state.feedback),
          questionsLeft: String(Math.max(questionsLeft, 0)),
          maxQuestionRounds: String(MAX_QUESTION_ROUNDS),
          maxIntentChars: MAX_INTENT_CHARS.toLocaleString('en-US'),
        },
      };
      const first = await callAgent(ctx, base);
      if (!first.ok) return first.result;
      let output = first.output;
      let costUsd = first.costUsd;
      let problems = ideationProblems(output, questionsLeft);
      if (problems.length > 0) {
        const again = await callAgent(ctx, {
          ...base,
          retry: `Your answer was rejected: ${problems.join('; ')}.\nAnswer again, fixing this.`,
        });
        if (!again.ok) return again.result;
        output = again.output;
        costUsd += again.costUsd;
        problems = ideationProblems(output, questionsLeft);
        if (problems.length > 0) return { kind: 'abort', reason: `ideation wrote an invalid intent: ${problems.join('; ')}` };
      }
      const note = oneLine(output.note);

      if (output.next === 'ask') {
        const n = state.exchanges.length + 1;
        const requester = requesterOf(messages, task.source);
        const ping = requester === undefined ? '' : `<@${requester}> `;
        const text =
          `${ping}${task.id}: questions about "${oneLine(task.title, 200)}" before I write the intent (${n} of ${MAX_QUESTION_ROUNDS}).\n\n` +
          `${output.message.trim()}\n\nMention me with your answers.`;
        const { ts } = await ctx.channel.post(ctx.thread, text, requester !== undefined ? { mentions: [requester] } : {});
        state.exchanges.push({ round: state.round, postedAt: ts, questions: output.message.trim(), answers: [] });
        await writeIdeationState(work, state);
        ctx.task = await ctx.tasks.appendLog(task.id, note === '' ? `ideation: questions ${n}` : `ideation: questions ${n} — ${note}`);
        const asked: IdeationArtifact = { round: state.round, questions: state.exchanges.length, costUsd };
        await ctx.run.write('ideation', asked);
        return { kind: 'suspend', waitingFor: waitingFor(n), postedAt: ts, round: state.round };
      }

      await work.write('intent', renderIntentSlot(task.id, { round: state.round, source: 'ideation', body: output.message.trim() }));
      ctx.task = await ctx.tasks.appendLog(task.id, note === '' ? `ideation: intent round ${state.round}` : `ideation: intent round ${state.round} — ${note}`);
      const artifact: IdeationArtifact = { round: state.round, questions: state.exchanges.length, costUsd };
      await ctx.run.write('ideation', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `ideation` cloning from the project's GitHub repository. */
export const ideationStep: Step = createIdeationStep();
