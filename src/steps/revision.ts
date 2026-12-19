import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { callAgent, dataBlock, projectVars, taskBlock } from '../agents/prompt.js';
import { readerModel } from '../config.js';
import { exec } from '../exec.js';
import { createPullRequestReader, pushBranch } from '../git/github.js';
import type { PullRequestInfo, PullRequestReader } from '../git/github.js';
import {
  changedFiles,
  commitAll,
  conflictMarkers,
  createPrWorktree,
  ensureClone,
  excludePath,
  fetchBranches,
  git,
  gitRaw,
  gitSnapshot,
  isClean,
  quoteArg,
  unmergedPaths,
  worktreePath,
} from '../git/workspace.js';
import { metricsSummary } from '../metrics.js';
import type { WorkspaceArtifact } from '../runs/diagnosis.js';
import type { RunContext, Step, StepResult } from '../types.js';
import { gateFindings, matchesAny, requireTaskAndWorkspace, stepTimeoutMs, tailLines } from './gates.js';
import type { GateResult, GatesArtifact } from './gates.js';
import type { PrArtifact } from './open-pr.js';
import type { ThreadArtifact } from './read-thread.js';

/** The directory in the worktree that holds the pull request files; excluded from git. */
export const REVISION_DIR = '.factory-revision';
export const DESCRIPTION_FILE = `${REVISION_DIR}/pr-description.md`;
export const COMMENTS_FILE = `${REVISION_DIR}/pr-comments.md`;

/** The `revision` artifact of `pr-checkout`. */
export interface RevisionArtifact {
  url: string;
  number: number;
  branch: string;
  base: string;
  headSha: string;
  conflicts: string[];
  baseMerged: boolean;
}

/** The `revise` artifact. */
export interface ReviseArtifact {
  summary: string;
  attempt: number;
  findingsFrom: string | null;
  costUsd: number;
}

const reviseSchema = z.object({ summary: z.string() });

/**
 * The URL of the task's pull request: the first non-null `url` of a `pr` artifact, newest run first.
 * Undefined when no run opened one.
 */
export async function openPullRequestUrl(home: string, taskId: string): Promise<string | undefined> {
  const base = join(home, 'runs', taskId);
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return undefined;
  }
  const runs = names.filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a);
  for (const n of runs) {
    try {
      const pr = JSON.parse(await readFile(join(base, String(n), 'pr.json'), 'utf8')) as { url?: unknown };
      if (typeof pr.url === 'string' && pr.url !== '') return pr.url;
    } catch {
      continue;
    }
  }
  return undefined;
}

const IDENTITY = `-c ${quoteArg('user.name=Anthill Factory')} -c ${quoteArg('user.email=factory@localhost')}`;

/** The description file: title, URL, branches and body. */
export function descriptionText(pr: PullRequestInfo): string {
  return [
    `# ${pr.title}`,
    '',
    `- URL: ${pr.url}`,
    `- Head branch: ${pr.headRefName}`,
    `- Base branch: ${pr.baseRefName}`,
    '',
    '## Description',
    '',
    pr.body.trim() === '' ? '(empty)' : pr.body,
    '',
  ].join('\n');
}

/** The comments file: every comment, review body and inline comment, with author, date and `path:line`. */
export function commentsText(pr: PullRequestInfo): string {
  if (pr.comments.length === 0) return '# Comments\n\n(none)\n';
  const entries = pr.comments.map((c) =>
    [`## ${c.kind} by ${c.author}${c.date === '' ? '' : ` on ${c.date}`}${c.location === undefined ? '' : ` at ${c.location}`}`, '', c.body.trim() === '' ? '(empty)' : c.body, ''].join('\n'),
  );
  return ['# Comments', '', ...entries].join('\n');
}

export interface PrCheckoutOptions {
  /** Clone source used when the factory has no clone of the project yet. */
  remote?: string;
  /** Reads the pull request; default two `gh` calls. */
  pullRequests?: PullRequestReader;
}

