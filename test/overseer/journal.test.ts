import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openJournal, overseerJournalPath, truncateJournal } from '../../src/overseer/journal.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const NOW = new Date('2026-12-22T10:00:00.000Z');

describe('the overseer journal (FAC-47)', () => {
  let home: string;
  beforeEach(async () => {
    home = await makeTmpDir('journal');
  });
  afterEach(async () => {
    await removeTmpDir(home);
  });
  const open = (limit = 10_000, summarize: (t: string, l: number) => Promise<string | undefined> = async () => undefined) => openJournal(home, { limit, summarize, now: () => NOW, log: () => {} });

  it('a missing file reads as empty; append writes dated lines that a reopened journal reads back', async () => {
    const first = open();
    assert.equal(await first.read(), '');
    await first.append('FAC-1 aborted: tests flaky');
    await first.append('FAC-2 stopped: other project');
    const reopened = open();
    assert.equal(await reopened.read(), `- ${NOW.toISOString()} FAC-1 aborted: tests flaky\n- ${NOW.toISOString()} FAC-2 stopped: other project\n`);
    assert.equal(await readFile(overseerJournalPath(home), 'utf8'), await reopened.read());
  });

  it('writes are atomic: no temporary file stays, and concurrent appends all land', async () => {
    const journal = open();
    await Promise.all(['a', 'b', 'c', 'd'].map((x) => journal.append(x)));
    assert.deepEqual(await readdir(dirname(overseerJournalPath(home))), ['journal.md']);
    assert.equal((await journal.read()).trim().split('\n').length, 4);
  });

  it('replace rewrites the journal', async () => {
    const journal = open();
    await journal.append('old');
    await journal.replace('- new theme');
    assert.equal(await journal.read(), '- new theme\n');
  });

  it('past the limit it is summarized and the summary is stored', async () => {
    const calls: { text: string; limit: number }[] = [];
    const journal = open(200, async (text, limit) => {
      calls.push({ text, limit });
      return '- summary of themes';
    });
    for (let i = 0; i < 6; i++) await journal.append(`incident number ${i} with some words to fill the line`);
    assert.ok(calls.length >= 1);
    assert.equal(at(calls, 0).limit, 200);
    assert.ok(at(calls, 0).text.length > 200);
    assert.ok((await journal.read()).includes('- summary of themes'));
    assert.ok((await journal.read()).length <= 200);
  });

  it('an over-long summary, or a failed one, is cut to the limit, dropping the oldest lines first', async () => {
    for (const summarize of [async (): Promise<string | undefined> => undefined, async (): Promise<string | undefined> => { throw new Error('no haiku'); }]) {
      const j = openJournal(await makeTmpDir('journal-cut'), { limit: 150, summarize, now: () => NOW, log: () => {} });
      for (let i = 0; i < 8; i++) await j.append(`entry ${i} padding padding padding`);
      const text = await j.read();
      assert.ok(text.length <= 150, String(text.length));
      assert.ok(text.includes('entry 7'));
      assert.ok(!text.includes('entry 0'));
    }
    const long = open(100, async () => `- ${'x'.repeat(500)}`);
    await long.append('anything long enough '.repeat(10));
    assert.ok((await long.read()).length <= 100);
  });

  it('truncateJournal cuts a single over-long line to its tail', () => {
    assert.equal(truncateJournal('abcdefghij', 4), 'ghij');
    assert.equal(truncateJournal('one\ntwo\nthree', 9), 'two\nthree');
  });
});

function at<T>(list: T[], i: number): T {
  const v = list[i];
  assert.ok(v !== undefined);
  return v;
}
