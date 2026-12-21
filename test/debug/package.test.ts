import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Channel, ThreadMessage } from '../../src/channel/channel.js';
import { buildDebugPackage, threadFromLink } from '../../src/debug/package.js';
import { factoryCommit } from '../../src/runs/factory-commit.js';
import { makeFixture } from '../fixture.js';
import type { Fixture } from '../fixture.js';

let fx: Fixture;
const THREAD = { channel: 'C1', threadTs: '1700000000.000100' };
const MESSAGES: ThreadMessage[] = [
  { ts: '1700000000.000100', user: 'U1', text: 'MSG-ONE please do it' },
  { ts: '1700000001.000100', user: 'BOT', text: 'MSG-TWO filed', factory: true },
  { ts: '1700000002.000100', user: 'U1', text: 'MSG-THREE wrong!' },
];
const readOptions: unknown[] = [];
const channel = {
  readThread: async (_thread: unknown, options?: { includeOwn?: boolean }) => {
    readOptions.push(options);
    return MESSAGES;
  },
} as unknown as Channel;

const SOURCES: Record<string, string> = {
  'runs/FAC-1/1/judge.json': '{"j":1}',
  'runs/FAC-1/1/agent-judge.jsonl': 'TRANSCRIPT-1\n',
  'runs/FAC-1/1/factory.json': '{"commit":"abc123"}',
  'runs/FAC-1/2/report.md': 'REPORT-2',
  'work/FAC-1/brief.md': 'BRIEF',
  'runs/FAC-2/1/judge.json': '{"j":2}',
  'runs/threads/1700000000.000100/thread.json': '{}',
  'runs/threads/1700000001.000100/controller.json': 'LATER-MENTION',
  'runs/FAC-3/1/judge.json': 'OTHER-THREAD',
  'runs/threads/1800000000.000100/controller.json': 'OTHER-THREAD-RUN',
  'runs/threads/1700000002.000100/factory.json': '{"commit":"self"}',
};
/** The debugging run's own directory: never in the package. */
const SELF = 'runs/threads/1700000002.000100';
const OUTSIDE = (path: string) => path.includes('FAC-3') || path.includes('1800000000') || path.startsWith(SELF);

before(async () => {
  fx = await makeFixture('debug-package');
  for (const [path, content] of Object.entries(SOURCES)) {
    const file = join(fx.home, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, content);
  }
  const mk = (n: number, thread: string) =>
    fx.tasks.create({ title: `T${n}`, type: 'tweak', project: 'fake', source: `slack:C1/${thread}/${thread}`, description: 'd' });
  await mk(1, THREAD.threadTs);
  await mk(2, THREAD.threadTs);
  await mk(3, '1800000000.000100');
  await mk(4, THREAD.threadTs);
});
after(async () => {
  await fx.cleanup();
});

describe('threadFromLink', () => {
  it('reads a p-link and a thread_ts query', () => {
    assert.deepEqual(threadFromLink('see https://x.slack.com/archives/C0CSXFQ7BPG/p1797643295774859 ok'), { channel: 'C0CSXFQ7BPG', threadTs: '1797643295.774859' });
    assert.deepEqual(
      threadFromLink('https://x.slack.com/archives/C0CSXFQ7BPG/p1797643295774859?thread_ts=1797641453.912279&cid=C0CSXFQ7BPG'),
      { channel: 'C0CSXFQ7BPG', threadTs: '1797641453.912279' },
    );
    assert.equal(threadFromLink('no link here'), undefined);
  });
});

describe('buildDebugPackage (docs/specs/factory-debug.md §4.3)', () => {
  it('holds the request, every message, every data file of the thread and its thread runs, and the commits; never its own run', async () => {
    const out = join(fx.root, 'pkg');
    const pkg = await buildDebugPackage({
      home: fx.home,
      tasks: fx.tasks,
      channel,
      target: THREAD,
      request: { text: 'REQUEST-TEXT what went wrong' },
      skipRun: SELF,
      out,
      current: 'cur456',
    });
    for (const [path, content] of Object.entries(SOURCES)) {
      if (OUTSIDE(path)) {
        assert.equal(pkg.files.includes(`data/${path}`), false, path);
        continue;
      }
      assert.ok(pkg.files.includes(`data/${path}`), path);
      assert.equal(await readFile(join(out, 'data', path), 'utf8'), content);
    }
    for (const id of ['FAC-1', 'FAC-2', 'FAC-4']) assert.ok(pkg.files.includes(`data/tasks/${id}.md`), id);
    assert.equal(pkg.files.includes('data/tasks/FAC-3.md'), false);

    assert.equal(await readFile(join(out, 'request.md'), 'utf8'), 'REQUEST-TEXT what went wrong\n');
    const thread = JSON.parse(await readFile(join(out, 'thread.json'), 'utf8')) as { messages: ThreadMessage[] };
    assert.deepEqual(thread.messages, MESSAGES);
    const md = await readFile(join(out, 'thread.md'), 'utf8');
    for (const m of MESSAGES) assert.ok(md.includes(m.text) && md.includes(m.ts), m.ts);
    assert.deepEqual(readOptions, [{ includeOwn: true }]);
    assert.match(md, /1700000001\.000100 BOT \[factory post\]: MSG-TWO/);
    assert.equal(md.split('[factory post]').length, 2, 'only the factory message is marked');
    assert.ok(pkg.files.includes('data/runs/threads/1700000001.000100/controller.json'), 'thread run found by a factory post ts');

    const readme = await readFile(join(out, 'README.md'), 'utf8');
    assert.match(readme, /FAC-1\/1: factory commit abc123/);
    assert.match(readme, /FAC-1\/2: factory commit unknown — not recorded for this run/);
    assert.match(readme, /current commit: cur456/);
    assert.match(readme, /3 message\(s\)/);
    const commits = JSON.parse(await readFile(join(out, 'commits.json'), 'utf8')) as { current: string; runs: { run: string; commit: string | null }[] };
    assert.equal(commits.current, 'cur456');
    assert.deepEqual(commits.runs.find((r) => r.run === 'FAC-1/1'), { run: 'FAC-1/1', commit: 'abc123' });
    assert.deepEqual(commits.runs.find((r) => r.run === 'FAC-1/2'), { run: 'FAC-1/2', commit: null });
    assert.ok(commits.runs.some((r) => r.run === 'threads/1700000000.000100'));
    assert.ok(commits.runs.some((r) => r.run === 'threads/1700000001.000100'));
    assert.equal(commits.runs.some((r) => r.run === 'threads/1700000002.000100' || r.run === 'threads/1800000000.000100'), false);
  });

  it('says the factory commit is unknown when there is none', async () => {
    const pkg = await buildDebugPackage({
      home: fx.home, tasks: fx.tasks, channel, target: THREAD,
      request: { text: 'd' }, out: join(fx.root, 'pkg2'), current: null,
    });
    assert.equal(pkg.current, null);
    assert.match(await readFile(join(fx.root, 'pkg2', 'README.md'), 'utf8'), /current commit: unknown/);
  });
});

describe('factoryCommit', () => {
  it('returns null outside a repository and never throws', async () => {
    assert.equal(await factoryCommit('/not/a/repo'), null);
  });
  it('returns a sha for the factory checkout', async () => {
    assert.match((await factoryCommit()) ?? '', /^[0-9a-f]{40}$/);
  });
});
