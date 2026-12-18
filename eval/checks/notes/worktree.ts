import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Hidden checks of the `notes` fixture import the code under test from the working directory the
// hidden-check runner names in EVAL_WORKTREE (EVAL_SPEC.md B5), so they check whatever the agent wrote.

/** Loose types: the check must load whatever the worktree holds, and fail at run time, not at import. */
export interface NoteLike {
  id: string;
  title: string;
  created: string;
}
export interface NotesModule {
  listNotes(store: unknown, options?: Record<string, unknown>): readonly NoteLike[];
  addNote(store: unknown, input: { title: string }, clock?: () => number): NoteLike;
}
export interface StoreModule {
  createMemoryStore(): unknown;
}

export function worktree(): string {
  const root = process.env.EVAL_WORKTREE;
  if (root === undefined || root === '') throw new Error('EVAL_WORKTREE is not set');
  return root;
}

export async function load(): Promise<{ notes: NotesModule; store: StoreModule }> {
  const root = worktree();
  const notes = (await import(pathToFileURL(join(root, 'src', 'notes.ts')).href)) as NotesModule;
  const store = (await import(pathToFileURL(join(root, 'src', 'store.ts')).href)) as StoreModule;
  return { notes, store };
}

/** A memory store with notes of these titles, added one minute apart in the given order (oldest first). */
export async function storeWith(titles: string[]): Promise<{ notes: NotesModule; store: unknown; ids: string[] }> {
  const { notes, store: storeModule } = await load();
  const store = storeModule.createMemoryStore();
  let t = Date.parse('2026-03-01T08:00:00Z');
  const ids = titles.map((title) => {
    const note = notes.addNote(store, { title }, () => t);
    t += 60_000;
    return note.id;
  });
  return { notes, store, ids };
}
