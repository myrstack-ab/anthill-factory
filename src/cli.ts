#!/usr/bin/env -S npx tsx
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createSdkAgentRunner } from './agents/runner.js';
import { createConsoleChannel } from './channel/console.js';
import {
  SLACK_APP_TOKEN,
  SLACK_BOT_TOKEN,
  SlackConfigError,
  createSlackListener,
  createSlackTokenChannel,
  readSlackTokens,
} from './channel/slack.js';
import type { Mention } from './channel/slack.js';
import type { Channel } from './channel/channel.js';
import { ConfigError, loadFactoryConfig, loadProjectConfig, projectConfigPath } from './config.js';
import type { ProjectConfig } from './config.js';
import { createTaskPipeline } from './pipeline/task.js';
import type { TaskRunResult } from './pipeline/task.js';
import { createThreadPipeline } from './pipeline/thread.js';
import type { ThreadPipeline, ThreadRunResult } from './pipeline/thread.js';
import { parseTaskSource } from './steps/file.js';
import { createTaskStore } from './tasks/store.js';

const USAGE = `Usage:
  factory slack [--config <factory.yml>]
  factory run --thread <file> --project <name> [--config <factory.yml>] [--dry-run]
  factory retry <task-id> [--config <factory.yml>] [--dry-run]

  slack    Listen for mentions of the bot in the Slack channels of factory.yml
           and run the full process on each mentioned thread, one at a time.
           Needs SLACK_BOT_TOKEN and SLACK_APP_TOKEN (environment or ./.env).
  run      Run the full process on a JSON file of thread messages
           ([{ "ts", "user", "text" }, …]); replies are printed to stdout.
  retry    Start a new run of one task whose status is blocked or triaged. Replies
           go to the task's source thread: Slack (needs SLACK_BOT_TOKEN), or
           stdout for a task filed by "run".

Options:
  --thread <file>    the thread file
  --project <name>   the project config name (projects/<name>.yml beside factory.yml)
  --config <file>    the factory config (default ./factory.yml)
  --dry-run          write the verification report, skip the push and the pull request
`;

/** The channel id in a task's `source` for threads run from a file. */
export const CONSOLE_CHANNEL_ID = 'console';

class UsageError extends Error {}

function summarise(result: ThreadRunResult, out: (line: string) => void): void {
  const { ending } = result;
  out(`thread: ${ending.kind}${ending.kind === 'completed' ? '' : ` at ${ending.step} — ${ending.reason}`}`);
  if (ending.detail !== undefined && ending.kind === 'aborted') out(ending.detail);
  for (const error of result.errors) out(`thread: ${error}`);
  for (const task of result.tasks) summariseTask(task, out);
}

function summariseTask(task: TaskRunResult, out: (line: string) => void): void {
  const e = task.ending;
  out(`${task.taskId}: ${e.kind}${e.kind === 'completed' ? '' : ` at ${e.step} — ${e.reason}`} [status ${task.status}] ${task.runDir ?? ''}`.trimEnd());
  if (task.harnessError && e.detail !== undefined) out(e.detail);
  for (const error of task.exitErrors) out(`${task.taskId}: exit routine — ${error}`);
}

/**
 * Takes the Slack token variables out of the environment (after loading `./.env` when it exists)
 * and returns them: commands and agents the harness starts inherit this process's environment,
 * and the tokens stay out of it.
 */
function takeSlackEnv(): Record<string, string | undefined> {
  const envFile = resolve('.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const taken = {
    [SLACK_BOT_TOKEN]: process.env[SLACK_BOT_TOKEN],
    [SLACK_APP_TOKEN]: process.env[SLACK_APP_TOKEN],
  };
  delete process.env[SLACK_BOT_TOKEN];
  delete process.env[SLACK_APP_TOKEN];
  return taken;
}

/** The statuses `factory retry` accepts. */
const RETRY_STATUSES: readonly string[] = ['blocked', 'triaged'];

