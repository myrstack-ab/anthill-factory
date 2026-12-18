import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentActivity } from '../types.js';
import type { WorkDir } from './workdir.js';

/**
 * The session record of a task (EVAL_SPEC.md A3): `<home>/work/<ID>/sessions.json` holds, per step
 * (`judge`, `plan`, `implement`), the last `ok` agent call of that step — its SDK session id, its cwd,
 * and the files and searches it used. The `warm` strategy resumes the session; `notes` names the
 * files; `survey` starts from the files `judge` examined (SURVEY_SPEC.md §6).
 * `resetFrom` removes a step's record when the step runs again from scratch; the exit routine
 * deletes the file when a run completes or discards the task.
 */

/** The steps whose calls are recorded. */
export const SESSION_STEPS = ['judge', 'plan', 'implement'] as const;
export type SessionStep = (typeof SESSION_STEPS)[number];

export interface SessionRecord {
  /** The SDK session id; a record is written only when the SDK reported one. */
  id: string;
  /** The cwd of the call. */
  cwd: string;
  /** True when the SDK kept the session (the call ran in a named session), so it can be resumed. */
  resumable: boolean;
  /** The run number (run directory n). */
  run: number;
  /** plan: the spec round the call wrote. */
  round?: number;
  /** implement: 1 + rewinds. */
  attempt?: number;
  /** `AgentActivity.reads` of the call, de-duplicated, in order of first read. */
  reads: string[];
  /** `AgentActivity.searches` of the call. */
  searches: string[];
  /** The reads (de-duplicated) and searches of the reader agents the call delegated to; absent when none ran a tool. */
  delegated?: { reads: string[]; searches: string[] };
  /** ISO time the call ended. */
  at: string;
}

export type SessionRecords = Partial<Record<SessionStep, SessionRecord>>;

export const SESSIONS_FILE = 'sessions.json';

const sessionsFile = (work: WorkDir): string => join(work.path, SESSIONS_FILE);

/** The task's session records; empty when there is no file. */
export async function readSessions(work: WorkDir): Promise<SessionRecords> {
  try {
    return JSON.parse(await readFile(sessionsFile(work), 'utf8')) as SessionRecords;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

async function writeSessions(work: WorkDir, records: SessionRecords): Promise<void> {
  await mkdir(work.path, { recursive: true });
  const file = sessionsFile(work);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

/** The record of one step, or undefined. */
export async function readSession(work: WorkDir, step: SessionStep): Promise<SessionRecord | undefined> {
  return (await readSessions(work))[step];
}

/** Writes the record of one step, replacing its earlier one; the other step's record stays. */
export async function writeSession(work: WorkDir, step: SessionStep, record: SessionRecord): Promise<void> {
  await writeSessions(work, { ...(await readSessions(work)), [step]: record });
}

/** Removes the records of the given steps; no error when there are none. */
export async function removeSessions(work: WorkDir, steps: readonly SessionStep[]): Promise<void> {
  const records = await readSessions(work);
  if (!steps.some((step) => records[step] !== undefined)) return;
  for (const step of steps) delete records[step];
  await writeSessions(work, records);
}

/** Deletes the task's `sessions.json`; no error when there is none. */
export async function clearSessions(work: WorkDir): Promise<void> {
  await rm(sessionsFile(work), { force: true });
}

/** The values in their order of first appearance, duplicates dropped. */
export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * The record of an `ok` call, or undefined when the SDK reported no session id. `reads` is the
 * activity's reads de-duplicated, `delegated` its readers' reads and searches likewise; `resumable` is the caller's: whether the call ran in the named
 * session the SDK reported.
 */
export function sessionRecord(
  call: { sessionId?: string; activity: AgentActivity },
  where: { cwd: string; run: number; round?: number; attempt?: number; resumable: boolean },
  at: Date = new Date(),
): SessionRecord | undefined {
  if (call.sessionId === undefined) return undefined;
  return {
    id: call.sessionId,
    cwd: where.cwd,
    resumable: where.resumable,
    run: where.run,
    ...(where.round !== undefined ? { round: where.round } : {}),
    ...(where.attempt !== undefined ? { attempt: where.attempt } : {}),
    reads: distinct(call.activity.reads),
    searches: [...call.activity.searches],
    ...(call.activity.delegated !== undefined
      ? { delegated: { reads: distinct(call.activity.delegated.reads), searches: [...call.activity.delegated.searches] } }
      : {}),
    at: at.toISOString(),
  };
}
