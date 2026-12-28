import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ProjectConfig } from '../config.js';
import type { WorkDir } from './workdir.js';

/**
 * A run order (FACTORY_SPEC §4.2): what a person, through the `controller`, asked of the next run of
 * a task besides its start step. It is kept as `<home>/work/<ID>/order.json`, so it still holds when
 * the run suspends for a sign-off or is started again from the task's thread; the exit routine
 * deletes it when a run completes or discards the task, and a new order replaces it. A person's
 * sign-off answer (a thread reply or a button click, approve or revise) supersedes the order's
 * message and guidance: the gate then drops `request`, `guidance` and `refusal` and keeps the rest.
 */
export interface RunOrder {
  /** The step the person asked for. */
  from: string;
  requestedBy: string;
  /** The person's message, verbatim; dropped when a sign-off answer supersedes it. */
  request?: string;
  /** Extra instructions for the agents of the run. */
  guidance?: string;
  /** Why `judge` had turned the task down, when it had. */
  refusal?: string;
  overrides?: RunOverrides;
  /** The earlier run whose code `prepare` brings into the new branch; removed from the file once it has. */
  continueFrom?: { run: number; branch: string };
}

/** The agent steps whose model an order may change, and the models it may name. */
export const OVERRIDABLE_MODEL_STEPS = ['judge', 'plan', 'sketch', 'implement', 'revise', 'review', 'investigate'] as const;
export const OVERRIDE_MODELS = ['haiku', 'sonnet', 'opus'] as const;

const model = z.enum(OVERRIDE_MODELS).optional();

/** The execution parameters an order may change for its task, with their bounds. Unknown fields are errors. */
export const overridesSchema = z.strictObject({
  files: z.number().int().min(1).max(200).optional().describe('Size limit: files changed (1-200).'),
  lines: z.number().int().min(1).max(20_000).optional().describe('Size limit: lines added plus removed (1-20000).'),
  rewinds: z.number().int().min(0).max(10).optional().describe('How often a failed check may send the work back to implement (0-10).'),
  stepTimeoutMinutes: z.number().min(1).max(120).optional().describe('Time limit of one step in minutes (1-120).'),
  revisionRounds: z.number().int().min(1).max(10).optional().describe('How many rounds a plan or sketch sign-off may take (1-10).'),
  models: z
    .strictObject({ judge: model, plan: model, sketch: model, implement: model, revise: model, review: model, investigate: model })
    .optional()
    .describe('The model of an agent step.'),
});
export type RunOverrides = z.infer<typeof overridesSchema>;

/** The project's limits with an order's overrides applied. */
export function overriddenLimits(limits: ProjectConfig['limits'], overrides: RunOverrides | undefined): ProjectConfig['limits'] {
  if (overrides === undefined) return limits;
  const { models: _models, ...given } = overrides;
  return { ...limits, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) };
}

/** The overrides as `name value` pairs, for a log line or a thread message. */
export function overridesText(overrides: RunOverrides): string {
  const { models, ...limits } = overrides;
  return [
    ...Object.entries(limits).map(([name, value]) => [name, value] as const),
    ...Object.entries(models ?? {}).map(([step, value]) => [`${step} model`, value] as const),
  ]
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name} ${value}`)
    .join(', ');
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

const orderFile = (work: WorkDir): string => join(work.path, 'order.json');

/** The task's standing order, or undefined when there is none. */
export function readOrder(work: WorkDir): Promise<RunOrder | undefined> {
  return readJson<RunOrder>(orderFile(work));
}

/** Writes the task's order, replacing an earlier one. */
export function writeOrder(work: WorkDir, order: RunOrder): Promise<void> {
  return writeJson(orderFile(work), order);
}

/** Deletes the task's order; no error when there is none. */
export async function clearOrder(work: WorkDir): Promise<void> {
  await rm(orderFile(work), { force: true });
}

// ---- The controller's open question in a thread ----

/**
 * A question the `controller` asked in a thread and waits for an answer to. The channel never returns
 * the bot's own messages, so it is kept in `<home>/controller/<channel>-<threadTs>.json`.
 */
export interface ControllerQuestion {
  question: string;
  /** The tasks the question is about. */
  keys: string[];
}

const questionFile = (home: string, thread: { channel: string; threadTs: string }): string =>
  join(home, 'controller', `${`${thread.channel}-${thread.threadTs}`.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

export function readQuestion(home: string, thread: { channel: string; threadTs: string }): Promise<ControllerQuestion | undefined> {
  return readJson<ControllerQuestion>(questionFile(home, thread));
}

export function writeQuestion(home: string, thread: { channel: string; threadTs: string }, question: ControllerQuestion): Promise<void> {
  return writeJson(questionFile(home, thread), question);
}

export async function clearQuestion(home: string, thread: { channel: string; threadTs: string }): Promise<void> {
  await rm(questionFile(home, thread), { force: true });
}

// ---- A pending shutdown of the factory (FAC-29) ----

/** The "are you sure" the `shutdown_factory` tool posted; kept in `<home>/controller/shutdown-<channel>-<threadTs>.json`. */
export interface ShutdownRequest {
  requestedBy: string;
  askedAt: string;
}

const shutdownFile = (home: string, thread: { channel: string; threadTs: string }): string =>
  join(home, 'controller', `shutdown-${`${thread.channel}-${thread.threadTs}`.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

export function readShutdown(home: string, thread: { channel: string; threadTs: string }): Promise<ShutdownRequest | undefined> {
  return readJson<ShutdownRequest>(shutdownFile(home, thread));
}

export function writeShutdown(home: string, thread: { channel: string; threadTs: string }, request: ShutdownRequest): Promise<void> {
  return writeJson(shutdownFile(home, thread), request);
}

export async function clearShutdown(home: string, thread: { channel: string; threadTs: string }): Promise<void> {
  await rm(shutdownFile(home, thread), { force: true });
}
