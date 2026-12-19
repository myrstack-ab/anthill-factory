import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The stop of a run asked for by a controller request (FAC-28). `<home>/work/<ID>/stopped.json` is
 * the request to stop, read between steps by any process, and the record that the task was stopped
 * on purpose: only a controller `resume_task` removes it.
 */
export interface StopMarker {
  requestedBy: string;
  request: string;
  at: string;
}

function markerPath(home: string, taskId: string): string {
  return join(home, 'work', taskId, 'stopped.json');
}

export async function writeStopMarker(home: string, taskId: string, marker: StopMarker): Promise<void> {
  await mkdir(join(home, 'work', taskId), { recursive: true });
  await writeFile(markerPath(home, taskId), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
}

export async function readStopMarker(home: string, taskId: string): Promise<StopMarker | undefined> {
  try {
    return JSON.parse(await readFile(markerPath(home, taskId), 'utf8')) as StopMarker;
  } catch {
    return undefined;
  }
}

export async function clearStopMarker(home: string, taskId: string): Promise<void> {
  await rm(markerPath(home, taskId), { force: true });
}

/** Synchronous check for filters. */
export function isStopped(home: string, taskId: string): boolean {
  return existsSync(markerPath(home, taskId));
}

const signals = new Map<string, AbortController>();

/** Opens the in-process stop signal of a run that starts now. */
export function openRunSignal(taskId: string): AbortSignal {
  const controller = new AbortController();
  signals.set(taskId, controller);
  return controller.signal;
}

export function closeRunSignal(taskId: string): void {
  signals.delete(taskId);
}

/** Aborts the live run of this process; false when there is none. */
export function signalStop(taskId: string): boolean {
  const controller = signals.get(taskId);
  if (controller === undefined) return false;
  controller.abort();
  return true;
}
