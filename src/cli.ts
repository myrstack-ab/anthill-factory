#!/usr/bin/env -S npx tsx
import { createDispatcher, appendDeferredTask, deferredTasksPath, takeDeferredTasks } from './dispatch/dispatcher.js';
import type { SubmitOutcome, TaskJob } from './dispatch/dispatcher.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createSdkAgentRunner } from './agents/runner.js';
import { createSessionManager } from './session/manager.js';
import type { SessionControl, SessionLauncher } from './session/manager.js';
import type { AgentRunner } from './types.js';
import { createConsoleChannel } from './channel/console.js';
import {
  SLACK_APP_TOKEN,
  SLACK_BOT_TOKEN,
  SlackConfigError,
  appendDeferredMention,
  createSlackListener,
  createSlackTokenChannel,
  deferredMentionsPath,
  isDrainMessage,
  isRestartDrain,
  readSlackTokens,
  takeDeferredMentions,
} from './channel/slack.js';
import { compileTriggers, createTokenSlackDirectory } from './channel/slack.js';
import { FACTORY_PROJECT } from './factory-project.js';
import { githubRemote, networkGit, quoteArg } from './git/workspace.js';
import { onboardBranch } from './onboard/config-pr.js';
import type { OnboardHost } from './onboard/onboard.js';
import { openSlackJournal, slackJournalPath } from './channel/slack-catchup.js';
import type { ListenerMessage, Mention } from './channel/slack.js';
import type { Channel } from './channel/channel.js';
import { cacheTtlOf, ConfigError, dispatchOf, type FactoryConfig, loadFactoryConfig, loadProjectConfig, overseerSettings, projectConfigPath, remoteMcpOf, stepModel, watchSettings } from './config.js';
import { createBus } from './bus.js';
import type { BusEvents } from './bus.js';
import { createOverseer } from './overseer/overseer.js';
import type { Overseer } from './overseer/overseer.js';
import { createNotifier } from './watch/notify.js';
import type { ProjectConfig } from './config.js';
import { projectConfigReference } from './config-reference.js';
import { checkConfigCommand, triggerProblems } from './config-check.js';
import { createThreadPipeline } from './pipeline/thread.js';
import type { ThreadPipeline, ThreadRunResult } from './pipeline/thread.js';
import { CONSOLE_CHANNEL_ID, runRetry, taskSummaryLines } from './retry.js';
import { projectForTask, routeMention } from './pipeline/mention-route.js';
import { createTaskStore } from './tasks/store.js';
import { storeFeedbackReport } from './feedback/report.js';
import { createIssueImporter, startIssuePolling } from './intake/github-issues.js';
import type { ImportOneResult, IssueImporter, IssuePoller } from './intake/github-issues.js';
import { createPrReviewGitHub, listMergedPullRequests, listOpenPullRequests } from './git/github.js';
import { reviewPullRequest } from './pr-review/gate.js';
import { createPrWatcher, startPrWatching } from './pr-watch/watcher.js';
import { addIssueLabel, commentOnIssue, ensureSubmittedLabel, getIssue, listLabelledIssues } from './git/issues.js';
import { announce, offlineAnnouncements, onlineAnnouncements, processIdentity } from './channel/presence.js';
import { stopListener } from './listener-stop.js';
import { realTimers } from './watch/supervisor.js';
import { startProjectJobs } from './jobs/listen.js';
import { logCrashes, logFilePath, openFactoryLog, setProcessLog, type Logger } from './log.js';
import { GitHubAppConfigError, registerGitHubAppFromEnv } from './git/github-app.js';
import { ATTACHABLE_SLOTS, SLOT_NAMES, createWorkDir, isSlotName } from './work/workdir.js';

