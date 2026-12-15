#!/usr/bin/env -S npx tsx
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createSdkAgentRunner } from './agents/runner.js';
import { createConsoleChannel } from './channel/console.js';
import { ConfigError, loadFactoryConfig, loadProjectConfig, projectConfigPath } from './config.js';
import { createThreadPipeline } from './pipeline/thread.js';
import type { ThreadRunResult } from './pipeline/thread.js';

const USAGE = `Usage:
  factory run --thread <file> --project <name> [--config <factory.yml>] [--dry-run]

  run      Run the full process on a JSON file of thread messages
           ([{ "ts", "user", "text" }, …]); replies are printed to stdout.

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
  for (const task of result.tasks) {
    const e = task.ending;
    out(`${task.taskId}: ${e.kind}${e.kind === 'completed' ? '' : ` at ${e.step} — ${e.reason}`} [status ${task.status}] ${task.runDir ?? ''}`.trimEnd());
    if (task.harnessError && e.detail !== undefined) out(e.detail);
    for (const error of task.exitErrors) out(`${task.taskId}: exit routine — ${error}`);
  }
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

/** Runs the CLI and returns the process exit code: 0, 1 for a harness error, 2 for a usage or config error. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'run':
        return await runCommand(rest);

      // ---- `factory slack` (wave 4): start the Bolt Socket Mode listener here. ----
      case 'slack':
        console.error('factory slack: not available yet');
        return 2;
      // ---- end of the `slack` command placeholder ----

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
    if (err instanceof ConfigError) {
      console.error(`factory: ${err.message}`);
      return 2;
    }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
