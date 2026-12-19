import { join } from 'node:path';
import { z } from 'zod';
import { createGitReadTool } from '../agents/git-tool.js';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { readFile } from 'node:fs/promises';
import { stepModel } from '../config.js';
import { buildDebugPackage, threadFromLink } from '../debug/package.js';
import type { DebugPackage } from '../debug/package.js';
import { flowRefusal, isFactoryProject } from '../factory-project.js';
import { git } from '../git/workspace.js';
import type { FactoryArtifact } from '../runs/factory-commit.js';
import type { ThreadRef } from '../channel/channel.js';
import type { AgentAccess, RunContext, Step, StepResult } from '../types.js';
import { parseTaskSource } from './file.js';
import { requireTaskAndWorkspace } from './gates.js';
import type { ThreadArtifact } from './read-thread.js';

export const factoryDebugSchema = z.object({
  outcome: z.enum(['fix', 'file']),
  diagnosis: z.string().min(1),
  evidence: z.array(z.string()),
  /** A summary of the fix, or the reason it was not fixed. */
  change: z.string(),
  nextSteps: z.array(z.string()),
});
export type FactoryDebugOutput = z.infer<typeof factoryDebugSchema>;

/** The tool configuration of the session, as data: file tools, the read-only `git` tool, reader subagents; no shell, no Slack. */
export const FACTORY_DEBUG_TOOLS = {
  access: 'files' as AgentAccess,
  extraTools: ['git'] as readonly string[],
  readers: true,
  /** Built-in tools the session gets (`toolsFor('files')` plus `Agent`). */
  builtIn: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Agent'] as readonly string[],
  /** What the session never gets. */
  denied: ['Bash', 'slack'] as readonly string[],
};

/** The `factory-debug` artifact. */
export interface FactoryDebugArtifact {
  outcome: 'fix' | 'file';
  diagnosis: string;
  evidence: string[];
  change: string;
  nextSteps: string[];
  target: ThreadRef;
  commits: DebugPackage['commits'];
  costUsd: number;
}

export interface FactoryDebugOptions {
  remote?: string;
  now?: () => Date;
}

const NO_FINDINGS = 'None. This is the first attempt.';

async function targetThread(ctx: RunContext, description: string, source: string): Promise<ThreadRef> {
  const fromDescription = threadFromLink(description);
  if (fromDescription !== undefined) return fromDescription;
  if (await ctx.run.has('thread')) {
    const thread = await ctx.run.read<ThreadArtifact>('thread');
    const link = thread.messages.map((m) => threadFromLink(m.text)).find((t) => t !== undefined);
    if (link !== undefined) return link;
  }
  return parseTaskSource(source)?.thread ?? { channel: ctx.thread.channel, threadTs: ctx.thread.threadTs };
}

function findingsText(output: FactoryDebugOutput): string {
  const lines = [`Diagnosis (factory-debug): ${output.diagnosis.trim()}`];
  if (output.evidence.length > 0) lines.push(`Evidence: ${output.evidence.map((e) => oneLine(e)).join('; ')}`);
  if (output.change.trim() !== '') lines.push(`${output.outcome === 'fix' ? 'Fix' : 'Not fixed'}: ${output.change.trim()}`);
  if (output.nextSteps.length > 0) lines.push('Suggested next steps:', ...output.nextSteps.map((n) => `- ${n.trim()}`));
  return lines.join('\n');
}

/**
 * The `factory-debug` step: packages the target Slack thread and the data files of its runs, then an
 * opus agent (with opus readers, file tools and a read-only `git` tool) diagnoses the problem. It either
 * fixes it in the worktree (`gates` commits it) or files the findings and stops the run as `triaged`.
 * Exists only in the factory's own project.
 */
export function createFactoryDebugStep(options: FactoryDebugOptions = {}): Step {
  return {
    name: 'factory-debug',
    async run(ctx: RunContext): Promise<StepResult> {
      const refusal = flowRefusal('factory-debug', isFactoryProject(ctx.project));
      if (refusal !== undefined) return { kind: 'abort', reason: refusal };
      const { task, workspace } = await requireTaskAndWorkspace(ctx, 'factory-debug');

      const target = await targetThread(ctx, task.description, task.source);
      const current = (await ctx.run.has('factory')) ? ((await ctx.run.read<FactoryArtifact>('factory')).commit ?? null) : null;
      const pkg = await buildDebugPackage({
        home: ctx.factory.home,
        tasks: ctx.tasks,
        channel: ctx.channel,
        target,
        request: { title: task.title, description: task.description },
        exclude: task.id,
        out: join(ctx.run.path, 'debug-package'),
        current,
      });
      const index = await readFile(join(pkg.dir, 'README.md'), 'utf8');
      const findings = ctx.findings ?? ctx.continued?.findings;

      const called = await callAgent(ctx, {
        step: 'factory-debug',
        access: FACTORY_DEBUG_TOOLS.access,
        cwd: workspace.path,
        readRoots: [pkg.dir],
        tools: [createGitReadTool(workspace.path)],
        readers: { model: stepModel(ctx.factory, 'factory-debug') },
        schema: factoryDebugSchema,
        vars: {
          ...projectVars(ctx.project),
          task: taskBlock(task),
          criteria: criteriaBlock(task),
          package: dataBlock('package', index),
          packageDir: pkg.dir,
          findings:
            findings === undefined
              ? NO_FINDINGS
              : `The \`${findings.from}\` step rejected the previous attempt with these findings:\n\n${dataBlock('findings', findings.text)}`,
        },
      });
      if (!called.ok) return called.result;
      const output = called.output;

      const artifact: FactoryDebugArtifact = { ...output, target, commits: pkg.commits, costUsd: called.costUsd };
      await ctx.run.write('factory-debug', artifact);

      const text = findingsText(output);
      const before = (await ctx.tasks.read(task.id)).description;
      await ctx.tasks.update(task.id, { description: `${before}\n\n${text}` });
      await ctx.tasks.appendLog(task.id, `factory-debug: ${output.outcome} — ${oneLine(output.diagnosis, 300)}`);

      if (output.outcome === 'fix') {
        const changed = (await git(workspace.path, 'status --porcelain')).trim();
        if (changed === '') return { kind: 'abort', reason: 'factory-debug: fix reported but the worktree has no change' };
        return { kind: 'continue' };
      }
      const next = output.nextSteps.length > 0 ? ` — next steps: ${output.nextSteps.map((n) => oneLine(n)).join('; ')}` : '';
      return { kind: 'stop', reason: `${oneLine(output.diagnosis)}${next}` };
    },
  };
}