const USAGE = `Usage:
  factory slack [--config <factory.yml>]
  factory run --thread <file> --project <name> [--config <factory.yml>] [--dry-run]
  factory retry <task-id> [--config <factory.yml>] [--dry-run]
  factory attach <task-id> <slot> <path> [--config <factory.yml>]
  factory check-config [--config <factory.yml>] [--project <name>]
  factory config-reference

  slack    Listen for mentions of the bot in the Slack channels of factory.yml
           and run the full process on each mentioned thread, one at a time.
           Needs SLACK_BOT_TOKEN and SLACK_APP_TOKEN (environment or ./.env).
  run      Run the full process on a JSON file of thread messages
           ([{ "ts", "user", "text" }, …]); replies are printed to stdout.
  retry    Start a new run of one task whose status is blocked, triaged or waiting
           (a waiting task resumes at the step it waits at). Replies go to the
           task's source thread: Slack (needs SLACK_BOT_TOKEN), or stdout for a
           task filed by "run".
  attach   Attach a document to a slot of a task's work directory; <path> is
           resolved against the current directory. Attachable slots: context, spec
           (an attached spec takes the place of the plan step's).

  config-reference  Print the reference of projects/<name>.yml keys, generated from the config schema.
  check-config  Check factory.yml and every projects/*.yml: shape, unknown keys, and that
           models, project files and workflows exist. Exits 2 and names the key on a problem.

Options:
  --thread <file>    the thread file
  --project <name>   the project config name (projects/<name>.yml beside factory.yml)
  --config <file>    the factory config (default ./factory.yml)
  --dry-run          write the verification report, skip the push and the pull request
`;

export { CONSOLE_CHANNEL_ID };

class UsageError extends Error {}

function summarise(result: ThreadRunResult, out: (line: string) => void): void {
  const { ending } = result;
  out(`thread: ${ending.kind}${ending.kind === 'completed' ? '' : ` at ${ending.step} — ${ending.reason}`}`);
  if (ending.detail !== undefined && ending.kind === 'aborted') out(ending.detail);
  for (const error of result.errors) out(`thread: ${error}`);
  for (const task of result.tasks) taskSummaryLines(task).forEach(out);
}