/**
 * `factory retry`: a new run of the task pipeline for one task whose status is `blocked` or
 * `triaged` (spec §4.3). Replies go to the task's source thread: stdout when the source channel
 * is the console channel, the Slack thread otherwise.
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

  const tasks = createTaskStore(factory.home, factory.taskPrefix);
  if (!existsSync(join(tasks.dir, `${taskId}.md`))) throw new UsageError(`retry: task not found: ${taskId}`);
  const task = await tasks.read(taskId);
  if (!RETRY_STATUSES.includes(task.status)) {
    throw new UsageError(`retry: ${task.id} has status ${task.status}; only a blocked or triaged task can be retried`);
  }
  const source = parseTaskSource(task.source);
  if (source === undefined) throw new UsageError(`retry: ${task.id} has no source thread (source: ${task.source})`);

  const project = await loadProjectConfig(projectConfigPath(configFile, task.project));

  let channel: Channel;
  if (source.thread.channel === CONSOLE_CHANNEL_ID) {
    // The task pipeline only posts; the console channel's thread file is never read.
    channel = createConsoleChannel('');
  } else {
    // Posting needs the bot token only; there is no Socket Mode connection.
    const botToken = takeSlackEnv()[SLACK_BOT_TOKEN]?.trim();
    if (botToken === undefined || botToken === '') {
      throw new SlackConfigError(`${SLACK_BOT_TOKEN} is not set (environment or .env)`);
    }
    channel = createSlackTokenChannel(botToken, {
      linkPrefixes: [`https://github.com/${project.repo}/pull/`],
    });
  }

  const agents = createSdkAgentRunner({
    stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
  });
  const pipeline = createTaskPipeline({ factory, project, channel, agents, tasks });
  const result = await pipeline.run(task.id, source.thread);
  summariseTask(result, (line) => console.log(line));
  return result.harnessError ? 1 : 0;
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
  const project = await loadProjectConfig(projectConfigPath(configFile, values.project));

  const channel = createConsoleChannel(resolve(values.thread));
  const messages = await channel.readThread({ channel: CONSOLE_CHANNEL_ID, threadTs: '' });
  const thread = { channel: CONSOLE_CHANNEL_ID, threadTs: messages[0]?.ts ?? '0' };

  const agents = createSdkAgentRunner({
    stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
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
async function slackCommand(args: string[]): Promise<number> {
  let values: { config?: string };
  try {
    ({ values } = parseArgs({ args, options: { config: { type: 'string' } }, allowPositionals: false }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }

  const configFile = resolve(values.config ?? 'factory.yml');
  const factory = await loadFactoryConfig(configFile);
  const channelIds = Object.keys(factory.slack.channels);
  if (channelIds.length === 0) {
    throw new ConfigError(configFile, `${configFile}: slack.channels lists no channel`, 'slack.channels');
  }

  const projects = new Map<string, ProjectConfig>();
  for (const name of new Set(Object.values(factory.slack.channels))) {
    projects.set(name, await loadProjectConfig(projectConfigPath(configFile, name)));
  }

  const tokens = readSlackTokens(takeSlackEnv());

  const out = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
  const listener = createSlackListener({
    tokens,
    channels: channelIds,
    linkPrefixes: [...projects.values()].map((project) => `https://github.com/${project.repo}/pull/`),
    log: (line) => console.error(`${new Date().toISOString()} ${line}`),
  });

  const pipelines = new Map<string, ThreadPipeline>();
  for (const [name, project] of projects) {
    const agents = createSdkAgentRunner({
      stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000),
    });
    pipelines.set(name, createThreadPipeline({ factory, project, channel: listener.channel, agents }));
  }

  await listener.start({
    async onReceived(mention) {
      const project = factory.slack.channels[mention.thread.channel];
      const waiting = listener.queue.pending;
      out(
        `mention ${mention.thread.channel}/${mention.thread.threadTs} message ${mention.messageTs} by ${mention.user} → ${project}` +
          (waiting > 0 ? ` (queued behind ${waiting})` : ''),
      );
      await listener.channel.ack(mention.thread, mention.messageTs);
    },
    async onMention(mention) {
      const name = factory.slack.channels[mention.thread.channel];
      const pipeline = name === undefined ? undefined : pipelines.get(name);
      if (pipeline === undefined) throw new Error(`no project for channel ${mention.thread.channel}`);
      const result = await pipeline.run(mention.thread, { runTs: mention.messageTs });
      out(runLine(mention, result));
    },
  });
  out(`listening in ${channelIds.map((id) => `${id} → ${factory.slack.channels[id]}`).join(', ')}`);

  await new Promise<void>((done) => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  out(`stopping${listener.queue.pending > 0 ? ` — ${listener.queue.pending} mention(s) still running or queued` : ''}`);
  await listener.stop();
  await listener.queue.idle();
  return 0;
}

/** Runs the CLI and returns the process exit code: 0, 1 for a harness error, 2 for a usage or config error. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'run':
        return await runCommand(rest);

      case 'slack':
        return await slackCommand(rest);

      case 'retry':
        return await retryCommand(rest);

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
    if (err instanceof ConfigError || err instanceof SlackConfigError) {
      console.error(`factory: ${err.message}`);
      return 2;
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
