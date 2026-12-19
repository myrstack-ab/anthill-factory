import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openRunDir } from '../../src/runs/rundir.js';
import { createTaskStore } from '../../src/tasks/store.js';
import type { RunEnding, TaskStatus } from '../../src/types.js';
import { readOverview } from '../../src/web/overview.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

let home: string;
before(async () => {
  home = await makeTmpDir('overview');
});
after(async () => {
  await removeTmpDir(home);
});

const factory = () => ({ home, taskPrefix: 'T' });
const DEAD_PID = 2 ** 22 + 12345;

async function task(status: TaskStatus, extra: { auto?: boolean; title?: string; source?: string; evidence?: string } = {}): Promise<string> {
  const store = createTaskStore(home, 'T');
  const t = await store.create({
    title: extra.title ?? 'A task',
    type: 'feature',
    project: 'p',
    source: extra.source ?? 'slack:C1/1700000000.000100/1700000000.000100',
    description: 'd',
  });
  await store.update(t.id, { status, ...(extra.auto === undefined ? {} : { auto: extra.auto }) });
  if (extra.evidence !== undefined) await store.setEvidence(t.id, extra.evidence);
  return t.id;
}

async function run(id: string, opts: { pid?: number; ending?: RunEnding; timeline?: { step: string; result: never | object }[] }): Promise<void> {
  const dir = await openRunDir(join(home, 'runs', id, '1'));
  if (opts.pid !== undefined) await dir.write('process', { pid: opts.pid });
  if (opts.ending) await dir.write('ending', opts.ending);
  for (const e of opts.timeline ?? []) {
    await dir.appendTimeline({ step: e.step, result: e.result as never, startedAt: '2026-12-16T10:00:00.000Z', ms: 1000 });
  }
}

const find = async (id: string) => {
  const o = await readOverview(factory());
  return [...o.ongoing, ...o.completed].find((t) => t.id === id)!;
};

describe('readOverview', () => {
  it('a missing tasks directory gives an empty overview', async () => {
    const empty = await makeTmpDir('overview-empty');
    try {
      const o = await readOverview({ home: empty, taskPrefix: 'T' }, () => new Date('2026-12-16T12:00:00Z'));
      assert.deepEqual(o, { generatedAt: '2026-12-16T12:00:00.000Z', ongoing: [], completed: [] });
    } finally {
      await removeTmpDir(empty);
    }
  });

  it('puts done, discarded and validation in Completed, with a PR link for validation', async () => {
    const done = await task('done');
    const gone = await task('discarded');
    const pr = await task('validation', { evidence: 'https://github.com/o/r/pull/1\nmore' });
    const o = await readOverview(factory());
    assert.ok([done, gone, pr].every((id) => o.completed.some((t) => t.id === id)));
    const prTask = o.completed.find((t) => t.id === pr)!;
    assert.equal(prTask.state, 'pr-open');
    assert.equal(prTask.prUrl, 'https://github.com/o/r/pull/1');
    assert.equal(prTask.attention, undefined);
    assert.equal(o.completed.find((t) => t.id === done)!.state, 'done');
    assert.equal(o.completed.find((t) => t.id === gone)!.state, 'discarded');
  });

  it('flags a blocked task with step, reason and action', async () => {
    const id = await task('blocked');
    await run(id, { ending: { kind: 'aborted', step: 'gates', reason: 'npm test failed: 3 failing' } });
    const t = await find(id);
    assert.equal(t.state, 'blocked');
    assert.match(t.attention!.reason, /gates: npm test failed: 3 failing/);
    assert.match(t.attention!.action, new RegExp(`try ${id} again`));
  });

  it('flags a waiting task', async () => {
    const id = await task('waiting');
    await run(id, { ending: { kind: 'suspended', step: 'sketch-sign-off', reason: 'waiting for sign-off on 3 mock-ups' } });
    const t = await find(id);
    assert.equal(t.state, 'waiting');
    assert.equal(t.attention!.reason, 'waiting for sign-off on 3 mock-ups');
    assert.match(t.attention!.action, /answer in the thread/);
  });

  it('flags a refused task', async () => {
    const id = await task('triaged', { auto: false });
    const dir = await openRunDir(join(home, 'runs', id, '1'));
    await dir.write('judge', { auto: false, reason: 'touches over 40 files' });
    await dir.write('ending', { kind: 'stopped', step: 'judge', reason: '' });
    const t = await find(id);
    assert.equal(t.state, 'refused');
    assert.equal(t.attention!.reason, 'touches over 40 files');
    assert.match(t.attention!.action, new RegExp(`force ${id}`));
  });

  it('flags a crashed run (dead process id)', async () => {
    const id = await task('in-progress');
    await run(id, { pid: DEAD_PID });
    const t = await find(id);
    assert.equal(t.state, 'crashed');
    assert.ok(t.attention!.reason.length > 0);
    assert.match(t.attention!.action, /try .* again/);
  });

  it('flags a dry run and an inconsistent task', async () => {
    const dry = await task('triaged', { auto: true });
    await run(dry, { ending: { kind: 'completed', step: 'report', reason: 'done' } });
    assert.equal((await find(dry)).state, 'dry-run');
    assert.ok((await find(dry)).attention);
    const odd = await task('in-progress');
    const t = await find(odd);
    assert.equal(t.state, 'inconsistent');
    assert.match(t.attention!.action, /status: blocked/);
  });

  it('flags an unreadable task file and still lists the others', async () => {
    await writeFile(join(home, 'tasks', 'T-900.md'), 'not a task', 'utf8');
    const t = await find('T-900');
    assert.equal(t.state, 'unreadable');
    assert.equal(t.title, 'T-900');
    assert.match(t.attention!.action, /tasks\/T-900\.md/);
  });

  it('shows a live run as running, also on a waiting task, and queued tasks unflagged', async () => {
    const id = await task('waiting');
    await run(id, { pid: process.ppid, timeline: [{ step: 'judge', result: { kind: 'continue' } }] });
    const t = await find(id);
    assert.equal(t.state, 'running');
    assert.equal(t.attention, undefined);
    assert.equal(t.step, 'survey');
    assert.deepEqual(t.progress, { at: 2, of: 15 });
    const q = await find(await task('new'));
    assert.equal(q.state, 'queued');
    assert.equal(q.attention, undefined);
  });

  it('infers the current step after a rewind and with no entries', async () => {
    const a = await task('in-progress');
    await run(a, { pid: process.ppid, timeline: [{ step: 'review', result: { kind: 'rewind', to: 'implement', findings: 'x' } }] });
    assert.equal((await find(a)).step, 'implement');
    const b = await task('in-progress');
    await run(b, { pid: process.ppid });
    assert.equal((await find(b)).step, undefined);
  });

  it('orders Ongoing: flagged first, then running, then queued', async () => {
    const o = await readOverview(factory());
    const rank = (t: { attention?: unknown; state: string }) => (t.attention ? 0 : t.state === 'running' ? 1 : 2);
    const ranks = o.ongoing.map(rank);
    assert.deepEqual(ranks, [...ranks].sort((x, y) => x - y));
  });

  it('gives no link for a non-https source', async () => {
    const id = await task('new', { source: 'cli' });
    assert.equal((await find(id)).threadUrl, undefined);
    const withLink = await task('new');
    assert.match((await find(withLink)).threadUrl!, /^https:\/\/slack\.com\//);
  });
});
