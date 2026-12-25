/**
 * Scheduled job files (FAC-71, spec §17): `projects/<project>/jobs/<job>.md`, YAML frontmatter plus
 * a markdown body that is the agent's instruction. The frontmatter is validated on load.
 */
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { ConfigError, configIssues } from '../config.js';
import type { AgentAccess } from '../types.js';
import { parseSchedule } from './schedule.js';
import type { Schedule } from './schedule.js';

export const OUTCOMES = ['open_pr', 'file_task', 'report'] as const;
export type Outcome = (typeof OUTCOMES)[number];
export type OutcomeLevel = 'mandatory' | 'optional';
export const JOB_TOOLS = ['read', 'edit', 'shell'] as const;
export type JobTool = (typeof JOB_TOOLS)[number];

export interface JobDefinition {
  project: string;
  name: string;
  file: string;
  schedule: Schedule;
  scheduleText: string;
  access: AgentAccess;
  outcomes: Partial<Record<Outcome, OutcomeLevel>>;
  tokenBudget: number;
  model?: string;
  instruction: string;
}

const frontmatterSchema = z.strictObject({
  schedule: z
    .string()
    .trim()
    .superRefine((text, ctx) => {
      try {
        parseSchedule(text);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
      }
    }),
  tools: z.array(z.enum(JOB_TOOLS)).default(['read']),
  outcomes: z.strictObject({
    open_pr: z.enum(['mandatory', 'optional']).optional(),
    file_task: z.enum(['mandatory', 'optional']).optional(),
    report: z.enum(['mandatory', 'optional']).optional(),
  }),
  'token-budget': z.number().int().positive(),
  model: z.string().trim().min(1).optional(),
});

/** The smallest access level that covers the listed tools. */
export function accessOf(tools: readonly JobTool[]): AgentAccess {
  if (tools.includes('shell')) return 'write';
  if (tools.includes('edit')) return 'files';
  if (tools.includes('read')) return 'read';
  return 'none';
}

/** `<dir of factory.yml>/projects/<project>/jobs`. */
export function jobsDir(factoryFile: string, project: string): string {
  return join(dirname(factoryFile), 'projects', project, 'jobs');
}

/** Parses one job file; throws a `ConfigError` naming the file and the key. */
export function parseJobFile(text: string, file: string, project: string): JobDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
  if (match === null) throw new ConfigError(file, `${file}: no frontmatter — a job file starts with a --- YAML block`, '(frontmatter)');
  let data: unknown;
  try {
    data = parseYaml(match[1]!);
  } catch (err) {
    throw new ConfigError(file, `${file}: invalid frontmatter YAML — ${(err as Error).message}`, '(frontmatter)');
  }
  const issues = configIssues(frontmatterSchema, data);
  if (issues.length > 0) {
    throw new ConfigError(file, `${file}: invalid job — ${issues.map((i) => `${i.key}: ${i.message}`).join('; ')}`, issues[0]!.key);
  }
  const front = frontmatterSchema.parse(data);
  if (Object.values(front.outcomes).every((level) => level === undefined)) {
    throw new ConfigError(file, `${file}: invalid job — outcomes: list at least one outcome`, 'outcomes');
  }
  const instruction = (match[2] ?? '').trim();
  if (instruction === '') throw new ConfigError(file, `${file}: invalid job — the body is empty; it is the instruction to the agent`, '(body)');
  const outcomes: Partial<Record<Outcome, OutcomeLevel>> = {};
  for (const outcome of OUTCOMES) {
    const level = front.outcomes[outcome];
    if (level !== undefined) outcomes[outcome] = level;
  }
  return {
    project,
    name: basename(file).replace(/\.md$/, ''),
    file,
    schedule: parseSchedule(front.schedule),
    scheduleText: front.schedule,
    access: accessOf(front.tools),
    outcomes,
    tokenBudget: front['token-budget'],
    ...(front.model !== undefined ? { model: front.model } : {}),
    instruction,
  };
}

/** The jobs of a project; a bad file goes into `errors` and does not block the others. */
export async function loadProjectJobs(factoryFile: string, project: string): Promise<{ jobs: JobDefinition[]; errors: ConfigError[] }> {
  const dir = jobsDir(factoryFile, project);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return { jobs: [], errors: [] };
  }
  const jobs: JobDefinition[] = [];
  const errors: ConfigError[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      jobs.push(parseJobFile(await readFile(file, 'utf8'), file, project));
    } catch (err) {
      errors.push(err instanceof ConfigError ? err : new ConfigError(file, `${file}: ${err instanceof Error ? err.message : String(err)}`));
    }
  }
  return { jobs, errors };
}
