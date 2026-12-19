import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * A task's work directory `<home>/work/<ID>/` (FACTORY_SPEC §6): it persists across runs and carries
 * what one run produced to later steps and later runs. Results live in named **slots**.
 */

export const SLOT_NAMES = ['context', 'brief', 'spec', 'sketches', 'signoff-plan', 'signoff-sketches', 'intent', 'signoff-intent'] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

/** The slots a person may fill by attaching a document (`factory attach`). */
export const ATTACHABLE_SLOTS: readonly SlotName[] = ['context', 'spec'];

export function isSlotName(name: string): name is SlotName {
  return (SLOT_NAMES as readonly string[]).includes(name);
}

export interface WorkDir {
  /** `<home>/work/<ID>` */
  path: string;
  /** True when `<slot>.md` exists and is non-empty, or `<slot>.attach` points at an existing file. */
  filled(slot: SlotName): Promise<boolean>;
  /** The slot file's text or the attached document's text; undefined when the slot is empty. */
  read(slot: SlotName): Promise<string | undefined>;
  /** Absolute path of the file a consumer should read: the slot file or the attached document; undefined when empty. */
  location(slot: SlotName): Promise<string | undefined>;
  /** Writes `<slot>.md`, creating the directory; throws for a slot that has an attachment. */
  write(slot: SlotName, text: string): Promise<void>;
  /**
   * Writes `<slot>.attach` holding `target` (absolute, or relative to the factory home). Throws for
   * a slot that is not attachable, a slot that has its own `<slot>.md`, or a target that is not an
   * existing file. Replaces an earlier attachment of the slot.
   */
  attach(slot: SlotName, target: string): Promise<void>;
  /**
   * Sets the slot's own file aside: renames `<slot>.md` to `<slot>.previous.md` (replacing an earlier
   * one). An attachment stays. Returns true when a file was renamed.
   */
  discard(slot: SlotName): Promise<boolean>;
}

/** Where a suspended run of a task waits (FACTORY_SPEC §4.1): `<work>/suspended.json`. */
export interface Suspended {
  /** The step that returned `suspend`; a resumed run starts there. */
  step: string;
  waitingFor: string;
  /** Slack ts of the message the step posted; absent when the step posted none. */
  postedAt?: string;
  round?: number;
}

export const SUSPENDED_FILE = 'suspended.json';

/** The work directory path of a task: `<home>/work/<ID>`. */
export function workDirPath(home: string, taskId: string): string {
  return join(home, 'work', taskId);
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, file);
}

/** The work directory of a task. Nothing is created until the first write. */
export function createWorkDir(home: string, taskId: string): WorkDir {
  const path = workDirPath(home, taskId);
  const slotFile = (slot: SlotName): string => join(path, `${slot}.md`);
  const attachFile = (slot: SlotName): string => join(path, `${slot}.attach`);
  const resolveTarget = (target: string): string => (isAbsolute(target) ? target : resolve(home, target));

  /** The attachment's resolved target, or undefined when the slot has no attachment. */
  const attachment = async (slot: SlotName): Promise<string | undefined> => {
    const pointer = (await readIfExists(attachFile(slot)))?.trim();
    return pointer === undefined || pointer === '' ? undefined : resolveTarget(pointer);
  };

  const location = async (slot: SlotName): Promise<string | undefined> => {
    const own = await readIfExists(slotFile(slot));
    const attached = await attachment(slot);
    if (own !== undefined && attached !== undefined) {
      throw new Error(`work ${taskId}: slot ${slot} has both ${slot}.md and ${slot}.attach`);
    }
    if (own !== undefined) return own.trim() === '' ? undefined : slotFile(slot);
    if (attached !== undefined) return (await isFile(attached)) ? attached : undefined;
    return undefined;
  };

  return {
    path,
    location,
    async filled(slot) {
      return (await location(slot)) !== undefined;
    },
    async read(slot) {
      const file = await location(slot);
      return file === undefined ? undefined : readFile(file, 'utf8');
    },
    async write(slot, text) {
      if ((await readIfExists(attachFile(slot))) !== undefined) {
        throw new Error(`work ${taskId}: slot ${slot} has an attachment; it cannot be written`);
      }
      await mkdir(path, { recursive: true });
      await writeAtomic(slotFile(slot), text);
    },
    async discard(slot) {
      if ((await readIfExists(slotFile(slot))) === undefined) return false;
      await rename(slotFile(slot), join(path, `${slot}.previous.md`));
      return true;
    },
    async attach(slot, target) {
      if (!ATTACHABLE_SLOTS.includes(slot)) {
        throw new Error(`slot ${slot} is not attachable (attachable: ${ATTACHABLE_SLOTS.join(', ')})`);
      }
      if ((await readIfExists(slotFile(slot))) !== undefined) {
        throw new Error(`work ${taskId}: slot ${slot} has its own file ${slotFile(slot)}; it cannot also have an attachment`);
      }
      const resolved = resolveTarget(target);
      if (!(await isFile(resolved))) throw new Error(`attachment not found: ${resolved}`);
      await mkdir(path, { recursive: true });
      await writeAtomic(attachFile(slot), `${target}\n`);
    },
  };
}

/** The task's `suspended.json`, or undefined when there is none. */
export async function readSuspended(work: WorkDir): Promise<Suspended | undefined> {
  const text = await readIfExists(join(work.path, SUSPENDED_FILE));
  return text === undefined ? undefined : (JSON.parse(text) as Suspended);
}

/** Writes the task's `suspended.json`, creating the work directory. */
export async function writeSuspended(work: WorkDir, suspended: Suspended): Promise<void> {
  await mkdir(work.path, { recursive: true });
  await writeAtomic(join(work.path, SUSPENDED_FILE), `${JSON.stringify(suspended, null, 2)}\n`);
}

/** Deletes the task's `suspended.json`; no error when there is none. */
export async function clearSuspended(work: WorkDir): Promise<void> {
  await rm(join(work.path, SUSPENDED_FILE), { force: true });
}
