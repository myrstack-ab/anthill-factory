import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatNote, formatTable, formatTagCounts, relativeAge, shortDate, truncate } from '../src/format.ts';
import { parseTagList } from '../src/tags.ts';
import type { Note } from '../src/types.ts';

const NOTE: Note = {
  id: 'n12',
  title: 'A title that is quite a bit longer than forty characters in total',
  body: 'line one\nline two\n',
  tags: ['work', 'later'],
  created: '2026-01-01T09:30:00.000Z',
  updated: '2026-01-02T10:00:00.000Z',
};

describe('format', () => {
  it('cuts and dates', () => {
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.equal(truncate('abc', 4), 'abc');
    assert.equal(shortDate(NOTE.created), '2026-01-01 09:30');
    const now = Date.parse('2026-01-03T10:00:00Z');
    assert.equal(relativeAge('2026-01-03T09:59:30Z', now), 'just now');
    assert.equal(relativeAge('2026-01-03T09:00:00Z', now), '1h ago');
    assert.equal(relativeAge('2026-01-01T10:00:00Z', now), '2d ago');
  });

  it('renders a table with a header and cut titles', () => {
    const table = formatTable([NOTE, { ...NOTE, id: 'n3', title: 'short', tags: [] }]);
    const lines = table.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, /^ID\s+CREATED\s+TITLE\s+TAGS$/);
    assert.match(lines[1]!, /^n12 {2}2026-01-01 09:30 {2}A title that is quite a bit longer than… {2}#work #later$/);
    assert.match(lines[2]!, /^n3 {3}2026-01-01 09:30 {2}short$/);
    assert.equal(formatTable([]), 'No notes.');
  });

  it('renders one note in full', () => {
    const text = formatNote(NOTE, Date.parse('2026-01-03T10:00:00Z'));
    assert.deepEqual(text.split('\n'), [
      `${NOTE.title} (n12)`,
      'created 2026-01-01 09:30 (2d ago)',
      'updated 2026-01-02 10:00 (1d ago)',
      'tags    #work #later',
      '',
      'line one',
      'line two',
    ]);
  });

  it('renders tag counts and parses tag lists', () => {
    assert.equal(formatTagCounts([{ tag: 'a', count: 2 }, { tag: 'bcd', count: 1 }]), '#a    2\n#bcd  1');
    assert.equal(formatTagCounts([]), 'No tags.');
    assert.deepEqual(parseTagList(' #A, b,,a '), ['a', 'b']);
    assert.throws(() => parseTagList('no spaces'), /may hold only/);
  });
});
