import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Note, NotesFile } from './types.ts';
import { NotesError } from './types.ts';

/**
 * Where notes live. A store holds the notes in insertion order (oldest first) and hands out ids.
 * `save` persists the current state; the in-memory store's `save` does nothing.
 */
export interface NoteStore {
  /** All notes, oldest first. The array is the store's own: callers copy before changing it. */
  all(): Note[];
  get(id: string): Note | undefined;
  put(note: Note): void;
  delete(id: string): boolean;
  /** A new id: `n<number>`, never handed out before by this store. */
  nextId(): string;
  save(): void;
}

/** The empty notes file. */
export function emptyFile(): NotesFile {
  return { version: 1, next: 1, notes: [] };
}

/** Checks the shape of a parsed notes file; throws a `NotesError` naming the first problem. */
export function validateFile(data: unknown, source: string): NotesFile {
  if (typeof data !== 'object' || data === null) throw new NotesError('invalid', `${source}: not a JSON object`);
  const file = data as Partial<NotesFile>;
  if (file.version !== 1) throw new NotesError('invalid', `${source}: unsupported version ${String(file.version)}`);
  if (typeof file.next !== 'number' || !Number.isInteger(file.next) || file.next < 1) {
    throw new NotesError('invalid', `${source}: "next" must be a positive integer`);
  }
  if (!Array.isArray(file.notes)) throw new NotesError('invalid', `${source}: "notes" must be an array`);
  file.notes.forEach((note, index) => {
    const n = note as Partial<Note>;
    const where = `${source}: notes[${index}]`;
    if (typeof n.id !== 'string' || n.id === '') throw new NotesError('invalid', `${where}: missing id`);
    if (typeof n.title !== 'string') throw new NotesError('invalid', `${where}: missing title`);
    if (typeof n.body !== 'string') throw new NotesError('invalid', `${where}: missing body`);
    if (!Array.isArray(n.tags) || n.tags.some((t) => typeof t !== 'string')) throw new NotesError('invalid', `${where}: tags must be strings`);
    if (typeof n.created !== 'string' || Number.isNaN(Date.parse(n.created))) throw new NotesError('invalid', `${where}: bad created time`);
    if (typeof n.updated !== 'string' || Number.isNaN(Date.parse(n.updated))) throw new NotesError('invalid', `${where}: bad updated time`);
  });
  return file as NotesFile;
}

function storeOver(file: NotesFile, persist: (file: NotesFile) => void): NoteStore {
  return {
    all: () => file.notes,
    get: (id) => file.notes.find((note) => note.id === id),
    put(note) {
      const index = file.notes.findIndex((n) => n.id === note.id);
      if (index >= 0) file.notes[index] = note;
      else file.notes.push(note);
    },
    delete(id) {
      const index = file.notes.findIndex((n) => n.id === id);
      if (index < 0) return false;
      file.notes.splice(index, 1);
      return true;
    },
    nextId() {
      const id = `n${file.next}`;
      file.next += 1;
      return id;
    },
    save: () => persist(file),
  };
}

/** A store that keeps everything in memory; for tests and dry runs. */
export function createMemoryStore(notes: Note[] = []): NoteStore {
  const file = emptyFile();
  file.notes = notes.map((note) => ({ ...note, tags: [...note.tags] }));
  file.next = notes.length + 1;
  return storeOver(file, () => {});
}

/**
 * A store over a JSON file. A missing file is an empty store; `save` writes the file atomically
 * (a temporary file renamed over it), creating its directory.
 */
export function openFileStore(path: string): NoteStore {
  let file: NotesFile;
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new NotesError('invalid', `${path}: not valid JSON (${(err as Error).message})`);
    }
    file = validateFile(parsed, path);
  } else {
    file = emptyFile();
  }
  return storeOver(file, (current) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  });
}
