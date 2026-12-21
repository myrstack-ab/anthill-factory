import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/** A simple line logger. `info` appends `<ISO time> <line>` to the factory log file, `error` appends `<ISO time> ERROR <line>`. */
export interface Logger {
  info(line: string): void;
  error(line: string): void;
}

/** The marker `Logger.error` puts after the time, so error lines can be told from info lines (FAC-47). */
export const ERROR_MARK = 'ERROR';

export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function logFilePath(home: string): string {
  return join(home, 'logs', 'factory.log');
}

export function logArchiveDir(home: string): string {
  return join(home, 'logs', 'archive');
}

export function archivedLogName(at: Date): string {
  return `factory-${at.toISOString().replace(/[:.]/g, '-')}.log`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Moves the current log into the archive directory under a timestamped name. Returns the archived path. */
export async function rotateLog(home: string, now: Date): Promise<string | undefined> {
  const archive = logArchiveDir(home);
  await mkdir(archive, { recursive: true });
  const file = logFilePath(home);
  if (!(await exists(file))) return undefined;
  const base = archivedLogName(now).replace(/\.log$/, '');
  let target = join(archive, `${base}.log`);
  for (let n = 2; await exists(target); n += 1) target = join(archive, `${base}-${n}.log`);
  await rename(file, target);
  return target;
}

const ARCHIVE_NAME = /^factory-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(-\d+)?\.log$/;

/** Deletes archived logs more than 7 days old (by the time in their name). Returns the deleted names. */
export async function pruneLogArchive(home: string, now: Date): Promise<string[]> {
  const archive = logArchiveDir(home);
  let names: string[];
  try {
    names = await readdir(archive);
  } catch {
    return [];
  }
  const deleted: string[] = [];
  for (const name of names) {
    const m = ARCHIVE_NAME.exec(name);
    if (m === null) continue;
    const stamp = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
    if (Number.isNaN(stamp) || now.getTime() - stamp <= LOG_RETENTION_MS) continue;
    await unlink(join(archive, name));
    deleted.push(name);
  }
  return deleted;
}

/** Rotates the previous log, prunes old archives, begins a fresh log file and returns its logger. */
export async function openFactoryLog(home: string, options: { now?: () => Date } = {}): Promise<Logger> {
  const now = options.now ?? ((): Date => new Date());
  await rotateLog(home, now());
  await pruneLogArchive(home, now());
  const file = logFilePath(home);
  mkdirSync(join(home, 'logs'), { recursive: true });
  writeFileSync(file, '');
  let warned = false;
  const write = (line: string, level = ''): void => {
    const text = `${now().toISOString()} ${level}${line}\n`;
    try {
      appendFileSync(file, text);
    } catch (err) {
      if (!warned) {
        warned = true;
        process.stderr.write(`log file not writable: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      process.stderr.write(text);
    }
  };
  return { info: (line) => write(line), error: (line) => write(line, `${ERROR_MARK} `) };
}

/** Writes uncaught errors and unhandled rejections to the log, without changing Node's crash handling. */
export function logCrashes(logger: Logger): () => void {
  const listener = (err: unknown): void => {
    logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  };
  process.on('uncaughtExceptionMonitor', listener);
  return () => {
    process.off('uncaughtExceptionMonitor', listener);
  };
}

let current: Logger | undefined;

export function setProcessLog(logger: Logger | undefined): void {
  current = logger;
}

/** The logger set with `setProcessLog`, else one that writes to `console.error`. */
export function processLog(): Logger {
  return current ?? { info: (line) => console.error(line), error: (line) => console.error(line) };
}
