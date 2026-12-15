import { z } from 'zod';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { TASK_TYPES } from '../types.js';
import type { RunContext, Step, StepResult } from '../types.js';
import type { ThreadArtifact } from './read-thread.js';

export const extractSchema = z.object({
  requests: z.array(
    z.object({
      sourceTs: z.string(),
      title: z.string(),
      type: z.enum(TASK_TYPES),
      description: z.string(),
    }),
  ),
});
export type ExtractOutput = z.infer<typeof extractSchema>;
export type ExtractedRequest = ExtractOutput['requests'][number];

/**
 * The `requests` artifact: the change requests found in the thread, and the
 * ones dropped because their `sourceTs` is not a message of the thread or
 * their title is empty.
 */
export interface RequestsArtifact {
  requests: ExtractedRequest[];
  dropped: ExtractedRequest[];
}

export const NOTHING_TO_ACT_ON = 'nothing to act on';

/** The `extract` step: an agent without tools lists the change requests in the thread. */
export const extractStep: Step = {
  name: 'extract',
  async run(ctx: RunContext): Promise<StepResult> {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    if (thread.messages.length === 0) {
      const artifact: RequestsArtifact = { requests: [], dropped: [] };
      await ctx.run.write('requests', artifact);
      return { kind: 'stop', reason: NOTHING_TO_ACT_ON };
    }

    const called = await callAgent(ctx, {
      step: 'extract',
      access: 'none',
      schema: extractSchema,
      vars: {
        ...projectVars(ctx.project),
        thread: dataBlock('thread', JSON.stringify(thread.messages, null, 2)),
      },
    });
    if (!called.ok) return called.result;

    const known = new Set(thread.messages.map((m) => m.ts));
    const requests: ExtractedRequest[] = [];
    const dropped: ExtractedRequest[] = [];
    for (const request of called.output.requests) {
      const sourceTs = request.sourceTs.trim();
      if (known.has(sourceTs) && request.title.trim() !== '') requests.push({ ...request, sourceTs });
      else dropped.push(request);
    }

    const artifact: RequestsArtifact = { requests, dropped };
    await ctx.run.write('requests', artifact);
    if (requests.length === 0) return { kind: 'stop', reason: NOTHING_TO_ACT_ON };
    return { kind: 'continue' };
  },
};
