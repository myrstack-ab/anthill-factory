import type { Channel, ThreadRef } from '../channel/channel.js';
import type { ProjectConfig } from '../config.js';
import type { SubmitOutcome, TaskJob } from '../dispatch/dispatcher.js';
import type { GithubIssue } from '../git/issues.js';
import { SUBMITTED_LABEL } from '../git/issues.js';
import { postFiledPrompt } from '../pipeline/filed-prompt.js';
import { startTask } from '../pipeline/thread.js';
import { taskSource } from '../steps/file.js';
import type { TaskStore } from '../tasks/store.js';
import type { Timers } from '../watch/supervisor.js';

export interface IssueClient {
  list(repo: string, label: string): Promise<GithubIssue[]>;
  get(repo: string, number: number): Promise<GithubIssue>;
  ensureLabel(repo: string): Promise<void>;
  addLabel(repo: string, number: number, label: string): Promise<void>;
  comment(repo: string, number: number, body: string): Promise<void>;
}

export interface IssueImporterDeps {
  project: ProjectConfig;
  channel: Channel;
  tasks: TaskStore;
  /** The Slack channel of the project: each imported issue gets a thread there. */
  slackChannel: string;
  issues: IssueClient;
  dispatch: (job: TaskJob) => SubmitOutcome;
  dispatchState?: () => { ongoing: number; concurrency: number; pending: number };
  log: (text: string) => void;
}

export interface PollResult {
  imported: string[];
  skipped: number;
  errors: string[];
}

export type ImportOneResult =
  | { kind: 'imported'; taskId: string; outcome: SubmitOutcome; errors: string[] }
  | { kind: 'existing'; taskId: string }
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; error: string };

export interface IssueImporter {
  poll(): Promise<PollResult>;
  /** Imports one issue by number, without checking the auto-import label (FAC-11). */
  importOne(number: number): Promise<ImportOneResult>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The comment the factory leaves on an imported issue. Pure. */
export function issueComment(taskId: string, outcome: SubmitOutcome, thread?: string): string {
  const where = thread === undefined ? "the factory's Slack thread" : `the factory's Slack thread (${thread})`;
  const next =
    outcome === 'queued' || outcome === 'resumed'
      ? `It was dispatched automatically. The factory's judge decides whether it runs through to a pull request or waits for manual review or approval; both happen in ${where}.`
      : `It is waiting and needs someone to start it from ${where}: the factory could not start it on its own yet.`;
  return [
    `This issue was imported into the factory as task ${taskId}.`,
    '',
    next,
    '',
    'The factory backlog is now the canonical record of this task: later edits, comments or label changes on this issue will not be honored.',
  ].join('\n');
}

export function createIssueImporter(deps: IssueImporterDeps): IssueImporter {
  const { project, tasks, channel, issues, log } = deps;
  let labelReady = false;

  async function note(taskId: string, text: string): Promise<void> {
    log(text);
    await tasks.appendLog(taskId, text).catch(() => undefined);
  }

  // One chain for both entry points: a poll and an import on request never file the same issue twice.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  async function knownRefs(): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    for (const task of await tasks.list()) if (task.issue !== undefined) known.set(task.issue, task.id);
    return known;
  }

