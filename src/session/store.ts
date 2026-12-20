import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadRef } from '../channel/channel.js';

/** One message of a session thread, waiting for or sent to the agent. */
export interface RelayedMessage {
  ts: string;
  user: string;
  /** The sender's name; the user id until it is looked up. */
  name: string;
  text: string;
}

/** An open interactive session, as kept on disk so that it survives a restart (spec §4.7). */
export interface SessionRecord {
  thread: ThreadRef;
  project: string;
  model: string;
  sdkSessionId: string;
  startedBy: string;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  pending: RelayedMessage[];
}

const dirOf = (home: string): string => join(home, 'sessions');
const fileOf = (home: string, thread: ThreadRef): string =>
  join(dirOf(home), `${`${thread.channel}-${thread.threadTs}`.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

/** Every saved session record; an unreadable file is skipped. */
export async function readSessionRecords(home: string): Promise<SessionRecord[]> {
  let names: string[];
  try {
    names = await readdir(dirOf(home));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const records: SessionRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    try {
      const value = JSON.parse(await readFile(join(dirOf(home), name), 'utf8')) as SessionRecord;
      if (typeof value.thread?.channel === 'string' && typeof value.thread.threadTs === 'string' && typeof value.sdkSessionId === 'string') records.push(value);
    } catch {
      // A half-written or foreign file is not a session.
    }
  }
  return records;
}

/** Saves a record atomically (tmp + rename). */
export async function writeSessionRecord(home: string, record: SessionRecord): Promise<void> {
  await mkdir(dirOf(home), { recursive: true });
  const file = fileOf(home, record.thread);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export async function removeSessionRecord(home: string, thread: ThreadRef): Promise<void> {
  await rm(fileOf(home, thread), { force: true });
}
