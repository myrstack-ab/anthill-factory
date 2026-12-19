import { z } from 'zod';
import { callAgent, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel } from '../config.js';
import { metricsSummary } from '../metrics.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { removeWorktree, repoPath } from '../git/workspace.js';
import { cloneAtBase } from './judge.js';
import type { ThreadArtifact } from './read-thread.js';

export const investigateSchema = z.object({ answer: z.string(), sources: z.array(z.string()) });
export type InvestigateOutput = z.infer<typeof investigateSchema>;

/** The `investigate` artifact: the answer, the sources the agent cited and the cost. */
export interface InvestigateArtifact {
  answer: string;
  sources: string[];
  costUsd: number;
}

/**
 * The question of a request with no task: the mentioning message verbatim, then the thread's messages.
 * The mentioned message is left out when it is not in the thread.
 */
export function questionBlock(thread: ThreadArtifact, mentionTs: string | undefined): string {
  const mention = mentionTs === undefined ? undefined : thread.messages.find((m) => m.ts === mentionTs);
  const parts: string[] = [];
  if (mention !== undefined) parts.push(`The message that asked (answer this one):\n${mention.text}`);
  parts.push(
    'The first message of the thread normally states the request. Answer only the question that was mentioned.',
    `The thread's messages, as JSON:\n${JSON.stringify(thread.messages, null, 2)}`,
  );
  return dataBlock('task', parts.join('\n\n'));
}

/** The thread message: `<ID>: <answer>` (no prefix without a task id), then `Sources: <path:line>, …` when there are any. */
export function investigateMessage(taskId: string | undefined, answer: string, sources: readonly string[]): string {
  const text = taskId === undefined ? answer.trim() : `${taskId}: ${answer.trim()}`;
  return sources.length > 0 ? `${text}\n\nSources: ${sources.join(', ')}` : text;
}

/**
 * The `investigate` step (FACTORY_SPEC §4.2): an agent with read-only tools answers a question about
 * the project from the files of the clone at `origin/<base>`, and the answer is posted to the thread.
 * No branch, commit or pull request is made. The agent has reader agents on `models.reader` for broad
 * searching and reading (SURVEY_SPEC.md §5).
 */
export function createInvestigateStep(options: { remote?: string } = {}): Step {
  return {
    name: 'investigate',
    async run(ctx: RunContext): Promise<StepResult> {
      let question: string;
      let taskId: string | undefined;
      if (ctx.task) {
        const task = await ctx.tasks.read(ctx.task.id);
        ctx.task = task;
        taskId = task.id;
        question = taskBlock(task);
      } else {
        if (!(await ctx.run.has('thread'))) throw new Error('investigate: no task and no thread in the run context');
        question = questionBlock(await ctx.run.read<ThreadArtifact>('thread'), ctx.mentionTs);
      }

      const clone = await cloneAtBase(ctx, options.remote);
      let called: Awaited<ReturnType<typeof callAgent<z.infer<typeof investigateSchema>>>>;
      try {
        called = await callAgent(ctx, {
          step: 'investigate',
          access: 'read',
          cwd: clone,
          readers: { model: readerModel(ctx.factory) },
          schema: investigateSchema,
          vars: { ...projectVars(ctx.project), task: question },
        });
      } finally {
        if (!ctx.task) await removeWorktree(repoPath(ctx.factory.home, ctx.project.name), clone);
      }
      if (!called.ok) return called.result;

      const answer = called.output.answer.trim();
      if (answer === '') return { kind: 'abort', reason: 'investigate returned no answer' };
      const sources = called.output.sources.map((s) => s.trim()).filter((s) => s !== '');

      const artifact: InvestigateArtifact = { answer, sources, costUsd: called.costUsd };
      await ctx.run.write('investigate', artifact);
      await ctx.channel.post(ctx.thread, investigateMessage(taskId, answer, sources) + metricsSummary(ctx.metrics));
      return { kind: 'continue' };
    },
  };
}
