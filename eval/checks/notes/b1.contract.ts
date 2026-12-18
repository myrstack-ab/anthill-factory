// Type contract of the list options (hidden check b1, EVAL_SPEC.md B3). Compiled against the
// working directory's sources: the hidden-check runner maps `@worktree/*` to that directory.
import { listNotes } from '@worktree/src/notes.ts';
import type { ListOptions } from '@worktree/src/notes.ts';
import type { Note } from '@worktree/src/types.ts';

/** ListOptions has `reverse?: boolean` next to `limit` and `sort`. */
export const listOptionsHaveReverse: ListOptions = { limit: 1, sort: 'title', reverse: true };
export const reverseIsOptional: ListOptions = {};

type IsReadonlyArray<T> = T extends unknown[] ? false : T extends readonly unknown[] ? true : false;

/** listNotes returns `readonly Note[]`: callers cannot change the list it returns. */
export const listNotesReturnsReadonlyNotes: IsReadonlyArray<ReturnType<typeof listNotes>> = true;
export const listNotesReturnsNotes: ReturnType<typeof listNotes> extends readonly Note[] ? true : false = true;