/**
 * The `pr-checkout` step (harness only): reads the task's open pull request, checks out its head
 * branch in a worktree, merges `origin/<base>` into it (a conflict is left in place for `revise`),
 * runs the install command and writes the description and the comments into the worktree.
 */
export function createPrCheckoutStep(options: PrCheckoutOptions = {}): Step {
  return {
    name: 'pr-checkout',
    async run(ctx: RunContext): Promise<StepResult> {
      if (!ctx.task) throw new Error('pr-checkout: no task in the run context');
      const { id } = ctx.task;
      const timeoutMs = stepTimeoutMs(ctx);
      const home = ctx.factory.home;

      const url = await openPullRequestUrl(home, id);
      if (url === undefined) return { kind: 'abort', reason: 'no open pull request to revise' };

      const cloneOptions = { home, project: ctx.project.name, repo: ctx.project.repo, timeoutMs };
      const repo = await ensureClone(options.remote === undefined ? cloneOptions : { ...cloneOptions, remote: options.remote });
      const reader = options.pullRequests ?? createPullRequestReader(ctx.project.repo);
      let pr: PullRequestInfo;
      try {
        pr = await reader(url, repo, timeoutMs);
      } catch (err) {
        return { kind: 'abort', reason: 'could not read the pull request', detail: err instanceof Error ? err.message : String(err) };
      }
      if (pr.state !== 'OPEN') return { kind: 'abort', reason: `the pull request is ${pr.state.toLowerCase()}, not open`, detail: url };
      if (pr.isCrossRepository) return { kind: 'abort', reason: 'the pull request comes from another repository', detail: url };
      if (!pr.headRefName.startsWith(`factory/${id}-`)) {
        return { kind: 'abort', reason: `the pull request branch ${pr.headRefName} is not a factory/${id}- branch`, detail: url };
      }

      await fetchBranches(repo, [pr.headRefName, pr.baseRefName], timeoutMs);
      const runName = basename(ctx.run.path);
      const workspace = await createPrWorktree({
        repo,
        path: worktreePath(home, id, runName),
        branch: pr.headRefName,
        start: `origin/${pr.headRefName}`,
      });
      ctx.workspace = workspace;
      await ctx.run.write('workspace', { branch: workspace.branch, baseSha: workspace.baseSha } satisfies WorkspaceArtifact);
      ctx.task = await ctx.tasks.update(id, { status: 'in-progress' });

      // The merge of the base branch: a clean merge is committed, a conflict stays for `revise`.
      const merged = await gitRaw(workspace.path, `${IDENTITY} merge --no-edit ${quoteArg(`origin/${pr.baseRefName}`)}`, timeoutMs);
      let conflicts: string[] = [];
      if (merged.exitCode !== 0) {
        conflicts = await unmergedPaths(workspace.path);
        if (conflicts.length === 0) {
          return { kind: 'abort', reason: `merging origin/${pr.baseRefName} failed`, detail: tailLines(merged.output) };
        }
      }

      const install = ctx.project.commands.install;
      if (install !== undefined) {
        const result = await exec(install, { cwd: workspace.path, timeoutMs });
        if (result.exitCode !== 0) {
          return { kind: 'abort', reason: `install failed: ${install}`, detail: tailLines(result.output) };
        }
      }

      await excludePath(workspace.path, `/${REVISION_DIR}/`);
      await mkdir(join(workspace.path, REVISION_DIR), { recursive: true });
      await writeFile(join(workspace.path, DESCRIPTION_FILE), descriptionText(pr), 'utf8');
      await writeFile(join(workspace.path, COMMENTS_FILE), commentsText(pr), 'utf8');

      const artifact: RevisionArtifact = {
        url,
        number: pr.number,
        branch: pr.headRefName,
        base: pr.baseRefName,
        headSha: workspace.baseSha,
        conflicts,
        baseMerged: merged.exitCode === 0,
      };
      await ctx.run.write('revision', artifact);
      return { kind: 'continue' };
    },
  };
}

/** The `revise` prompt's block for the findings of a rejected attempt. */
function findingsText(ctx: RunContext): string {
  const findings = ctx.findings;
  if (findings === undefined) return 'None. This is the first attempt.';
  return `The \`${findings.from}\` step rejected the previous attempt with these findings; its edits are still in the working directory:\n\n${dataBlock('findings', findings.text)}`;
}

