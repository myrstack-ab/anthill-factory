import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addNote, editNote, getNote, listNotes, notesTagged, removeNote, searchNotes, tagCounts, tagNote } from '../src/notes.ts';
import { createMemoryStore } from '../src/store.ts';
import { NotesError } from '../src/types.ts';

/** A clock that starts at 2026-01-01T00:00:00Z and moves one minute per call. */
function steppingClock(): () => number {
  let t = Date.parse('2026-01-01T00:00:00Z');
  return () => {
    const now = t;
    t += 60_000;
    return now;
  };
}

describe('notes', () => {
  it('adds a note with normalised tags and fresh times', () => {
    const store = createMemoryStore();
    const note = addNote(store, { title: '  Groceries ', body: 'milk', tags: ['#Home', 'home', 'errands'] }, steppingClock());
    assert.equal(note.id, 'n1');
    assert.equal(note.title, 'Groceries');
    assert.deepEqual(note.tags, ['home', 'errands']);
    assert.equal(note.created, '2026-01-01T00:00:00.000Z');
    assert.equal(note.updated, note.created);
    assert.deepEqual(getNote(store, 'n1'), note);
  });

  it('refuses an empty title and an unknown id', () => {
    const store = createMemoryStore();
    assert.throws(() => addNote(store, { title: '   ' }), NotesError);
    assert.throws(() => getNote(store, 'n9'), /no note with id n9/);
    assert.throws(() => removeNote(store, 'n9'), NotesError);
  });

  it('lists newest first', () => {
    const store = createMemoryStore();
    const clock = steppingClock();
    addNote(store, { title: 'first' }, clock);
    addNote(store, { title: 'second' }, clock);
    addNote(store, { title: 'third' }, clock);
    assert.deepEqual(listNotes(store).map((n) => n.title), ['third', 'second', 'first']);
  });

  it('keeps the later-added note first when creation times are equal', () => {
    const store = createMemoryStore();
    const clock = () => Date.parse('2026-01-01T00:00:00Z');
    addNote(store, { title: 'a' }, clock);
    addNote(store, { title: 'b' }, clock);
    assert.deepEqual(listNotes(store).map((n) => n.title), ['b', 'a']);
  });

  it('tags and untags, touching `updated` only on a change', () => {
    const store = createMemoryStore();
    const clock = steppingClock();
    const note = addNote(store, { title: 'x', tags: ['a'] }, clock);
    const tagged = tagNote(store, note.id, ['b'], ['a'], clock);
    assert.deepEqual(tagged.tags, ['b']);
    assert.notEqual(tagged.updated, note.updated);
    const same = tagNote(store, note.id, ['b'], [], clock);
    assert.equal(same.updated, tagged.updated);
  });

  it('edits, removes, filters by tag and searches', () => {
    const store = createMemoryStore();
    const clock = steppingClock();
    addNote(store, { title: 'Call Bob', tags: ['work'] }, clock);
    addNote(store, { title: 'Buy milk', body: 'and BREAD', tags: ['home'] }, clock);
    editNote(store, 'n1', { body: 'about the report' }, clock);
    assert.deepEqual(notesTagged(store, '#WORK').map((n) => n.id), ['n1']);
    assert.deepEqual(searchNotes(store, 'bread').map((n) => n.id), ['n2']);
    assert.deepEqual(searchNotes(store, 'REPORT').map((n) => n.id), ['n1']);
    assert.deepEqual(tagCounts(store), [
      { tag: 'home', count: 1 },
      { tag: 'work', count: 1 },
    ]);
    removeNote(store, 'n1');
    assert.deepEqual(listNotes(store).map((n) => n.id), ['n2']);
  });
});
