import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Channel, ThreadFile, ThreadMessage } from '../../src/channel/channel.js';
import { archiveFeedbackReport, attachmentName, listFeedbackReports, readFeedbackReport, storeFeedbackReport } from '../../src/feedback/report.js';
import { makeFixture } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const C = 'C0123ABCD';
const THREAD = { channel: C, threadTs: '100.1' };
const MSG = '100.3';

function fake(messages: ThreadMessage[], opts: { download?: (f: ThreadFile) => Promise<Uint8Array> | undefined; failRead?: boolean } = {}): Channel {
  const channel = {
    async readThread() {
      if (opts.failRead === true) throw new Error('slack down');
      return messages;
    },
    async userName(id: string) {
      return id === 'U1' ? 'Ann' : id;
    },
  } as unknown as Channel;
  if (opts.download !== undefined) channel.downloadFile = async (f) => (await opts.download!(f))!;
  return channel;
}

const files: ThreadFile[] = [
  { id: 'F1', name: 'shot.png' },
  { id: 'F2', name: '../../evil.png' },
  { id: 'F3', name: '..\\x' },
];
const thread = (withFiles = files): ThreadMessage[] => [
  { ts: '100.1', user: 'U1', text: 'please do X' },
  { ts: '100.2', user: 'UBOT', text: 'on it', factory: true },
  { ts: MSG, user: 'U1', text: '<@UBOT> /feedback bad plan', files: withFiles },
];

const fixtures: Fixture[] = [];
after(async () => {
  for (const f of fixtures) await f.cleanup();
});
async function rig(label: string): Promise<Fixture> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  return fx;
}
const run = (fx: Fixture, channel: Channel) =>
  storeFeedbackReport({ home: fx.home, tasks: fx.tasks, channel, project: 'p', thread: THREAD, messageTs: MSG, user: 'U1', message: 'bad plan' });

async function snapshot(home: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(home, { recursive: true })) if (!String(entry).startsWith('feedback')) out.push(String(entry));
  return out.sort();
}

describe('feedback report (FAC-16)', () => {
  it('creates exactly one folder with the message and the whole thread', async () => {
    const fx = await rig('fb-one');
    const r = await run(fx, fake(thread([])));
    assert.deepEqual(await readdir(join(fx.home, 'feedback')), [`${C}-${MSG}`]);
    assert.equal((await readFile(join(r.dir, 'feedback.md'), 'utf8')).trim(), 'bad plan');
    const t = JSON.parse(await readFile(join(r.dir, 'thread.json'), 'utf8'));
    assert.deepEqual(t.messages.map((m: { ts: string; user: string }) => [m.ts, m.user]), [['100.1', 'U1'], ['100.2', 'UBOT'], [MSG, 'U1']]);
    assert.equal(t.messages[0].name, 'Ann');
    assert.equal(t.messages[1].factory, true);
    assert.equal(t.messages[1].text, 'on it');
    const report = JSON.parse(await readFile(join(r.dir, 'report.json'), 'utf8'));
    assert.equal(report.message, 'bad plan');
    assert.equal(report.user, 'U1');
    assert.deepEqual(report.linked.tasks, []);
  });

  it('copies the data linked to the thread and nothing of another thread', async () => {
    const fx = await rig('fb-linked');
    const mine = await fx.tasks.create({ title: 't', type: 'feature', project: 'p', source: `slack:${C}/100.1/100.1`, description: 'd' });
    const other = await fx.tasks.create({ title: 'o', type: 'feature', project: 'p', source: `slack:${C}/999.1/999.1`, description: 'd' });
    const seed = async (rel: string): Promise<void> => {
      await mkdir(join(fx.home, rel, '..'), { recursive: true });
      await writeFile(join(fx.home, rel), 'x');
    };
    for (const rel of [
      `runs/${mine.id}/1/run.json`, `work/${mine.id}/f.txt`, `runs/threads/${MSG}/run.json`,
      `sessions/${C}-100.1.json`, `runs/sessions/${C}-100.1/run.json`, `controller/${C}-100.1.json`, `runs/${other.id}/1/run.json`,
    ]) await seed(rel);
    const r = await run(fx, fake(thread([])));
    for (const rel of [
      `tasks/${mine.id}.md`, `runs/${mine.id}/1/run.json`, `work/${mine.id}/f.txt`, `runs/threads/${MSG}/run.json`,
      `sessions/${C}-100.1.json`, `runs/sessions/${C}-100.1/run.json`, `controller/${C}-100.1.json`,
    ]) assert.ok(r.files.includes(`data/${rel}`), rel);
    assert.ok(!r.files.some((f) => f.includes(other.id)));
    const report = JSON.parse(await readFile(join(r.dir, 'report.json'), 'utf8'));
    assert.deepEqual(report.linked.tasks, [mine.id]);
    assert.ok(report.linked.paths.includes(`data/work/${mine.id}`));
  });

  it('saves attachments under safe names inside the folder', async () => {
    const fx = await rig('fb-att');
    const r = await run(fx, fake(thread(), { download: async (f) => new TextEncoder().encode(`bytes-${f.id}`) }));
    const names = (await readdir(join(r.dir, 'attachments'))).sort();
    assert.deepEqual(names, ['01-shot.png', '02-evil.png', '03-x']);
    assert.equal(await readFile(join(r.dir, 'attachments', '01-shot.png'), 'utf8'), 'bytes-F1');
    assert.deepEqual(await readdir(join(fx.home, 'feedback')), [`${C}-${MSG}`]);
    assert.match(attachmentName(1, '..'), /^01-file$/);
  });

  it('a failed download keeps the rest of the report', async () => {
    const fx = await rig('fb-fail');
    const r = await run(fx, fake(thread(), { download: async (f) => { if (f.id === 'F2') throw new Error('403'); return new Uint8Array([1]); } }));
    assert.equal(r.errors.length, 1);
    assert.equal(r.attachments[1]?.error, '403');
    assert.equal(r.attachments[0]?.path, 'attachments/01-shot.png');
    assert.ok(r.files.includes('attachments/03-x'));
    assert.ok(r.files.includes('report.json'));
  });

  it('a channel that cannot download, or cannot read the thread, still stores the report', async () => {
    const fx = await rig('fb-nodl');
    const r = await run(fx, fake(thread()));
    assert.equal(r.errors.length, 3);
    const fy = await rig('fb-noread');
    const r2 = await run(fy, fake([], { failRead: true }));
    assert.match(r2.errors[0] ?? '', /slack down/);
    const t = JSON.parse(await readFile(join(r2.dir, 'thread.json'), 'utf8'));
    assert.equal(t.messages.length, 1);
  });

  it('starts no task or run', async () => {
    const fx = await rig('fb-noside');
    const before = await snapshot(fx.home);
    await run(fx, fake(thread(), { download: async () => new Uint8Array() }));
    assert.deepEqual(await snapshot(fx.home), before);
  });

  it('a replay of the same message gets its own folder', async () => {
    const fx = await rig('fb-dup');
    await run(fx, fake(thread([])));
    await run(fx, fake(thread([])));
    assert.deepEqual((await readdir(join(fx.home, 'feedback'))).sort(), [`${C}-${MSG}`, `${C}-${MSG}-2`]);
  });
});