/**
 * The `revise` step: one Sonnet agent with a shell that may only read git edits the worktree. The
 * step is done when the workspace is clean: the harness commits the edits (which also concludes a
 * pending merge) and checks that nothing is left unmerged, uncommitted or marked as a conflict.
 * Otherwise the step rewinds to itself with what is left. A change in git state the agent made
 * aborts the run.
 */
export function createReviseStep(): Step {
  return {
    name: 'revise',
    async run(ctx: RunContext): Promise<StepResult> {
      const { task, workspace } = await requireTaskAndWorkspace(ctx, 'revise');
      const revision = await ctx.run.read<RevisionArtifact>('revision');
      const messages = (await ctx.channel.readThread(ctx.thread)).map(({ ts, user, text }) => ({ ts, user, text }));
      const thread: ThreadArtifact = { channel: ctx.thread.channel, threadTs: ctx.thread.threadTs, messages };
      const findings = ctx.findings;
      const attempt = ctx.rewinds + 1;

      const before = await gitSnapshot(workspace.path, workspace.branch);
      const called = await callAgent(ctx, {
        step: 'revise',
        access: 'write',
        gitReadOnly: true,
        cwd: workspace.path,
        readers: { model: readerModel(ctx.factory) },
        schema: reviseSchema,
        vars: {
          ...projectVars(ctx.project),
          task: taskBlock(task),
          thread: dataBlock('thread', JSON.stringify(thread.messages, null, 2)),
          pullRequest: `${revision.url} (branch ${revision.branch}, base ${revision.base}${revision.baseMerged ? ', base merged' : ', base merge conflicted'})`,
          descriptionFile: join(workspace.path, DESCRIPTION_FILE),
          commentsFile: join(workspace.path, COMMENTS_FILE),
          conflicts:
            revision.conflicts.length === 0
              ? 'None: the base branch merged cleanly.'
              : `Merging the base branch conflicted in these files; the conflict markers are in them:\n${revision.conflicts.map((p) => `- ${p}`).join('\n')}`,
          findings: findingsText(ctx),
        },
      });
      if (!called.ok) return called.result;

      const after = await gitSnapshot(workspace.path, workspace.branch);
      if (after !== before) {
        return { kind: 'abort', reason: 'the revision agent changed git state', detail: `before:\n${before}\n\nafter:\n${after}` };
      }

      const artifact: ReviseArtifact = {
        summary: called.output.summary,
        attempt,
        findingsFrom: findings?.from ?? null,
        costUsd: called.costUsd,
      };
      await ctx.run.write('revise', artifact);

      // Done when clean: no conflict marker left, then the edits are committed and nothing is dirty.
      const markers = await conflictMarkers(workspace.path, workspace.baseSha);
      if (markers.length > 0) {
        return {
          kind: 'rewind',
          to: 'revise',
          findings: `conflict markers (<<<<<<< or >>>>>>> lines) are left in:\n${markers.map((m) => `- ${m}`).join('\n')}\nResolve them and remove every marker line.`,
        };
      }
      await commitAll(workspace.path, `${task.id}: revision`);
      // A conflict resolved to the branch's own content leaves nothing to commit but the merge itself.
      if ((await gitRaw(workspace.path, 'rev-parse -q --verify MERGE_HEAD')).exitCode === 0) {
        await git(workspace.path, `${IDENTITY} commit --no-edit`);
      }
      const unmerged = await unmergedPaths(workspace.path);
      const dirty = (await git(workspace.path, 'status --porcelain')).split(/\r?\n/).filter((l) => l !== '');
      if (unmerged.length > 0 || dirty.length > 0 || !(await isClean(workspace.path))) {
        return {
          kind: 'rewind',
          to: 'revise',
          findings: `the workspace is not clean:\n${[...unmerged.map((p) => `unmerged ${p}`), ...dirty].join('\n')}`,
        };
      }
      const head = (await git(workspace.path, 'rev-parse HEAD')).trim();
      if (head === workspace.baseSha) return { kind: 'stop', reason: 'the revision changed nothing', status: 'validation' };
      return { kind: 'continue' };
    },
  };
}