  /** The per-issue steps shared by the poll and the import on request. */
  async function importIssue(issue: GithubIssue, known: Map<string, string>): Promise<ImportOneResult> {
    const ref = `${project.repo}#${issue.number}`;
    const existing = known.get(ref);
    if (existing !== undefined) return { kind: 'existing', taskId: existing };
    if (issue.labels.includes(SUBMITTED_LABEL)) return { kind: 'skipped', reason: `it already carries the ${SUBMITTED_LABEL} label` };
    let thread: ThreadRef;
    try {
      if (channel.open === undefined) throw new Error('the channel cannot open a thread');
      thread = await channel.open(
        deps.slackChannel,
        `*GitHub issue ${ref}: ${issue.title}* ${issue.url}\nThe factory took this issue; updates and go/no-go requests follow in this thread.`,
      );
    } catch (err) {
      log(`open thread for ${ref}: ${errorText(err)}`);
      return { kind: 'failed', error: `open thread for ${ref}: ${errorText(err)}` };
    }
    const errors: string[] = [];
    let taskId: string;
    try {
      const task = await tasks.create({
        title: issue.title,
        type: issue.labels.some((l) => l.toLowerCase() === 'bug') ? 'bug' : 'feature',
        project: project.name,
        source: taskSource(thread, thread.threadTs),
        issue: ref,
        description: `${issue.body.trim()}\n\nImported from ${issue.url}`.trim(),
      });
      taskId = task.id;
      known.set(ref, taskId);
      await tasks.appendLog(taskId, `filed from GitHub issue ${ref}`);
      await postFiledPrompt(channel, thread, task).catch((err: unknown) => errors.push(`post: ${errorText(err)}`));
    } catch (err) {
      log(`file ${ref}: ${errorText(err)}`);
      return { kind: 'failed', error: `file ${ref}: ${errorText(err)}` };
    }

    const started = await startTask({ dispatch: deps.dispatch, dispatchState: deps.dispatchState, tasks, channel }, { taskId, thread });
    const outcome = started.outcome;
    errors.push(...started.errors);

    // Best effort: the task exists whatever happens to the issue.
    if (!labelReady) {
      try {
        await issues.ensureLabel(project.repo);
        labelReady = true;
      } catch (err) {
        await note(taskId, `issue label failed: ${errorText(err)}`);
      }
    }
    try {
      await issues.addLabel(project.repo, issue.number, SUBMITTED_LABEL);
    } catch (err) {
      await note(taskId, `issue label failed: ${errorText(err)}`);
    }
    try {
      await issues.comment(
        project.repo,
        issue.number,
        issueComment(taskId, outcome, `https://slack.com/archives/${thread.channel}/p${thread.threadTs.replace('.', '')}`),
      );
    } catch (err) {
      await note(taskId, `issue comment failed: ${errorText(err)}`);
    }
    return { kind: 'imported', taskId, outcome, errors };
  }

  async function pollNow(): Promise<PollResult> {
    const result: PollResult = { imported: [], skipped: 0, errors: [] };
    const settings = project.githubIssues;
    if (settings === undefined || !settings.enabled) return result;
    let listed: GithubIssue[];
    try {
      listed = await issues.list(project.repo, settings.label);
    } catch (err) {
      result.errors.push(`list: ${errorText(err)}`);
      log(`GitHub issues of ${project.repo}: ${errorText(err)}`);
      return result;
    }
    const known = await knownRefs();
    for (const issue of [...listed].sort((a, b) => a.number - b.number)) {
      const r = await importIssue(issue, known);
      if (r.kind === 'imported') {
        result.imported.push(r.taskId);
        result.errors.push(...r.errors);
      } else if (r.kind === 'failed') result.errors.push(r.error);
      else result.skipped += 1;
    }
    return result;
  }

  async function importOneNow(number: number): Promise<ImportOneResult> {
    const settings = project.githubIssues;
    if (settings === undefined || !settings.enabled) {
      return { kind: 'failed', error: `GitHub issue import is not configured for ${project.name}` };
    }
    let issue: GithubIssue;
    try {
      issue = await issues.get(project.repo, number);
    } catch (err) {
      return { kind: 'failed', error: `could not fetch ${project.repo}#${number}: ${errorText(err)}` };
    }
    if (issue.state === 'closed') return { kind: 'skipped', reason: 'issue is closed' };
    try {
      return await importIssue(issue, await knownRefs());
    } catch (err) {
      return { kind: 'failed', error: errorText(err) };
    }
  }

  return {
    poll: () => serial(pollNow),
    importOne: (number) => serial(() => importOneNow(number)),
  };
}

export interface IssuePoller {
  /** Clears the timer and waits for a poll in flight. */
  stop(): Promise<void>;
}

/** Polls now and then `intervalMs` after each poll ends; polls never overlap. */
export function startIssuePolling(
  importer: { poll(): Promise<unknown> },
  intervalMs: number,
  timers: Timers,
  log: (text: string) => void,
): IssuePoller {
  let stopped = false;
  let timer: unknown;
  let inFlight: Promise<void> = Promise.resolve();
  const tick = (): void => {
    timer = undefined;
    if (stopped) return;
    inFlight = importer
      .poll()
      .then(
        () => undefined,
        (err: unknown) => log(`GitHub issues poll failed — ${errorText(err)}`),
      )
      .finally(() => {
        if (!stopped) timer = timers.setTimeout(tick, intervalMs);
      });
  };
  tick();
  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      timer = undefined;
      await inFlight;
    },
  };
}
