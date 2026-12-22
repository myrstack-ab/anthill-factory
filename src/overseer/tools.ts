/**
 * The overseer's tools (FAC-47): the controller's read tools, a factory log reader that can filter to
 * error lines, and the journal. No tool changes a task or stops the factory.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { PullRequestStatusReader } from '../git/github.js';
import { ERROR_MARK, logArchiveDir, logFilePath } from '../log.js';
import { createControllerTools } from '../steps/controller.js';
import type { ControllerSession } from '../steps/controller.js';
import type { RunContext, SdkTool } from '../types.js';
import type { Journal } from './journal.js';

/** The controller tools the overseer keeps: all read-only; `shutdown_factory` and every tool that changes a task are left out. */
export const OVERSEER_CONTROLLER_TOOLS: readonly string[] = ['get_task', 'list_tasks', 'list_runs', 'read_run', 'read_task_log', 'read_slack_thread', 'read_github_issue', 'list_feedback', 'read_feedback'];

export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 2000;
const CUT = 8000;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

async function readIfThere(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

/** The lines of the factory log (and, with `archive`, of the newest archived log before them) that pass the filters. */
export async function readFactoryLog(
  home: string,
  filters: { errorsOnly?: boolean; match?: string; lines?: number; archive?: boolean },
): Promise<string> {
  let text = '';
  if (filters.archive === true) {
    let names: string[] = [];
    try {
      names = (await readdir(logArchiveDir(home))).filter((n) => n.endsWith('.log')).sort();
    } catch {
      names = [];
    }
    const newest = names.at(-1);
    if (newest !== undefined) text += await readIfThere(join(logArchiveDir(home), newest));
  }
  text += await readIfThere(logFilePath(home));
  let lines = text.split('\n').filter((line) => line !== '');
  if (filters.errorsOnly === true) lines = lines.filter((line) => line.includes(` ${ERROR_MARK} `));
  if (filters.match !== undefined && filters.match !== '') lines = lines.filter((line) => line.includes(filters.match!));
  const count = Math.min(Math.max(1, filters.lines ?? DEFAULT_LOG_LINES), MAX_LOG_LINES);
  const out = lines.slice(-count).join('\n');
  if (out === '') return '(no matching log lines)';
  return out.length > CUT ? `…${out.slice(-CUT)}` : out;
}

export interface OverseerToolOptions {
  pullRequestStatus?: PullRequestStatusReader;
}

/** The overseer's tools: read-only controller tools, `read_factory_log` and `journal`. */
export function createOverseerTools(ctx: RunContext, session: ControllerSession, journal: Journal, options: OverseerToolOptions = {}): SdkTool[] {
  const controller = createControllerTools(ctx, session, {
    ...(options.pullRequestStatus !== undefined ? { pullRequestStatus: options.pullRequestStatus } : {}),
  }).filter((t) => OVERSEER_CONTROLLER_TOOLS.includes(t.name));

  const readLog = tool(
    'read_factory_log',
    `Read-only. Reads the factory log (<home>/logs/factory.log): the last lines, newest last. Error lines carry the marker ${ERROR_MARK}; set errors_only to see only those. match keeps lines containing a text (a task key, for example). archive adds the newest archived log before the current one (the previous start).`,
    {
      errors_only: z.boolean().optional().describe('Only error lines.'),
      match: z.string().optional().describe('Only lines containing this text.'),
      lines: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe(`How many of the last lines; default ${DEFAULT_LOG_LINES}.`),
      archive: z.boolean().optional().describe('Include the newest archived log.'),
    },
    async (args) => {
      try {
        return ok(
          await readFactoryLog(ctx.factory.home, {
            ...(args.errors_only !== undefined ? { errorsOnly: args.errors_only } : {}),
            ...(args.match !== undefined ? { match: args.match } : {}),
            ...(args.lines !== undefined ? { lines: args.lines } : {}),
            ...(args.archive !== undefined ? { archive: args.archive } : {}),
          }),
        );
      } catch (err) {
        return fail(`could not read the factory log: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  const notes = tool(
    'journal',
    'Your journal: notes to yourself about overall themes, recurring failures, users who cannot make progress and ideas for improvement. It survives a compaction and a factory restart. read returns it; append adds a dated line; replace rewrites all of it (to tidy it). A journal that grows too long is summarized.',
    {
      action: z.enum(['read', 'append', 'replace']),
      text: z.string().optional().describe('The note (append) or the new journal (replace).'),
    },
    async (args) => {
      try {
        if (args.action === 'read') return ok((await journal.read()) || '(the journal is empty)');
        if (args.text === undefined || args.text.trim() === '') return fail(`${args.action} needs text`);
        if (args.action === 'append') await journal.append(args.text);
        else await journal.replace(args.text);
        return ok('journal updated');
      } catch (err) {
        return fail(`journal ${args.action} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  return [...controller, readLog, notes] as unknown as SdkTool[];
}
