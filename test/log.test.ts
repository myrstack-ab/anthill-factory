import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { logArchiveDir, logCrashes, logFilePath, openFactoryLog, processLog, pruneLogArchive } from '../src/log.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

const REPO_ROOT = join(import.meta.dirname, '..');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const NOW = new Date('2026-12-21T22:03:43.289Z');
const DAY = 24 * 60 * 60 * 1000;
const stampName = (ms: number): string => `factory-${new Date(ms).toISOString().replace(/[:.]/g, '-')}.log`;

describe('log file', () => {
  let home: string;
  beforeEach(async () => {
    home = await makeTmpDir('log');
  });
  afterEach(async () => {
    await removeTmpDir(home);
  });

  it('appends info lines unchanged and error lines with an ERROR marker, in order, without console output', async () => {
    const seen: unknown[] = [];
    const { log: l, error: e } = console;
    console.log = (...a: unknown[]) => void seen.push(a);
    console.error = (...a: unknown[]) => void seen.push(a);
    try {
      const log = await openFactoryLog(home, { now: () => NOW });
      log.info('mention C1/1 hello');
      log.error('task run failed: x');
    } finally {
      console.log = l;
      console.error = e;
    }
    assert.deepEqual(seen, []);
    assert.equal(logFilePath(home), join(home, 'logs', 'factory.log'));
    assert.equal(await readFile(logFilePath(home), 'utf8'), `${NOW.toISOString()} mention C1/1 hello\n${NOW.toISOString()} ERROR task run failed: x\n`);
  });

  it('moves the existing log into the archive with a timestamp and begins a fresh one', async () => {
    await mkdir(join(home, 'logs'), { recursive: true });
    await writeFile(logFilePath(home), 'old\n');
    await openFactoryLog(home, { now: () => NOW });
    const archived = join(logArchiveDir(home), 'factory-2026-12-21T22-03-43-289Z.log');
    assert.equal(await readFile(archived, 'utf8'), 'old\n');
    assert.equal(await readFile(logFilePath(home), 'utf8'), '');
    const log = await openFactoryLog(home, { now: () => NOW });
    log.info('x');
    await writeFile(logFilePath(home), 'second\n');
    await openFactoryLog(home, { now: () => NOW });
    assert.equal(await readFile(join(logArchiveDir(home), 'factory-2026-12-21T22-03-43-289Z-3.log'), 'utf8'), 'second\n');
  });

  it('archives nothing when there was no log', async () => {
    await openFactoryLog(home, { now: () => NOW });
    assert.deepEqual(await readdir(logArchiveDir(home)), []);
  });

  it('deletes archives older than 7 days and keeps the rest', async () => {
    await mkdir(logArchiveDir(home), { recursive: true });
    const old = stampName(NOW.getTime() - 8 * DAY);
    const edge = stampName(NOW.getTime() - 7 * DAY);
    const fresh = stampName(NOW.getTime() - DAY);
    for (const n of [old, edge, fresh, 'notes.txt']) await writeFile(join(logArchiveDir(home), n), 'x');
    assert.deepEqual(await pruneLogArchive(home, NOW), [old]);
    await openFactoryLog(home, { now: () => NOW });
    assert.deepEqual((await readdir(logArchiveDir(home))).sort(), [edge, fresh, 'notes.txt'].sort());
  });

  it('processLog falls back to console.error', () => {
    const seen: unknown[] = [];
    const e = console.error;
    console.error = (...a: unknown[]) => void seen.push(a);
    try {
      processLog().error('plain');
    } finally {
      console.error = e;
    }
    assert.deepEqual(seen, [['plain']]);
  });

  for (const [label, body, text] of [
    ['uncaught error', "throw new Error('boom');", 'Error: boom'],
    ['unhandled rejection', "Promise.reject(new Error('boom-rejected'));", 'boom-rejected'],
  ] as const) {
    it(`logs a crash (${label}) and still exits 1`, async () => {
      const script = join(home, 'crash.mts');
      const mod = pathToFileURL(join(REPO_ROOT, 'src', 'log.ts')).href;
      await writeFile(script, `import { openFactoryLog, logCrashes } from '${mod}';\nconst log = await openFactoryLog(${JSON.stringify(home)});\nlogCrashes(log);\n${body}\n`);
      const res = spawnSync(process.execPath, ['--import', TSX_LOADER, script], { encoding: 'utf8' });
      assert.equal(res.status, 1);
      assert.match(res.stderr, new RegExp(text));
      assert.ok(existsSync(logFilePath(home)));
      const file = await readFile(logFilePath(home), 'utf8');
      assert.match(file, new RegExp(text));
      assert.match(file, /at /);
    });
  }
});
