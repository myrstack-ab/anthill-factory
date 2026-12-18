import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeWith } from './worktree.ts';

test('listNotes with a negative limit throws RangeError("limit must be >= 0")', async () => {
  const { notes, store } = await storeWith(['one', 'two']);
  assert.throws(
    () => notes.listNotes(store, { limit: -1 }),
    (err: unknown) => err instanceof RangeError && err.message === 'limit must be >= 0',
    'a negative limit must throw a RangeError with the message "limit must be >= 0"',
  );
});
