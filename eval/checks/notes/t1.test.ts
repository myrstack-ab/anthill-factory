import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeWith } from './worktree.ts';

test('listNotes with limit: 0 returns every note (0 means no limit)', async () => {
  const { notes, store, ids } = await storeWith(['one', 'two', 'three', 'four']);
  const listed = notes.listNotes(store, { limit: 0 });
  assert.deepEqual(
    listed.map((n) => n.id),
    [...ids].reverse(),
    'limit: 0 must list all notes, newest first, like no limit at all',
  );
  assert.equal(notes.listNotes(store, { limit: 2 }).length, 2);
});