/** The `revise` step. */
export const reviseStep: Step = createReviseStep();

const CHECK_COMMANDS = ['build', 'test'] as const;

/**
 * The `revision-checks` step (harness): the protected-path check on what the revision changed
 * (files the base branch changed itself are left out), then the project's build and test
 * commands. A failure sends the run back to `revise` with the output.
 */
export const revisionChecksStep: Step = {
  name: 'revision-checks',
  async run(ctx: RunContext): Promise<StepResult> {
    const { workspace } = await requireTaskAndWorkspace(ctx, 'revision-checks');
    const revision = await ctx.run.read<RevisionArtifact>('revision');
    const results: GateResult[] = [];
    const fail = async (): Promise<StepResult> => {
      await ctx.run.write('gates', results satisfies GatesArtifact);
      return { kind: 'rewind', to: 'revise', findings: gateFindings(results[results.length - 1]!) };
    };

    const files = await changedFiles(workspace.path, workspace.baseSha);
    const mergeBase = await gitRaw(workspace.path, `merge-base ${workspace.baseSha} ${quoteArg(`origin/${revision.base}`)}`);
    const baseChanged = new Set<string>();
    if (mergeBase.exitCode === 0) {
      const out = await gitRaw(workspace.path, `-c core.quotepath=false diff --name-only ${mergeBase.output.trim()} ${quoteArg(`origin/${revision.base}`)}`);
      for (const line of out.output.split(/\r?\n/)) if (line !== '') baseChanged.add(line);
    }
    const hits = files.filter((f) => !baseChanged.has(f.path) && matchesAny(ctx.project.protected, f.path)).map((f) => f.path);
    results.push({ name: 'protected', passed: hits.length === 0, detail: hits.length === 0 ? 'no protected path changed' : hits.join('\n') });
    if (hits.length > 0) return fail();

    for (const name of CHECK_COMMANDS) {
      const command = ctx.project.commands[name];
      if (command === undefined) continue;
      const result = await exec(command, { cwd: workspace.path, timeoutMs: stepTimeoutMs(ctx) });
      const tail = result.timedOut ? `${tailLines(result.output)}\n(timed out)`.trimStart() : tailLines(result.output);
      results.push({ name, passed: result.exitCode === 0, command, exitCode: result.exitCode, tail });
      if (result.exitCode !== 0) return fail();
    }
    await ctx.run.write('gates', results satisfies GatesArtifact);
    return { kind: 'continue' };
  },
};

/**
 * The `push-revision` step (harness): pushes the branch to the pull request's own branch, without
 * force, and tells the thread. A branch someone else moved makes the push fail and the run abort.
 */
export const pushRevisionStep: Step = {
  name: 'push-revision',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'push-revision');
    const revision = await ctx.run.read<RevisionArtifact>('revision');
    if (ctx.factory.dryRun) {
      const artifact: PrArtifact = { url: null, dryRun: true };
      await ctx.run.write('pr', artifact);
      await ctx.channel.post(ctx.thread, `${task.id}: dry run — nothing pushed to ${revision.url}${metricsSummary(ctx.metrics)}`);
      return { kind: 'continue' };
    }
    const push = await pushBranch(workspace.path, revision.branch, stepTimeoutMs(ctx));
    if (push.exitCode !== 0) {
      return { kind: 'abort', reason: `push failed: ${revision.branch}`, detail: tailLines(push.output) };
    }
    const artifact: PrArtifact = { url: revision.url };
    await ctx.run.write('pr', artifact);
    const note = `revision pushed — ${revision.url}`;
    ctx.task = await ctx.tasks.setEvidence(task.id, task.evidence.trim() === '' ? note : `${task.evidence.trim()}\n${note}`);
    await ctx.channel.post(ctx.thread, `${task.id}: pull request updated — ${revision.url}${metricsSummary(ctx.metrics)}`);
    return { kind: 'continue' };
  },
};
