import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { createGitReadTool } from '../agents/git-tool.js';
import { callAgent, dataBlock, projectVars } from '../agents/prompt.js';
import { stepModel } from '../config.js';
import { buildDebugPackage, threadFromLink } from '../debug/package.js';
import type { DebugPackage } from '../debug/package.js';
import { isFactoryProject } from '../factory-project.js';
import { removeWorktree, repoPath } from '../git/workspace.js';
import { metricsSummary } from '../metrics.js';
import type { FactoryArtifact } from '../runs/factory-commit.js';
import { fromPeople } from '../channel/channel.js';
import type { ThreadMessage, ThreadRef } from '../channel/channel.js';
import { TASK_TYPES } from '../types.js';
import type { RunContext, Step, StepResult, TaskStatus } from '../types.js';
import { taskSource } from './file.js';
import { cloneAtBase } from './judge.js';
import type { ThreadArtifact } from './read-thread.js';
import { triggerMessage } from './mention.js';

export const factoryDebugSchema = z.object({
  /** What went wrong and why. */
  diagnosis: z.string(),
  /** Facts with their source: package file, `path:line`, commit. */
  evidence: z.array(z.string()),
  /** Suggestions for a person; may be empty. */
  nextSteps: z.array(z.string()),
  /** Present only when a change to the factory is warranted. */
  fix: z
    .object({
      title: z.string().min(1),
      type: z.enum(TASK_TYPES),
      /** The change request: what to change, where, which test shows it. */
      description: z.string().min(1),
    })
    .optional(),
});
export type FactoryDebugOutput = z.infer<typeof factoryDebugSchema>;

/** The `factory-debug` artifact (docs/specs/factory-debug.md §4.8). */
export interface FactoryDebugArtifact {
  diagnosis: string;
  evidence: string[];
  nextSteps: string[];
  fix?: FactoryDebugOutput['fix'];
  /** The thread that was debugged. */
  target: ThreadRef;
  commits: DebugPackage['commits'];
  /** The change task filed from `fix`. */
  taskId?: string;
  /** The task that already had this source, when `fix` filed nothing. */
  existing?: string;
  costUsd: number;
}

export interface FactoryDebugOptions {
  remote?: string;
}

export const NOT_IN_PROJECT = 'request type debug does not exist in this project';

/**
 * The thread to debug: the first Slack thread link in the mentioning message, else the first link in
 * a person's message of the current thread, else in a factory post, else the current thread itself.
 */
export function targetThread(messages: readonly ThreadMessage[], mention: ThreadMessage | undefined, current: ThreadRef): ThreadRef {
  const fromMention = mention === undefined ? undefined : threadFromLink(mention.text);
  if (fromMention !== undefined) return fromMention;
  // A person's link wins over a link in a factory post.
  const fromThread = [...fromPeople(messages), ...messages.filter((m) => m.factory === true)].map((m) => threadFromLink(m.text)).find((t) => t !== undefined);
  return fromThread ?? { channel: current.channel, threadTs: current.threadTs };
}

/** The findings appended to a filed task's description. */
export function findingsText(output: FactoryDebugOutput, target: ThreadRef): string {
  const lines = [`Diagnosis: ${output.diagnosis.trim()}`];
  if (output.evidence.length > 0) lines.push('', 'Evidence:', ...output.evidence.map((e) => `- ${e.trim()}`));
  lines.push('', `Debugged thread: ${target.channel}/${target.threadTs}`);
  return lines.join('\n');
}

/** The fix task the message reports: filed by this run, or found by source. */
export interface DebugTaskState {
  id: string;
  filed: boolean;
  status: TaskStatus;
  auto?: boolean;
}

/** The one-line `Status:` header of the thread message (docs/specs/factory-debug.md §4.9), derived from the fix task's state. */
export function debugStatus(state?: DebugTaskState): string {
  if (state === undefined) return 'Status: diagnosis found; no fix proposed; no work underway.';
  const head = `Status: diagnosis found; fix proposed as ${state.id}`;
  if (state.filed) return `${head}, just filed — queued to run now; the judge decides whether it needs a person\'s approval (I\'ll say so in this thread if it does), unless a later message in this thread says otherwise.`;
  const earlier = `${head} (filed earlier) —`;
  switch (state.status) {
    case 'new':
      return `${earlier} not yet triaged or approved, no work underway.`;
    case 'triaged':
      return state.auto === true
        ? `${earlier} approved and queued for execution, work not started.`
        : `${earlier} triaged, waiting for a person to approve the run, no work underway.`;
    case 'in-progress':
      return `${earlier} approved and being worked on.`;
    case 'waiting':
      return `${earlier} paused, waiting for a person in its thread.`;
    case 'validation':
      return `${earlier} pull request open, awaiting review.`;
    case 'done':
      return `${earlier} done, no work underway.`;
    case 'blocked':
      return `${earlier} blocked after a failed run, no work underway.`;
    case 'discarded':
      return `${earlier} discarded, no work underway.`;
    default: {
      const unreachable: never = state.status;
      return unreachable;
    }
  }
}

