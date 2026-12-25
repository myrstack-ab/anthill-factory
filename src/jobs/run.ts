/** Scheduled job runs (FAC-71, spec §17): start, resume, outcome checks and the Slack report. */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { loadPrompt, projectVars, renderTemplate } from '../agents/prompt.js';
import type { Channel, ThreadRef } from '../channel/channel.js';
import { stepModel } from '../config.js';
import type { FactoryConfig, ProjectConfig } from '../config.js';
import { ensureClone, createWorktree, fetchOrigin, removeWorktree, repoPath } from '../git/workspace.js';
import type { TaskStore } from '../tasks/store.js';
import type { AgentRunner } from '../types.js';
import type { JobDefinition, Outcome } from './job.js';
import { jobRunDir, readRunState, runIdOf, writeRunState } from './state.js';
import type { JobRunState } from './state.js';
import { checkOutcomes, createOutcomeTools } from './tools.js';

export { jobRunStateSchema, runIdOf } from './state.js';
export type { JobRunState } from './state.js';

export interface JobRunDeps {
  factory: Pick<FactoryConfig, 'home' | 'dryRun' | 'models'>;
  project: ProjectConfig;
  channel: Channel;
  /** The Slack channel of the project; each run opens a thread in it. */
  slackChannel: string;
  runner: AgentRunner;
  tasks: TaskStore;
  /** Clone source override (tests use a local origin). */
  remote?: string;
  log?: (line: string) => void;
}

const jobOutputSchema = z.object({ summary: z.string() });

/** The report of a finished run: the title line with its status, the PRs opened and the tasks filed. */
export function jobReport(state: JobRunState): string {
  const lines = [
    `*Scheduled job ${state.project}/${state.job}* (run ${state.runId}): ${state.status}`,
    `PRs opened: ${state.prs.length === 0 ? 'none' : state.prs.map((p) => p.url).join(', ')}`,
    `Tasks filed: ${state.tasks.length === 0 ? 'none' : state.tasks.join(', ')}`,
  ];
  return lines.join('\n');
}

function outcomesText(job: JobDefinition): string {
  const lines = (Object.entries(job.outcomes) as [Outcome, string][]).map(([name, level]) => `- \`${name}\` (${level})`);
  return lines.join('\n');
}

function calledOf(state: JobRunState): Set<Outcome> {
  const called = new Set<Outcome>();
  if (state.prs.length > 0) called.add('open_pr');
  if (state.tasks.length > 0) called.add('file_task');
  if (state.report !== undefined) called.add('report');
  return called;
}

