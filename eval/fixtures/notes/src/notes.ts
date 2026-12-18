import type { NoteStore } from './store.ts';
import { mergeTags, normaliseTag } from './tags.ts';
import type { Clock, NewNote, Note } from './types.ts';
import { NotesError } from './types.ts';

/** The longest title accepted. */
export const MAX_TITLE_LENGTH = 120;

function iso(clock: Clock): string {
  return new Date(clock()).toISOString();
}

function checkTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === '') throw new NotesError('invalid', 'a note needs a title');
  if (trimmed.length > MAX_TITLE_LENGTH) throw new NotesError('invalid', `a title is at most ${MAX_TITLE_LENGTH} characters`);
  return trimmed;
}

/** Adds a note and saves the store; returns the note. */
export function addNote(store: NoteStore, input: NewNote, clock: Clock = Date.now): Note {
  const now = iso(clock);
  const note: Note = {
    id: store.nextId(),
    title: checkTitle(input.title),
    body: input.body ?? '',
    tags: mergeTags([], (input.tags ?? []).map(normaliseTag)),
    created: now,
    updated: now,
  };
  store.put(note);
  store.save();
  return note;
}

/** The note with this id; throws a `NotesError` (`not-found`) when there is none. */
export function getNote(store: NoteStore, id: string): Note {
  const note = store.get(id.trim());
  if (note === undefined) throw new NotesError('not-found', `no note with id ${id}`);
  return note;
}

/** Removes a note and saves the store; returns the removed note. */
export function removeNote(store: NoteStore, id: string): Note {
  const note = getNote(store, id);
  store.delete(note.id);
  store.save();
  return note;
}

/** Adds and removes tags of a note, saves the store and returns the updated note. */
export function tagNote(store: NoteStore, id: string, add: readonly string[], remove: readonly string[] = [], clock: Clock = Date.now): Note {
  const note = getNote(store, id);
  const tags = mergeTags(note.tags, add.map(normaliseTag), remove.map(normaliseTag));
  const changed = tags.length !== note.tags.length || tags.some((tag, i) => tag !== note.tags[i]);
  const updated: Note = changed ? { ...note, tags, updated: iso(clock) } : note;
  store.put(updated);
  store.save();
  return updated;
}

/** Changes a note's title and/or body, saves the store and returns the updated note. */
export function editNote(store: NoteStore, id: string, changes: { title?: string; body?: string }, clock: Clock = Date.now): Note {
  const note = getNote(store, id);
  const updated: Note = {
    ...note,
    ...(changes.title !== undefined ? { title: checkTitle(changes.title) } : {}),
    ...(changes.body !== undefined ? { body: changes.body } : {}),
    updated: iso(clock),
  };
  store.put(updated);
  store.save();
  return updated;
}

/** Newest first by creation time; equal times keep the later-added note first. */
function newestFirst(notes: readonly Note[]): Note[] {
  return notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => Date.parse(b.note.created) - Date.parse(a.note.created) || b.index - a.index)
    .map((entry) => entry.note);
}

/** Every note, newest first. */
export function listNotes(store: NoteStore): Note[] {
  return newestFirst(store.all());
}

/** The notes carrying a tag, newest first. */
export function notesTagged(store: NoteStore, tag: string): Note[] {
  const wanted = normaliseTag(tag);
  return listNotes(store).filter((note) => note.tags.includes(wanted));
}

/** The notes whose title or body contains `text` (case-insensitive), newest first. */
export function searchNotes(store: NoteStore, text: string): Note[] {
  const needle = text.trim().toLowerCase();
  if (needle === '') return listNotes(store);
  return listNotes(store).filter((note) => note.title.toLowerCase().includes(needle) || note.body.toLowerCase().includes(needle));
}

/** Each tag in use with its note count, most used first, then by name. */
export function tagCounts(store: NoteStore): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const note of store.all()) {
    for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
