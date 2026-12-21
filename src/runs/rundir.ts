import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StepResult } from '../types.js';

export interface TimelineEntry {
  step: string;
  result: StepResult;
  /** UTC ISO timestamp. */
  startedAt: string;
  ms: number;
}

/** One run's directory: step artifacts `<name>.json`, `agent-<step>.jsonl`, `report.md`, `run.json`. */
export interface RunDir {
  /** Absolute path of the directory. */
  path: string;
  /** `<path>/report.md` */
  reportPath: string;
  /** Writes the artifact `<name>.json`. */
  write(name: string, data: unknown): Promise<void>;
  /** Reads the artifact `<name>.json`; throws when it does not exist. */
  read<T = unknown>(name: string): Promise<T>;
  has(name: string): Promise<boolean>;
  /** `<path>/agent-<step>.jsonl` */
  transcriptPath(step: string): string;
  /** Appends one entry to the timeline and rewrites `run.json`. */
  appendTimeline(entry: TimelineEntry): Promise<void>;
  /** The timeline in `run.json`; empty when no step has run. */
  timeline(): Promise<TimelineEntry[]>;
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Opens (creating it when needed) the run directory at `path`. */
export async function openRunDir(path: string): Promise<RunDir> {
  await mkdir(path, { recursive: true });
  const artifact = (name: string): string => join(path, `${name}.json`);
  const runJson = join(path, 'run.json');

  const timeline = async (): Promise<TimelineEntry[]> => {
    try {
      return JSON.parse(await readFile(runJson, 'utf8')) as TimelineEntry[];
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  };

  return {
    path,
    reportPath: join(path, 'report.md'),
    async write(name, data) {
      await writeAtomic(artifact(name), `${JSON.stringify(data, null, 2)}\n`);
    },
    async read<T = unknown>(name: string): Promise<T> {
      try {
        return JSON.parse(await readFile(artifact(name), 'utf8')) as T;
      } catch (err) {
        if (isMissing(err)) throw new Error(`run artifact not found: ${name} (${artifact(name)})`);
        throw err;
      }
    },
    async has(name) {
      try {
        await readFile(artifact(name));
        return true;
      } catch (err) {
        if (isMissing(err)) return false;
        throw err;
      }
    },
    transcriptPath: (step) => join(path, `agent-${step}.jsonl`),
    async appendTimeline(entry) {
      const entries = await timeline();
      entries.push(entry);
      await writeAtomic(runJson, `${JSON.stringify(entries, null, 2)}\n`);
    },
    timeline,
  };
}

/** Creates the next run directory of a task: `<home>/runs/<ID>/<n>/`, n = 1, 2, … */
export async function createTaskRunDir(home: string, taskId: string): Promise<RunDir & { n: number }> {
  const base = join(home, 'runs', taskId);
  await mkdir(base, { recursive: true });
  const taken = (await readdir(base)).filter((name) => /^\d+$/.test(name)).map(Number);
  const n = Math.max(0, ...taken) + 1;
  return { ...(await openRunDir(join(base, String(n)))), n };
}

/** Opens the run directory of an interactive session: `<home>/runs/sessions/<channel>-<threadTs>/`. */
export function createSessionRunDir(home: string, thread: { channel: string; threadTs: string }): Promise<RunDir> {
  return openRunDir(join(home, 'runs', 'sessions', `${thread.channel}-${thread.threadTs}`));
}

/** Opens the run directory of a thread-pipeline run: `<home>/runs/threads/<ts>/`. */
export function createThreadRunDir(home: string, ts: string): Promise<RunDir> {
  return openRunDir(join(home, 'runs', 'threads', ts));
}

/** Opens the run directory of the overseer (FAC-47): `<home>/runs/overseer/`. */
export function createOverseerRunDir(home: string): Promise<RunDir> {
  return openRunDir(join(home, 'runs', 'overseer'));
}