async function post(deps: JobRunDeps, thread: ThreadRef, text: string): Promise<void> {
  try {
    await deps.channel.post(thread, text);
  } catch (err) {
    deps.log?.(`job run: post failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Runs (or resumes) the agent loop of a run and ends the run. */
async function executeJobRun(
  deps: JobRunDeps,
  job: JobDefinition,
  state: JobRunState,
  mode: { resume: false } | { resume: true; budget: number },
): Promise<JobRunState> {
  const home = deps.factory.home;
  const persist = (): Promise<void> => writeRunState(home, state);
  const called = calledOf(state);
  const template = await loadPrompt('job');
  if (mode.resume) state.tokenBudget = mode.budget;
  state.status = 'running';
  delete state.failure;
  await persist();

  const vars = {
    ...projectVars(deps.project),
    job: `${job.project}/${job.name}`,
    repo: deps.project.repo,
    base: deps.project.base,
    outcomes: outcomesText(job),
    instruction: job.instruction,
  };
  const prompt = mode.resume
    ? `A person granted a new token budget of ${mode.budget}; continue the job where you stopped and finish with your outcome tools.`
    : renderTemplate(template.prompt, vars);
  const tools = createOutcomeTools(
    { home, project: deps.project, state, persist, tasks: deps.tasks, dryRun: deps.factory.dryRun, called },
    job,
  );

  const result = await deps.runner.run({
    step: 'job',
    system: renderTemplate(template.system, vars),
    prompt,
    access: job.access,
    cwd: state.worktree,
    gitReadOnly: true,
    tools,
    schema: jobOutputSchema,
    model: job.model ?? stepModel(deps.factory as FactoryConfig, 'implement'),
    transcriptPath: join(jobRunDir(home, state.runId), 'transcript.jsonl'),
    session: { id: state.sessionId, resume: mode.resume },
    tokenBudget: state.tokenBudget,
    onAttempt: (usage) => {
      state.tokensUsed += usage.tokensIn + usage.tokensOut;
    },
  });

  state.endedAt = new Date().toISOString();
  if (result.kind === 'error' && result.budget !== undefined) {
    state.status = 'halted';
    state.failure = result.message;
    if (result.budget.sessionId !== undefined) state.sessionId = result.budget.sessionId;
    await persist();
    await post(
      deps,
      state.thread,
      `Run ${state.runId} halted: token budget of ${result.budget.limit} exceeded (${result.budget.used} used).\n${jobReport(state).split('\n').slice(1).join('\n')}\nAsk me in this thread to resume it with a new budget.`,
    );
    return state;
  }
  if (result.kind === 'ok') {
    const missing = checkOutcomes(job.outcomes, called);
    if (missing.length > 0) {
      state.status = 'failed';
      state.failure = `mandatory outcome(s) not done: ${missing.join(', ')}`;
    } else {
      state.status = 'done';
    }
  } else {
    state.status = 'failed';
    state.failure = result.kind === 'error' ? result.message : result.kind === 'abort' ? `the agent gave up: ${result.reason}` : 'the run ended early';
  }
  await persist();
  const parts = [jobReport(state)];
  if (state.failure !== undefined) parts.push(`Failure: ${state.failure}`);
  if (state.report !== undefined) parts.push(`---\n${state.report}`);
  await post(deps, state.thread, parts.join('\n'));
  try {
    await removeWorktree(repoPath(home, deps.project.name), state.worktree);
  } catch (err) {
    deps.log?.(`job run ${state.runId}: remove worktree: ${err instanceof Error ? err.message : String(err)}`);
  }
  return state;
}

/** Starts a run of a job: opens its Slack thread and worktree, then runs the agent. */
export async function startJobRun(deps: JobRunDeps, job: JobDefinition, now: Date = new Date()): Promise<JobRunState> {
  const home = deps.factory.home;
  const runId = runIdOf(job.project, job.name, now);
  if (deps.channel.open === undefined) throw new Error('the channel cannot open a thread');
  const thread = await deps.channel.open(deps.slackChannel, `Scheduled job ${job.project}/${job.name} started (run ${runId})`);
  const stamp = runId.slice(runId.lastIndexOf('.') + 1);
  const branch = `factory/job-${job.name}-${stamp}`;
  const base: JobRunState = {
    runId,
    project: job.project,
    job: job.name,
    status: 'failed',
    thread,
    branch,
    worktree: join(home, 'worktrees', runId),
    baseSha: '',
    sessionId: randomUUID(),
    tokenBudget: job.tokenBudget,
    tokensUsed: 0,
    prs: [],
    tasks: [],
    startedAt: now.toISOString(),
  };
  try {
    const repo = await ensureClone({ home, project: deps.project.name, repo: deps.project.repo, ...(deps.remote !== undefined ? { remote: deps.remote } : {}) });
    await fetchOrigin(repo);
    const workspace = await createWorktree({ repo, path: base.worktree, branch, base: deps.project.base });
    base.baseSha = workspace.baseSha;
  } catch (err) {
    base.failure = `cannot prepare the workspace: ${err instanceof Error ? err.message : String(err)}`;
    base.endedAt = new Date().toISOString();
    await writeRunState(home, base);
    await post(deps, thread, `${jobReport(base)}\nFailure: ${base.failure}`);
    return base;
  }
  base.status = 'running';
  await writeRunState(home, base);
  return executeJobRun(deps, job, base, { resume: false });
}

/** Resumes a halted run with a new token budget. */
export async function resumeJobRun(deps: JobRunDeps, job: JobDefinition, state: JobRunState, budget: number): Promise<JobRunState> {
  const fresh = (await readRunState(deps.factory.home, state.runId)) ?? state;
  return executeJobRun(deps, job, fresh, { resume: true, budget });
}