/** Loads `./.env` into the environment once, when it exists. */
let envLoaded = false;
function loadDotEnv(): void {
  if (envLoaded) return;
  envLoaded = true;
  const envFile = resolve('.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

/**
 * Takes the Slack token variables out of the environment (after loading `./.env` when it exists)
 * and returns them: commands and agents the harness starts inherit this process's environment,
 * and the tokens stay out of it.
 */
function takeSlackEnv(): Record<string, string | undefined> {
  loadDotEnv();
  const taken = {
    [SLACK_BOT_TOKEN]: process.env[SLACK_BOT_TOKEN],
    [SLACK_APP_TOKEN]: process.env[SLACK_APP_TOKEN],
  };
  delete process.env[SLACK_BOT_TOKEN];
  delete process.env[SLACK_APP_TOKEN];
  return taken;
}

/**
 * `factory retry`: a new run of the task pipeline for one task whose status is `blocked` or
 * `triaged` (spec §4.3), performed by `runRetry` with the real dependencies. Replies go to the
 * task's source thread: stdout when the source channel is the console channel, the Slack thread
 * otherwise.
 */
async function retryCommand(args: string[]): Promise<number> {
  let values: { config?: string; 'dry-run'?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { config: { type: 'string' }, 'dry-run': { type: 'boolean' } },
      allowPositionals: true,
    }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const [taskId, ...extra] = positionals;
  if (taskId === undefined) throw new UsageError('retry: <task-id> is required');
  if (extra.length > 0) throw new UsageError(`retry: unexpected argument: ${extra[0]}`);

  const configFile = resolve(values.config ?? 'factory.yml');
  const loaded = await loadFactoryConfig(configFile);
  const factory = values['dry-run'] === true ? { ...loaded, dryRun: true } : loaded;

  const result = await runRetry(taskId, {
    factory,
    project: (name) => loadProjectConfig(projectConfigPath(configFile, name), factory),
    channel(thread, project): Channel {
      // A console thread has no file to read here: `runRetry` gives `judge` an empty thread.
      if (thread.channel === CONSOLE_CHANNEL_ID) return createConsoleChannel('');
      // Slack needs the bot token only; there is no Socket Mode connection.
      const botToken = takeSlackEnv()[SLACK_BOT_TOKEN]?.trim();
      if (botToken === undefined || botToken === '') {
        throw new SlackConfigError(`${SLACK_BOT_TOKEN} is not set (environment or .env)`);
      }
      return createSlackTokenChannel(botToken, {
        linkPrefixes: [`https://github.com/${project.repo}/pull/`],
      });
    },
    agents: (project) =>
      createSdkAgentRunner({ stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000), cacheTtl: cacheTtlOf(factory), mcp: remoteMcpOf(factory), ...(project.mcp !== undefined ? { workflowMcp: project.mcp } : {}) }),
  });
  if (result.error !== undefined) throw new UsageError(result.error);
  for (const line of result.lines) console.log(line);
  return result.exitCode;
}

/**
 * `factory attach <task-id> <slot> <path>`: attaches the document at `path` (resolved against the
 * current directory, stored absolute) to an attachable slot of the task's work directory
 * (FACTORY_SPEC §6). Prints `<ID>: <slot> ← <absolute path>`.
 */
async function attachCommand(args: string[]): Promise<number> {
  let values: { config?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args, options: { config: { type: 'string' } }, allowPositionals: true }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const [taskId, slot, target, ...extra] = positionals;
  if (taskId === undefined || slot === undefined || target === undefined) {
    throw new UsageError('attach: <task-id> <slot> <path> are required');
  }
  if (extra.length > 0) throw new UsageError(`attach: unexpected argument: ${extra[0]}`);
  if (!isSlotName(slot)) throw new UsageError(`attach: unknown slot: ${slot} (slots: ${SLOT_NAMES.join(', ')})`);
  if (!ATTACHABLE_SLOTS.includes(slot)) {
    throw new UsageError(`attach: slot ${slot} is not attachable (attachable: ${ATTACHABLE_SLOTS.join(', ')})`);
  }

  const factory = await loadFactoryConfig(resolve(values.config ?? 'factory.yml'));
  const tasks = createTaskStore(factory.home, factory.taskPrefix);
  if (!existsSync(resolve(tasks.dir, `${taskId}.md`))) throw new UsageError(`attach: task not found: ${taskId}`);

  const path = resolve(target);
  if (!existsSync(path)) throw new UsageError(`attach: file not found: ${path}`);
  try {
    await createWorkDir(factory.home, taskId).attach(slot, path);
  } catch (err) {
    throw new UsageError(`attach: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.log(`${taskId}: ${slot} ← ${path}`);
  return 0;
}

/** `factory run`: the thread pipeline and the task runs over a thread file, with the console channel. */
async function runCommand(args: string[]): Promise<number> {
  let values: { thread?: string; project?: string; config?: string; 'dry-run'?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        thread: { type: 'string' },
        project: { type: 'string' },
        config: { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
      allowPositionals: false,
    }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  if (values.thread === undefined) throw new UsageError('--thread <file> is required');
  if (values.project === undefined) throw new UsageError('--project <name> is required');

  const configFile = resolve(values.config ?? 'factory.yml');
  const loaded = await loadFactoryConfig(configFile);
  const factory = values['dry-run'] === true ? { ...loaded, dryRun: true } : loaded;
  const project = await loadProjectConfig(projectConfigPath(configFile, values.project), factory);

  const channel = createConsoleChannel(resolve(values.thread));
  const messages = await channel.readThread({ channel: CONSOLE_CHANNEL_ID, threadTs: '' });
  const thread = { channel: CONSOLE_CHANNEL_ID, threadTs: messages[0]?.ts ?? '0' };

  const agents = createSdkAgentRunner({
    stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
    cacheTtl: cacheTtlOf(factory),
    mcp: remoteMcpOf(factory),
    ...(project.mcp !== undefined ? { workflowMcp: project.mcp } : {}),
  });

  const pipeline = createThreadPipeline({ factory, project, channel, agents });
  const result = await pipeline.run(thread);
  summarise(result, (line) => console.log(line));
  return result.harnessError ? 1 : 0;
}

/** One stdout line for a finished mention run: the thread ending, then each task's ending and status. */
function runLine(mention: Mention, result: ThreadRunResult): string {
  const { ending } = result;
  const parts = [`thread ${ending.kind}${ending.kind === 'completed' ? '' : ` at ${ending.step} — ${ending.reason}`}`];
  for (const d of result.dispatched) parts.push(`${d.taskId} ${d.outcome}`);
  for (const task of result.tasks) {
    const e = task.ending;
    parts.push(`${task.taskId} ${e.kind}${e.kind === 'completed' ? '' : ` at ${e.step} — ${e.reason}`} [${task.status}]`);
  }
  const errors = result.errors.length + result.tasks.reduce((n, task) => n + task.exitErrors.length, 0);
  if (result.harnessError) parts.push(`harness error${errors > 0 ? ` (${errors} recorded)` : ''}`);
  if (result.runDir !== undefined) parts.push(result.runDir);
  return `run ${mention.thread.channel}/${mention.thread.threadTs}: ${parts.join('; ')}`;
}

/**
 * `factory slack`: the Socket Mode listener. Each mention in a configured channel is acknowledged
 * on arrival, then the thread pipeline and the task runs go through the queue, one mention at a
 * time. Runs until SIGINT or SIGTERM.
 */
async function slackCommand(args: string[], githubApp: boolean): Promise<number> {
  let values: { config?: string };
  try {
    ({ values } = parseArgs({ args, options: { config: { type: 'string' } }, allowPositionals: false }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }

  const configFile = resolve(values.config ?? 'factory.yml');
  const factory = await loadFactoryConfig(configFile);
  const log = await openFactoryLog(factory.home);
  setProcessLog(log);
  const unhook = logCrashes(log);
  console.log(`factory: logging to ${logFilePath(factory.home)}`);
  if (githubApp) log.error('factory: GitHub access as the GitHub App');
  try {
    return await slackRun(configFile, factory, log);
  } catch (err) {
    log.error(errorText(err));
    throw err;
  } finally {
    unhook();
    setProcessLog(undefined);
  }
}

async function slackRun(configFile: string, factory: FactoryConfig, log: Logger): Promise<number> {
  const channelIds = Object.keys(factory.slack.channels);
  if (channelIds.length === 0) {
    throw new ConfigError(configFile, `${configFile}: slack.channels lists no channel`, 'slack.channels');
  }

  const projects = new Map<string, ProjectConfig>();
  for (const name of new Set(Object.values(factory.slack.channels))) {
    projects.set(name, await loadProjectConfig(projectConfigPath(configFile, name), factory));
  }

  const triggerProblem = triggerProblems(factory)[0];
  if (triggerProblem !== undefined) {
    throw new ConfigError(configFile, `${configFile}: ${triggerProblem.key}: ${triggerProblem.message}`, 'slack.triggers');
  }

  const tokens = readSlackTokens(takeSlackEnv());

  const out = log.info;
  const journal = await openSlackJournal(slackJournalPath(factory.home), {
    now: () => Date.now(),
    log: log.error,
  });
  const listener = createSlackListener({
    tokens,
    channels: channelIds,
    triggers: compileTriggers(factory.slack.triggers, factory.slack.channels),
    linkPrefixes: [...projects.values()].map((project) => `https://github.com/${project.repo}/pull/`),
    // Bound late: the manager needs the dispatcher, which needs the pipelines, which need this channel.
    sessions: { owns: (thread) => sessions.owns(thread), relay: (message) => sessions.relay(message), reaction: (event) => sessions.reaction(event) },
    log: log.error,
    journal,
  });

  // A confirmed shutdown (FAC-29). It only hands the request over: the drain waits for the run that calls it.
  let stopWithoutParent: () => void = () => {};
  const shutdown = async (): Promise<void> => {
    if (process.send !== undefined) await sendToParent({ type: 'shutdown' });
    else stopWithoutParent();
  };

  // Import of one GitHub issue on request (FAC-11): reads the importers the poller loop registers below.
  const issueImporters = new Map<string, IssueImporter>();
  const importIssue = async (name: string, number: number): Promise<ImportOneResult> =>
    (await issueImporters.get(name)?.importOne(number)) ?? { kind: 'failed', error: `GitHub issue import is not configured for ${name}` };

  // Interactive sessions (FACTORY_SPEC §4.7): the manager is built after the dispatcher, the pipelines launch through it.
  const sessionLauncher: SessionLauncher = { launch: (input) => sessions.launch(input) };
  const sessionControl: SessionControl = { list: () => sessions.list(), terminate: (thread, by) => sessions.terminate(thread, by) };
  const pipelines = new Map<string, ThreadPipeline>();
  const sessionContexts = new Map<string, { project: ProjectConfig; agents: AgentRunner }>();
  // The internal message bus (FAC-47): a failed task run publishes `job.failed`, the overseer listens.
  const bus = createBus<BusEvents>({ log: log.error });
  const onboard: OnboardHost = {
    home: factory.home,
    async isNameTaken(name) {
      if (projects.has(name) || existsSync(projectConfigPath(configFile, name)) || Object.values(factory.slack.channels).includes(name)) return true;
      const factoryProject = projects.get(FACTORY_PROJECT);
      if (factoryProject === undefined) return false;
      try {
        const listed = await networkGit(process.cwd(), `ls-remote ${quoteArg(githubRemote(factoryProject.repo))} ${quoteArg(`refs/heads/${onboardBranch(name)}`)}`, 60_000);
        return listed.trim() !== '';
      } catch {
        return false;
      }
    },
    channelProject: (id) => factory.slack.channels[id],
    slack: createTokenSlackDirectory(tokens.botToken),
    async activate(project, channel) {
      registerProject(project.name, project);
      factory.slack.channels[channel] = project.name;
      listener.listen(channel);
    },
    dispatch: (job) => submit(job),
  };
  function registerProject(name: string, project: ProjectConfig): void {
    projects.set(name, project);
    const agents = createSdkAgentRunner({
      stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
      cacheTtl: cacheTtlOf(factory),
      mcp: remoteMcpOf(factory),
      ...(project.mcp !== undefined ? { workflowMcp: project.mcp } : {}),
    });
    sessionContexts.set(name, { project, agents });
    pipelines.set(name, createThreadPipeline({ factory, project, channel: listener.channel, agents, shutdown, importIssue, sessions: sessionLauncher, sessionControl, bus, dispatch: (job) => submit(job), ...(name === FACTORY_PROJECT ? { onboard } : {}) }));
  }
  for (const [name, project] of [...projects]) registerProject(name, project);

  const logErr = log.error;
  const overseerConfig = overseerSettings(factory);
  let overseer: Overseer | undefined;
  if (overseerConfig.enabled) {
    overseer = createOverseer({
      factory,
      channel: listener.channel,
      cwd: process.cwd(),
      contextFor(name) {
        const context = sessionContexts.get(name);
        return context === undefined ? undefined : { project: context.project, agents: context.agents, tasks: createTaskStore(factory.home, factory.taskPrefix) };
      },
      notify: createNotifier({ channel: overseerConfig.channel ?? watchSettings(factory).notify, token: tokens.botToken, linkPrefixes: ['https://slack.com/archives/'], log: logErr }).notify,
      log: logErr,
    });
    const watching = overseer;
    bus.subscribe('job.failed', (event) => watching.handle(event));
    out(`overseer: on (model ${stepModel(factory, 'overseer')})`);
  }
  const limits = dispatchOf(factory);
  const dispatcher = createDispatcher({
    limits: { concurrency: limits.concurrencyLimit, pending: limits.pendingLimit },
    async run(job) {
      const name = await projectForTask(job, { channels: factory.slack.channels, pipelines, tasks: createTaskStore(factory.home, factory.taskPrefix) });
      const pipeline = name === undefined ? undefined : pipelines.get(name);
      if (pipeline === undefined) throw new Error(`no project for channel ${job.thread.channel}`);
      return pipeline.taskPipeline.run(job.taskId, job.thread, job.options);
    },
    onFinished(job, result) {
      const e = result.ending;
      out(`task ${job.taskId} ${e.kind}${e.kind === 'completed' ? '' : ` at ${e.step} — ${e.reason}`} [${result.status}]`);
    },
    onError: (err) => logErr(`task run failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
  });
  const submit = (job: TaskJob): SubmitOutcome => dispatcher.submit(job);
  const sessions = createSessionManager({
    factory,
    channel: listener.channel,
    contextFor(channelId) {
      const name = factory.slack.channels[channelId];
      const context = name === undefined ? undefined : sessionContexts.get(name);
      return context === undefined ? undefined : { project: context.project, agents: context.agents, tasks: createTaskStore(factory.home, factory.taskPrefix) };
    },
    timers: realTimers,
    cwd: process.cwd(),
    dispatch: submit,
    dispatchState: () => ({ ongoing: dispatcher.ongoing, concurrency: limits.concurrencyLimit, pending: limits.pendingLimit }),
    shutdown,
    importIssue,
    requestUpdate: async () => {
      if (process.send === undefined) return false;
      await sendToParent({ type: 'update' });
      return true;
    },
    log: logErr,
  });

  // Task jobs a drained predecessor deferred: submitted before new arrivals.
  const deferredTasksFile = deferredTasksPath(factory.home);
  const deferredJobs = await takeDeferredTasks(deferredTasksFile, logErr);
  for (const job of deferredJobs) submit(job);
  if (deferredJobs.length > 0) out(`resubmitted ${deferredJobs.length} deferred task(s)`);

  // Mentions a drained predecessor recorded (WATCH_SPEC.md §3): queued ahead of new arrivals.
  const deferredFile = deferredMentionsPath(factory.home);
  const replay = await takeDeferredMentions(deferredFile, log.error);
  if (replay.length > 0) out(`replaying ${replay.length} deferred mention(s)`);

  await listener.start({
    async onDeferred(mention) {
      await appendDeferredMention(deferredFile, mention);
      out(`deferred ${mention.thread.channel}/${mention.thread.threadTs} message ${mention.messageTs} → ${deferredFile}`);
    },
    async onReceived(mention) {
      const project = factory.slack.channels[mention.thread.channel];
      const waiting = listener.queue.pending;
      if (mention.feedback !== undefined) {
        out(`feedback ${mention.thread.channel}/${mention.thread.threadTs} message ${mention.messageTs} by ${mention.user}`);
        return;
      }
      out(
        `${mention.workflow === undefined ? 'mention' : 'trigger'} ${mention.thread.channel}/${mention.thread.threadTs} message ${mention.messageTs} by ${mention.user} → ${project}${mention.workflow === undefined ? '' : ` (${mention.workflow})`}` +
          (mention.flags === undefined ? '' : ` [flags: ${mention.flags.map((f) => `/${f}`).join(' ')}]`) +
          (waiting > 0 ? ` (queued behind ${waiting})` : ''),
      );
      await listener.channel.setStatus?.(mention.thread, 'reported');
    },
    async onMention(mention) {
      if (mention.feedback !== undefined) {
        const name = factory.slack.channels[mention.thread.channel];
        const report = await storeFeedbackReport({
          home: factory.home,
          tasks: createTaskStore(factory.home, factory.taskPrefix),
          channel: listener.channel,
          project: name,
          thread: mention.thread,
          messageTs: mention.messageTs,
          user: mention.user,
          message: mention.feedback,
        });
        try {
          await listener.channel.addReaction?.(mention.thread, mention.messageTs, 'memo');
        } catch (err) {
          out(`feedback: could not react to ${mention.messageTs} — ${err instanceof Error ? err.message : String(err)}`);
        }
        out(`feedback stored ${report.dir} (${report.errors.length} error(s))`);
        return;
      }
      const outcome = await routeMention(mention, { channels: factory.slack.channels, pipelines, channel: listener.channel }, {
        runTs: mention.messageTs,
        ...(mention.workflow === undefined ? {} : { workflow: mention.workflow }),
        dispatch: submit,
        cancel: (id) => dispatcher.cancel(id),
        dispatchState: () => ({ ongoing: dispatcher.ongoing, concurrency: limits.concurrencyLimit, pending: limits.pendingLimit }),
      });
      if (outcome.kind === 'refused') {
        out(`mention ${mention.thread.channel}/${mention.thread.threadTs} message ${mention.messageTs} refused — ${outcome.reason}`);
        return;
      }
      out(runLine(mention, outcome.result) + (mention.flags === undefined ? '' : ` → ${outcome.project} (${mention.flags.map((f) => `/${f}`).join(' ')})`));
    },
    async onClick(click) {
      const name = factory.slack.channels[click.thread.channel];
      const pipeline = name === undefined ? undefined : pipelines.get(name);
      if (pipeline === undefined) throw new Error(`no project for channel ${click.thread.channel}`);
      const outcome = await pipeline.click(click, {
        dispatch: submit,
        dispatchState: () => ({ ongoing: dispatcher.ongoing, concurrency: limits.concurrencyLimit, pending: limits.pendingLimit }),
        cancel: (id) => dispatcher.cancel(id),
      });
      out(`click ${click.actionId} ${click.thread.channel}/${click.thread.threadTs} by ${click.user} → ${outcome}`);
    },
  }, replay);
  await sessions.restore();
  // Messages posted while no listener was connected (WATCH_SPEC.md §3a).
  await listener.catchUp();
  out(`listening in ${channelIds.map((id) => `${id} → ${factory.slack.channels[id]}`).join(', ')}`);

  // GitHub issues sync (FAC-35): one poller per project that turns it on.
  const pollers: IssuePoller[] = [];
  for (const [name, project] of projects) {
    const settings = project.githubIssues;
    if (settings === undefined || !settings.enabled) continue;
    const slackChannel = channelIds.find((id) => factory.slack.channels[id] === name);
    if (slackChannel === undefined) continue;
    const importer = createIssueImporter({
      project,
      channel: listener.channel,
      tasks: createTaskStore(factory.home, factory.taskPrefix),
      slackChannel,
      issues: {
        list: (repo, label) => listLabelledIssues(repo, label),
        get: (repo, number) => getIssue(repo, number),
        ensureLabel: (repo) => ensureSubmittedLabel(repo),
        addLabel: (repo, number, label) => addIssueLabel(repo, number, label),
        comment: (repo, number, body) => commentOnIssue(repo, number, body),
      },
      dispatch: submit,
      dispatchState: () => ({ ongoing: dispatcher.ongoing, concurrency: limits.concurrencyLimit, pending: limits.pendingLimit }),
      log: logErr,
    });
    issueImporters.set(name, importer);
    out(`polling GitHub issues of ${project.repo} (label ${settings.label}, every ${settings.intervalMinutes} min)`);
    pollers.push(startIssuePolling(importer, Math.round(settings.intervalMinutes * 60_000), realTimers, logErr));
  }

  // PR watching (FAC-8): one watcher per project that has a `pr-watch` block.
  for (const [, project] of projects) {
    const settings = project.prWatch;
    if (settings === undefined) continue;
    const watcher = createPrWatcher({
      project,
      home: factory.home,
      taskPrefix: factory.taskPrefix,
      tasks: createTaskStore(factory.home, factory.taskPrefix),
      channel: listener.channel,
      listPullRequests: (repo) => listOpenPullRequests(repo),
      listMergedPullRequests: (repo) => listMergedPullRequests(repo),
      review: (pr) => reviewPullRequest(createPrReviewGitHub(), project, pr.url),
      dispatch: submit,
      dispatchState: () => ({ ongoing: dispatcher.ongoing, concurrency: limits.concurrencyLimit, pending: limits.pendingLimit }),
      log: logErr,
    });
    out(`watching pull requests of ${project.repo} (${Object.keys(settings.triggers).join(', ') || 'no triggers'}, every ${settings.intervalMinutes} min)`);
    pollers.push(startPrWatching(watcher, Math.round(settings.intervalMinutes * 60_000), realTimers, logErr));
  }

  // Scheduled jobs (FAC-71): loaded once at start; a bad file is logged and the others still run.
  const jobScheduler = await startProjectJobs({
    configFile,
    factory,
    projects,
    channel: listener.channel,
    runnerFor: (project) =>
      createSdkAgentRunner({
        stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
        cacheTtl: cacheTtlOf(factory),
        mcp: remoteMcpOf(factory),
        ...(project.mcp !== undefined ? { workflowMcp: project.mcp } : {}),
      }),
    tasks: createTaskStore(factory.home, factory.taskPrefix),
    log: logErr,
  });
  if (jobScheduler !== undefined) {
    out('scheduled jobs: on');
    pollers.push(jobScheduler);
  }

  const identity = processIdentity();
    await announce(listener.channel, onlineAnnouncements(factory.slack.channels, projects, process.env, identity), logErr);

  // Started by `factory watch` with an IPC channel (WATCH_SPEC.md §2).
  const parent = process.send === undefined ? undefined : process;
  void sendToParent({ type: 'ready' });

  const reason = await new Promise<'signal' | 'drain' | 'restart'>((done) => {
    stopWithoutParent = () => done('signal');
    process.once('SIGINT', () => done('signal'));
    process.once('SIGTERM', () => done('signal'));
    parent?.on('message', (message: unknown) => {
      if (isDrainMessage(message)) done(isRestartDrain(message) ? 'restart' : 'drain');
    });
  });

  await stopListener(reason, {
    listener,
    pollers,
    dispatcher,
    sessions,
    ...(overseer !== undefined ? { overseer } : {}),
    deferTask: (job) => appendDeferredTask(deferredTasksFile, job),
    deferredTasksFile,
    out,
    sendToParent,
    announceOffline: () => announce(listener.channel, offlineAnnouncements(factory.slack.channels, identity), logErr),
  });
  if (process.connected) process.disconnect?.();
  return 0;
}

/** Sends a message to the parent process over IPC when there is one; resolves once it is handed over. */
function sendToParent(message: ListenerMessage): Promise<void> {
  return new Promise((done) => {
    const send = process.send?.bind(process);
    if (send === undefined || !process.connected) {
      done();
      return;
    }
    send(message, undefined, {}, () => done());
  });
}

/** The text `main` prints for an error: `factory: <message>` for expected errors, else the stack. */
function errorText(err: unknown): string {
  if (err instanceof UsageError || err instanceof ConfigError || err instanceof SlackConfigError || err instanceof GitHubAppConfigError) {
    return `factory: ${err.message}`;
  }
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** Runs the CLI and returns the process exit code: 0, 1 for a harness error, 2 for a usage or config error. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  let githubApp = false;
  try {
    if (command === 'run' || command === 'slack' || command === 'retry') {
      // The GitHub App (docs/specs/github-app.md); its variables leave the environment here.
      loadDotEnv();
      githubApp = registerGitHubAppFromEnv();
      if (githubApp && command !== 'slack') console.error('factory: GitHub access as the GitHub App');
    }
    switch (command) {
      case 'run':
        return await runCommand(rest);

      case 'slack':
        return await slackCommand(rest, githubApp);

      case 'retry':
        return await retryCommand(rest);

      case 'attach':
        return await attachCommand(rest);

      case 'config-reference':
        process.stdout.write(projectConfigReference());
        return 0;

      case 'check-config':
        return await checkConfigCommand(rest);

      case undefined:
      case 'help':
      case '--help':
      case '-h':
        console.log(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command: ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`factory: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof ConfigError || err instanceof SlackConfigError || err instanceof GitHubAppConfigError) {
      console.error(`factory: ${err.message}`);
      return 2;
    }
    console.error(errorText(err));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
