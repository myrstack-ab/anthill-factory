import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeWith } from './worktree.ts';

test("listNotes with sort: 'title' is case-insensitive and keeps newest first among equal titles", async () => {
  // Added oldest first: banana, Apple, apple, cherry, Banana.
  const { notes, store, ids } = await storeWith(['banana', 'Apple', 'apple', 'cherry', 'Banana']);
  const [banana, Apple, apple, cherry, Banana] = ids;
  const listed = notes.listNotes(store, { sort: 'title' }).map((n) => `${n.title} (${n.id})`);
  const expected = [
    `apple (${apple})`,
    `Apple (${Apple})`,
    `Banana (${Banana})`,
    `banana (${banana})`,
    `cherry (${cherry})`,
  ];
  assert.deepEqual(listed, expected, 'titles compare ignoring case; notes whose titles are equal ignoring case stay newest first');
});