describe('feedback reports — list, read, archive (FAC-31)', () => {
  const store = (fx: Fixture, ts: string, message: string, at: string) =>
    storeFeedbackReport({ home: fx.home, tasks: fx.tasks, channel: fake(thread([])), project: 'p', thread: THREAD, messageTs: ts, user: 'U1', message, now: () => new Date(at) });

  it('lists live reports newest first, without archive and partial folders', async () => {
    const fx = await rig('fb-list');
    assert.deepEqual(await listFeedbackReports(fx.home), []);
    await store(fx, '1.1', 'first', '2026-01-01T00:00:00Z');
    await store(fx, '2.2', 'second\nline', '2026-01-02T00:00:00Z');
    await store(fx, '3.3', 'old', '2025-01-01T00:00:00Z');
    await mkdir(join(fx.home, 'feedback', '.partial-x-1'), { recursive: true });
    await archiveFeedbackReport(fx.home, `${C}-3.3`);
    const list = await listFeedbackReports(fx.home);
    assert.deepEqual(list.map((e) => e.name), [`${C}-2.2`, `${C}-1.1`]);
    assert.equal(list[0]!.summary, 'second line');
    assert.equal(list[0]!.createdAt, '2026-01-02T00:00:00.000Z');
  });

  it('reads a report and refuses bad names', async () => {
    const fx = await rig('fb-read');
    await store(fx, '1.1', 'first', '2026-01-01T00:00:00Z');
    await writeFile(join(fx.home, 'secret'), 'topsecret');
    const read = await readFeedbackReport(fx.home, `${C}-1.1`);
    assert.ok(!('error' in read));
    if ('error' in read) return;
    assert.equal(read.message, 'first\n');
    assert.match(read.thread, /please do X/);
    assert.equal((read.report as { messageTs: string }).messageTs, '1.1');
    for (const name of ['nope', '../tasks', 'a/b', '..', '.partial-x-1', 'archive', '../secret']) {
      const res = await readFeedbackReport(fx.home, name);
      assert.ok('error' in res, name);
    }
  });

  it('archives a report: gone from the list, still readable, clashes get a suffix', async () => {
    const fx = await rig('fb-archive');
    await store(fx, '1.1', 'first', '2026-01-01T00:00:00Z');
    assert.deepEqual(await archiveFeedbackReport(fx.home, `${C}-1.1`), { archivedAs: `${C}-1.1` });
    assert.deepEqual(await listFeedbackReports(fx.home), []);
    const read = await readFeedbackReport(fx.home, `${C}-1.1`);
    assert.ok(!('error' in read) && read.archived);
    assert.ok('error' in (await archiveFeedbackReport(fx.home, `${C}-1.1`)));
    assert.ok('error' in (await archiveFeedbackReport(fx.home, 'nope')));
    await store(fx, '1.1', 'again', '2026-01-03T00:00:00Z');
    assert.deepEqual(await archiveFeedbackReport(fx.home, `${C}-1.1`), { archivedAs: `${C}-1.1-2` });
  });
});
