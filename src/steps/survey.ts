import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel } from '../config.js';
import { revParse } from '../git/workspace.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { readSession } from '../work/sessions.js';
import { checkBrief, MAX_BRIEF_CHARS, renderBrief } from './brief.js';
import { cloneAtBase } from './judge.js';
import { specAttached } from './plan.js';
import { notesText } from './session.js';

/** What the `survey` agent returns (SURVEY_SPEC.md §3.2). */
/** The most lines the survey agent may `Read` itself per call; bulk reading goes to the readers (SURVEY_SPEC.md §3.2). */
export const SURVEY_LEAD_READ_LINES = 80;

export const surveySchema = z.object({
  /** The brief from its `## Overview` heading on. */
  brief: z.string(),
  /** One sentence for the task log. */
  note: z.string(),
});
export type SurveyOutput = z.infer<typeof surveySchema>;

/** The `survey` artifact. */
export interface SurveyArtifact {
  /** The commit of `origin/<base>` the survey read: the brief's `Base:`. */
  baseSha: string;
  /** Characters of the `brief` slot written. */
  chars: number;
  costUsd: number;
  /** Reader agents the survey started, over its calls. */
  readerCalls: number;
}

export interface SurveyOptions {
  /** Clone source used when the factory has no clone of the project yet. Default `git@github.com:<repo>.git`. */
  remote?: string;
  /** The clock of the brief's `Made:` line. Default the real one. */
  now?: () => Date;
}

/** The retry text after a brief failed `checkBrief`: the problems and the rejected brief. */
export function briefRetryText(problems: readonly string[], brief: string): string {
  return [
    'The harness rejected your brief:',
    ...problems.map((problem) => `- ${problem}`),
    '',
    'The rejected brief:',
    dataBlock('rejected-brief', brief.trim() === '' ? '(empty)' : brief.trim()),
    '',
    'Fix these problems, keep what is right, and return the whole brief again.',
  ].join('\n');
}

/**
 * The `survey` step (SURVEY_SPEC.md §3). Continues at once when the `brief` slot is filled (a
 * revision round, a rewind and a later run reuse it) or the `spec` slot holds an attached document
 * (`plan` does not run then).
 *
 * Otherwise an agent with `read` access — cwd the project clone at `origin/<base>`, the work
 * directory readable, reader agents on `models.reader` — maps the code the task touches, starting
 * from the files the `judge` call examined (its session record), and returns `{ brief, note }`. A
 * brief failing `checkBrief` is retried once with the problems and the rejected brief; a second
 * failure aborts with reason `survey wrote an invalid brief: <problems>`. On success the harness
 * writes the `brief` slot (`renderBrief`: the title, the base sha and the time, then the agent's
 * text), logs `survey: <note>` (`survey` for a blank note) and writes the artifact `survey`.
 */
export function createSurveyStep(options: SurveyOptions = {}): Step {
  const now = options.now ?? ((): Date => new Date());
  return {
    name: 'survey',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('survey: no task in the run context');
      const task = await ctx.tasks.read(ctx.task.id);
      ctx.task = task;
      if (!ctx.work) throw new Error('survey: no work directory in the run context');
      const work = ctx.work;
      if (await work.filled('brief')) return { kind: 'continue' };
      if (await specAttached(work)) return { kind: 'continue' };

      const clone = await cloneAtBase(ctx, options.remote);
      const baseSha = await revParse(clone, 'HEAD');
      const context = await work.read('context');
      const judge = await readSession(work, 'judge');

      const base = {
        step: 'survey' as const,
        access: 'read' as const,
        cwd: clone,
        readRoots: [work.path],
        readers: { model: readerModel(ctx.factory), leadReadLines: SURVEY_LEAD_READ_LINES },
        schema: surveySchema,
        vars: {
          ...projectVars(ctx.project),
          clone,
          workDir: work.path,
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          context: context === undefined ? 'None.' : dataBlock('context', context.trim()),
          judgeNotes: judge === undefined ? 'None.' : notesText('judge', judge),
          maxChars: MAX_BRIEF_CHARS.toLocaleString('en-US'),
          leadReadLines: String(SURVEY_LEAD_READ_LINES),
        },
      };
      const first = await callAgent(ctx, base);
      if (!first.ok) return first.result;
      let output = first.output;
      let costUsd = first.costUsd;
      let readerCalls = first.activity.tools.Agent ?? 0;
      let problems = checkBrief(output.brief);
      if (problems.length > 0) {
        const again = await callAgent(ctx, { ...base, retry: briefRetryText(problems, output.brief) });
        if (!again.ok) return again.result;
        output = again.output;
        costUsd += again.costUsd;
        readerCalls += again.activity.tools.Agent ?? 0;
        problems = checkBrief(output.brief);
        if (problems.length > 0) return { kind: 'abort', reason: `survey wrote an invalid brief: ${problems.join('; ')}` };
      }

      const text = renderBrief(task.id, baseSha, now(), output.brief);
      await work.write('brief', text);
      const note = oneLine(output.note);
      ctx.task = await ctx.tasks.appendLog(task.id, note === '' ? 'survey' : `survey: ${note}`);
      const artifact: SurveyArtifact = { baseSha, chars: text.length, costUsd, readerCalls };
      await ctx.run.write('survey', artifact);
      return { kind: 'continue' };
    },
  };
}

/** `survey` cloning from the project's GitHub repository. */
export const surveyStep: Step = createSurveyStep();
