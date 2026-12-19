import { execFile } from 'node:child_process';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { SdkTool } from '../types.js';

/** The git subcommands the read-only `git` tool runs. */
export const GIT_READ_COMMANDS = [
  'log', 'show', 'diff', 'blame', 'grep', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file',
  'shortlog', 'describe', 'merge-base', 'name-rev', 'status',
] as const;

const DENIED_OPTION = /^(-c|--output|-O|--open-files-in-pager|--ext-diff|--exec|--git-dir|--work-tree)/;

/** Why `git <args>` is refused; undefined when it is a read-only command. */
export function deniedGitArgs(args: string[]): string | undefined {
  if (args.length === 0) return 'no git command given';
  if (!(GIT_READ_COMMANDS as readonly string[]).includes(args[0]!)) {
    return `git ${args[0]} is not allowed: the git tool is read-only (${GIT_READ_COMMANDS.join(', ')})`;
  }
  const option = args.find((a) => DENIED_OPTION.test(a));
  if (option !== undefined) return `the option ${option} is not allowed in the read-only git tool`;
  return undefined;
}

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 200_000;

/** The in-process `git` tool: read-only git in `cwd`, no shell. */
export function createGitReadTool(cwd: string): SdkTool {
  return tool(
    'git',
    `Runs a read-only git command in the repository (${GIT_READ_COMMANDS.join(', ')}). Pass the arguments after "git" as a list, for example ["log", "--oneline", "-20"]. Nothing that writes is allowed.`,
    { args: z.array(z.string()).describe('The arguments after `git`.') },
    async ({ args }) => {
      const denied = deniedGitArgs(args);
      if (denied !== undefined) return { content: [{ type: 'text' as const, text: denied }], isError: true as const };
      return await new Promise((resolve) => {
        execFile('git', ['--no-pager', ...args], { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT * 4 }, (err, stdout, stderr) => {
          if (err !== null) {
            const text = `${stderr || (err as Error).message}`.slice(0, MAX_OUTPUT);
            resolve({ content: [{ type: 'text' as const, text }], isError: true as const });
          } else {
            const text = stdout.length > MAX_OUTPUT ? `${stdout.slice(0, MAX_OUTPUT)}\n(output cut at ${MAX_OUTPUT} characters)` : stdout;
            resolve({ content: [{ type: 'text' as const, text }] });
          }
        });
      });
    },
  ) as unknown as SdkTool;
}
