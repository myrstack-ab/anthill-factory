import { z } from 'zod';
import { createGitReadTool } from '../agents/git-tool.js';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { productDebugModel } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { isFactoryProject } from '../factory-project.js';
import { removeWorktree, repoPath } from '../git/workspace.js';
import { metricsSummary } from '../metrics.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { debugMessage } from './factory-debug.js';
import { cloneAtBase } from './judge.js';
import type { ThreadArtifact } from './read-thread.js';
import { triggerMessage } from './mention.js';

export const productDebugSchema = z.object({
  /** What went wrong and why. */
  diagnosis: z.string(),
  /** Facts with their source: `path:line`, commit, thread message. */
  evidence: z.array(z.string()),
  /** Suggestions for a person; may be empty. */
  nextSteps: z.array(z.string()),
});
export type ProductDebugOutput = z.infer<typeof productDebugSchema>;

/** The `product-debug` artifact. */
export interface ProductDebugArtifact {
  diagnosis: string;
  evidence: string[];
  nextSteps: string[];
  model: string;
  costUsd: number;
}

export interface ProductDebugOptions {
  remote?: string;
}

export const PRODUCT_DEBUG_NOT_IN_PROJECT = 'request type product-debug does not exist in this project';

/** The prompt section with the project's debugging instructions; empty when the project has none. */
export function debugContextSection(project: ProjectConfig): string {
  const context = project.debug?.context?.trim() ?? '';
  return context === '' ? '' : `## Project debugging instructions\n${context}\n\n`;
}

/**
 * The `product-debug` thread step: a read-only debugger agent, in a detached worktree of the project
 * at base, gets the mentioning message and the thread as its instructions and its diagnosis is
 * posted in the thread. Exists only in projects other than the factory's own (the counterpart of
 * `factory-debug`); it files no task.
 */
export function createProductDebugStep(options: ProductDebugOptions = {}): Step {
  return {
    name: 'product-debug',
    async run(ctx: RunContext): Promise<StepResult> {
      if (isFactoryProject(ctx.project)) return { kind: 'abort', reason: PRODUCT_DEBUG_NOT_IN_PROJECT };

      const messages = (await ctx.run.has('thread')) ? (await ctx.run.read<ThreadArtifact>('thread')).messages : [];
      const mention = triggerMessage(messages, ctx.mentionTs);
      if (mention === undefined) return { kind: 'abort', reason: 'the thread has no message to debug' };

      const model = productDebugModel(ctx.factory, ctx.project);
      const clone = await cloneAtBase(ctx, options.remote);
      let called: Awaited<ReturnType<typeof callAgent<ProductDebugOutput>>>;
      try {
        called = await callAgent(ctx, {
          step: 'product-debug',
          access: 'read',
          model,
          cwd: clone,
          tools: [createGitReadTool(clone)],
          readers: { model },
          schema: productDebugSchema,
          vars: {
            ...projectVars(ctx.project),
            request: dataBlock('request', mention.text),
            thread: dataBlock('thread', JSON.stringify(messages, null, 2)),
            context: debugContextSection(ctx.project),
          },
        });
      } finally {
        await removeWorktree(repoPath(ctx.factory.home, ctx.project.name), clone);
      }
      if (!called.ok) return called.result;
      const output = called.output;
      if (output.diagnosis.trim() === '') return { kind: 'abort', reason: 'product-debug returned no diagnosis' };

      const artifact: ProductDebugArtifact = {
        diagnosis: output.diagnosis.trim(),
        evidence: output.evidence,
        nextSteps: output.nextSteps,
        model,
        costUsd: called.costUsd,
      };
      await ctx.run.write('product-debug', artifact);
      await ctx.channel.post(ctx.thread, debugMessage(output) + metricsSummary(ctx.metrics));
      return { kind: 'continue' };
    },
  };
}
