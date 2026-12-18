import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { main, parseArgs, UsageError } from '../src/cli.ts';

const dir = mkdtempSync(join(tmpdir(), 'notes-cli-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the CLI over a notes file in the temp dir; returns the exit code and the output lines. */
function run(file: string, ...argv: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  let t = Date.parse('2026-01-01T00:00:00Z');
  const clock = () => (t += 60_000);
  const code = main(['--file', join(dir, file), ...argv], {}, (l) => out.push(l), (l) => err.push(l), clock);
  return { code, out, err };
}

describe('cli', () => {
  it('parses options and positionals', () => {
    assert.deepEqual(parseArgs(['a', '--body', 'x', '--tags=t', 'b'], ['body', 'tags']), {
      positionals: ['a', 'b'],
      options: { body: 'x', tags: 't' },
    });
    assert.deepEqual(parseArgs(['--', '--body'], ['body']).positionals, ['--body']);
    assert.throws(() => parseArgs(['--nope', '1'], ['body']), UsageError);
    assert.throws(() => parseArgs(['--body'], ['body']), /needs a value/);
  });

  it('adds, lists, shows, tags and removes', () => {
    assert.deepEqual(run('a.json', 'add', 'Buy', 'milk', '--tags', 'home').out, ['added n1: Buy milk']);
    run('a.json', 'add', 'Call Bob', '--body', 'about the report');
    const list = run('a.json', 'list').out[0]!.split('\n');
    assert.equal(list.length, 3);
    assert.match(list[1]!, /^n2 /);
    assert.match(list[2]!, /^n1 .*#home$/);
    assert.match(run('a.json', 'show', 'n2').out[0]!, /^Call Bob \(n2\)\n/);
    assert.deepEqual(run('a.json', 'tag', 'n2', '+work', '-nothing').out, ['n2: #work']);
    assert.equal(run('a.json', 'tags').out[0], '#home  1\n#work  1');
    assert.deepEqual(run('a.json', 'remove', 'n1').out, ['removed n1: Buy milk']);
    assert.equal(run('a.json', 'list').out[0]!.split('\n').length, 2);
  });

  it('exits 1 for a refused request and 2 for a bad command line', () => {
    const missing = run('b.json', 'show', 'n7');
    assert.equal(missing.code, 1);
    assert.deepEqual(missing.err, ['no note with id n7']);
    assert.equal(run('b.json', 'frobnicate').code, 2);
    assert.equal(run('b.json', 'list', 'extra').code, 2);
    assert.equal(run('b.json', 'tag', 'n1', 'work').code, 2);
    assert.equal(run('b.json').code, 2);
  });
});
