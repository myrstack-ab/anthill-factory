/** One note. `created` and `updated` are ISO 8601 UTC timestamps. */
export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  created: string;
  updated: string;
}

/** What `addNote` needs; the rest is filled in. */
export interface NewNote {
  title: string;
  body?: string;
  tags?: string[];
}

/** The persisted shape of a notes file. */
export interface NotesFile {
  version: 1;
  /** The number the next id is made from. */
  next: number;
  notes: Note[];
}

/** A clock: the current time in epoch milliseconds. */
export type Clock = () => number;

/** Raised for a request the notes library refuses: an unknown id, an empty title, a bad tag. */
export class NotesError extends Error {
  readonly code: 'not-found' | 'invalid';

  constructor(code: 'not-found' | 'invalid', message: string) {
    super(message);
    this.name = 'NotesError';
    this.code = code;
  }
}