/** The thread message: the status header, then the diagnosis, evidence and next steps (empty sections left out). */
export function debugMessage(output: Pick<FactoryDebugOutput, 'diagnosis' | 'evidence' | 'nextSteps'>, state?: DebugTaskState): string {
  const parts = [debugStatus(state), `Diagnosis: ${output.diagnosis.trim()}`];
  if (output.evidence.length > 0) parts.push(['Evidence:', ...output.evidence.map((e) => `- ${e.trim()}`)].join('\n'));
  if (output.nextSteps.length > 0) parts.push(['Next steps:', ...output.nextSteps.map((n) => `- ${n.trim()}`)].join('\n'));
  return parts.join('\n\n');
}

/**
 * The `factory-debug` thread step (docs/specs/factory-debug.md §4): packages the data of the target Slack
 * thread, runs a read-only diagnosis agent in a detached worktree of the factory at `origin/<base>`,
 * posts the diagnosis and, when the agent proposes a fix, files it as an ordinary change task.
 * Exists only in the factory's own project.
 */
export function createFactoryDebugStep(options: FactoryDebugOptions = {}): Step {
  return {
    name: 'factory-debug',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!isFactoryProject(ctx.project)) return { kind: 'abort', reason: NOT_IN_PROJECT };

      const messages = (await ctx.run.has('thread')) ? (await ctx.run.read<ThreadArtifact>('thread')).messages : [];
      const mention = triggerMessage(messages, ctx.mentionTs);
      if (mention === undefined) return { kind: 'abort', reason: 'the thread has no message to debug' };
      const target = targetThread(messages, mention, ctx.thread);

      const current = (await ctx.run.has('factory')) ? ((await ctx.run.read<FactoryArtifact>('factory')).commit ?? null) : null;
      const pkg = await buildDebugPackage({
        home: ctx.factory.home,
        tasks: ctx.tasks,
        channel: ctx.channel,
        target,
        request: { text: mention.text },
        skipRun: relative(ctx.factory.home, ctx.run.path),
        out: join(ctx.run.path, 'debug-package'),
        current,
      });
      const index = await readFile(join(pkg.dir, 'README.md'), 'utf8');

      const clone = await cloneAtBase(ctx, options.remote);
      let called: Awaited<ReturnType<typeof callAgent<FactoryDebugOutput>>>;
      try {
        called = await callAgent(ctx, {
          step: 'factory-debug',
          access: 'read',
          cwd: clone,
          readRoots: [pkg.dir],
          tools: [createGitReadTool(clone)],
          readers: { model: stepModel(ctx.factory, 'factory-debug') },
          schema: factoryDebugSchema,
          vars: {
            ...projectVars(ctx.project),
            request: dataBlock('request', mention.text),
            package: dataBlock('package', index),
            packageDir: pkg.dir,
          },
        });
      } finally {
        await removeWorktree(repoPath(ctx.factory.home, ctx.project.name), clone);
      }
      if (!called.ok) return called.result;
      const output = called.output;
      if (output.diagnosis.trim() === '') return { kind: 'abort', reason: 'factory-debug returned no diagnosis' };

      const artifact: FactoryDebugArtifact = {
        diagnosis: output.diagnosis.trim(),
        evidence: output.evidence,
        nextSteps: output.nextSteps,
        ...(output.fix !== undefined ? { fix: output.fix } : {}),
        target,
        commits: pkg.commits,
        costUsd: called.costUsd,
      };
      let state: DebugTaskState | undefined;
      if (output.fix !== undefined) {
        const source = taskSource(ctx.thread, ctx.mentionTs ?? ctx.thread.threadTs);
        const found = (await ctx.tasks.list()).find((t) => t.source === source);
        if (found !== undefined) {
          artifact.existing = found.id;
          state = { id: found.id, filed: false, status: found.status, auto: found.auto };
        } else {
          const task = await ctx.tasks.create({
            title: output.fix.title,
            type: output.fix.type,
            project: ctx.project.name,
            source,
            description: `${output.fix.description.trim()}\n\n${findingsText(output, target)}`,
          });
          await ctx.tasks.appendLog(task.id, 'filed by factory-debug');
          artifact.taskId = task.id;
          state = { id: task.id, filed: true, status: task.status, auto: task.auto };
        }
      }
      await ctx.run.write('factory-debug', artifact);
      await ctx.channel.post(ctx.thread, debugMessage(output, state) + metricsSummary(ctx.metrics));
      return { kind: 'continue' };
    },
  };
}
