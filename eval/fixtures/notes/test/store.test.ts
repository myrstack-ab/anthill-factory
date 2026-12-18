import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createMemoryStore, openFileStore, validateFile } from '../src/store.ts';
import { NotesError } from '../src/types.ts';
import type { Note } from '../src/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'notes-store-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function note(id: string, title: string): Note {
  return { id, title, body: '', tags: [], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' };
}

describe('store', () => {
  it('starts empty when the file does not exist and saves on demand', () => {
    const path = join(dir, 'sub', 'notes.json');
    const store = openFileStore(path);
    assert.deepEqual(store.all(), []);
    store.put(note(store.nextId(), 'hello'));
    store.save();
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.next, 2);
    assert.equal(saved.notes[0].title, 'hello');
    assert.deepEqual(openFileStore(path).all().map((n) => n.id), ['n1']);
  });

  it('never hands out an id twice, even after a delete', () => {
    const store = createMemoryStore();
    const a = store.nextId();
    store.put(note(a, 'a'));
    store.delete(a);
    assert.notEqual(store.nextId(), a);
  });

  it('replaces a note with the same id in place', () => {
    const store = createMemoryStore([note('n1', 'a'), note('n2', 'b')]);
    store.put(note('n1', 'A'));
    assert.deepEqual(store.all().map((n) => n.title), ['A', 'b']);
    assert.equal(store.delete('n9'), false);
  });

  it('rejects a malformed file with a message naming the problem', () => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, '{ not json', 'utf8');
    assert.throws(() => openFileStore(path), /not valid JSON/);
    assert.throws(() => validateFile({ version: 2 }, 'x'), /unsupported version 2/);
    assert.throws(() => validateFile({ version: 1, next: 1, notes: [{ id: 'n1' }] }, 'x'), NotesError);
  });
});
