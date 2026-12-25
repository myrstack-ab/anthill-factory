/**
 * The outcome tools of a scheduled job run (FAC-71, spec §17): `open_pr`, `file_task`, `report`.
 * Each records its call in the run state and persists it at once.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { ProjectConfig } from '../config.js';
import { openPullRequest, pushBranch } from '../git/github.js';
import { changedFiles, commitAll } from '../git/workspace.js';
import { structuralGates } from '../steps/gates.js';
import type { TaskStore } from '../tasks/store.js';
import { TASK_TYPES } from '../types.js';
import type { SdkTool } from '../types.js';
import type { JobDefinition, Outcome } from './job.js';
import { jobRunDir } from './state.js';
import type { JobRunState } from './state.js';

export const JOB_BRANCH_PREFIX = 'factory/job-';

/** A job may push only a `factory/job-…` branch that is not the base, `main` or `master`. */
export function jobBranchAllowed(branch: string, base: string): boolean {
  return branch.startsWith(JOB_BRANCH_PREFIX) && branch !== base && branch !== 'main' && branch !== 'master';
}

/** The mandatory outcomes that were not called. */
export function checkOutcomes(outcomes: JobDefinition['outcomes'], called: ReadonlySet<Outcome>): Outcome[] {
  return (Object.entries(outcomes) as [Outcome, string][]).filter(([name, level]) => level === 'mandatory' && !called.has(name)).map(([name]) => name);
}

export interface JobToolContext {
  home: string;
  project: Pick<ProjectConfig, 'name' | 'repo' | 'base' | 'limits' | 'tests' | 'protected'>;
  /** Mutated by the tools; `persist` writes it to `run.json`. */
  state: JobRunState;
  persist: () => Promise<void>;
  tasks: TaskStore;
  dryRun: boolean;
  /** Outcomes called in this run (the resume of a halted run starts from the state's own records). */
  called: Set<Outcome>;
  timeoutMs?: number;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** The tools of the outcomes the job lists. */
export function createOutcomeTools(ctx: JobToolContext, job: Pick<JobDefinition, 'name' | 'outcomes'>): SdkTool[] {
  const tools: SdkTool[] = [];
  const { state, project } = ctx;

  if (job.outcomes.open_pr !== undefined) {
    tools.push(
      tool(
        'open_pr',
        'Commits the changes you made in the worktree and opens a pull request with them (one per run; a second call adds the new changes to the same pull request). Refused when the change is empty, too large or touches a protected path.',
        { title: z.string().describe('Short pull request title.'), body: z.string().describe('The pull request description, markdown.') },
        async (args: { title: string; body: string }) => {
          const title = args.title.trim();
          if (title === '') return fail('nothing done: the title is empty');
          if (!jobBranchAllowed(state.branch, project.base)) return fail(`refused: the branch ${state.branch} is not a job branch (${JOB_BRANCH_PREFIX}…) or is a default branch`);
          try {
            await commitAll(state.worktree, title);
            const files = await changedFiles(state.worktree, state.baseSha);
            const gates = structuralGates({ files, limits: project.limits, tests: project.tests, protected: project.protected, hasTestCriterion: false });
            const last = gates[gates.length - 1]!;
            if (!last.passed) return fail(`refused: gate ${last.name} failed\n${last.detail ?? ''}`.trimEnd());
            const bodyFile = join(jobRunDir(ctx.home, state.runId), 'pr-body.md');
            await writeFile(bodyFile, `${args.body.trim()}\n\n---\nScheduled job ${state.project}/${state.job}, run ${state.runId}.\n`, 'utf8');
            const existing = state.prs[0];
            if (ctx.dryRun) {
              ctx.called.add('open_pr');
              if (existing === undefined) state.prs.push({ url: `${state.branch} (not pushed, dry run)`, number: null });
              await ctx.persist();
              return ok(`dry run: branch ${state.branch} committed, nothing pushed`);
            }
            const push = await pushBranch(state.worktree, state.branch, ctx.timeoutMs);
            if (push.exitCode !== 0) return fail(`push failed: ${push.output.trim().slice(-500)}`);
            if (existing !== undefined) {
              ctx.called.add('open_pr');
              return ok(`pushed to the pull request already opened: ${existing.url}`);
            }
            const pr = await openPullRequest({
              cwd: state.worktree,
              repo: project.repo,
              base: project.base,
              head: state.branch,
              title: `${job.name}: ${title}`,
              bodyFile,
              ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
            });
            if (pr.exitCode !== 0 || pr.url === undefined) return fail(`pull request failed: ${pr.output.trim().slice(-500)}`);
            const number = /\/pull\/(\d+)/.exec(pr.url)?.[1];
            state.prs.push({ url: pr.url, number: number === undefined ? null : Number(number) });
            ctx.called.add('open_pr');
            await ctx.persist();
            return ok(`pull request opened: ${pr.url}`);
          } catch (err) {
            return fail(`open_pr failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
      ) as unknown as SdkTool,
    );
  }

  if (job.outcomes.file_task !== undefined) {
    tools.push(
      tool(
        'file_task',
        'Files a follow-up task for this project (status new; a person starts it). Call it once per task.',
        { title: z.string(), type: z.enum(TASK_TYPES), description: z.string().describe('What is wanted, complete.') },
        async (args: { title: string; type: (typeof TASK_TYPES)[number]; description: string }) => {
          const title = args.title.trim();
          if (title === '' || args.description.trim() === '') return fail('nothing filed: the title and the description must not be empty');
          try {
            const task = await ctx.tasks.create({ title, type: args.type, project: project.name, source: `job:${state.runId}`, description: args.description.trim(), status: 'new' });
            state.tasks.push(task.id);
            ctx.called.add('file_task');
            await ctx.persist();
            return ok(`task filed: ${task.id}`);
          } catch (err) {
            return fail(`file_task failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
      ) as unknown as SdkTool,
    );
  }

  if (job.outcomes.report !== undefined) {
    tools.push(
      tool(
        'report',
        'Gives the report the factory posts to Slack after the run summary. The last call wins.',
        { text: z.string().describe('The report, Slack markdown.') },
        async (args: { text: string }) => {
          if (args.text.trim() === '') return fail('nothing recorded: the report is empty');
          state.report = args.text.trim();
          ctx.called.add('report');
          await ctx.persist();
          return ok('report recorded; it is posted when the run ends');
        },
      ) as unknown as SdkTool,
    );
  }
  return tools;
}
