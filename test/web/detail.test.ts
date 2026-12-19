import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openRunDir } from '../../src/runs/rundir.js';
import { createTaskStore } from '../../src/tasks/store.js';
import { readTaskDetail } from '../../src/web/detail.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

let home: string;
before(async () => {
  home = await makeTmpDir('detail');
});
after(async () => {
  await removeTmpDir(home);
});

const factory = () => ({ home, taskPrefix: 'T' });
const DEAD_PID = 2 ** 22 + 12345;

async function mk(): Promise<string> {
  const t = await createTaskStore(home, 'T').create({ title: 'A task', type: 'feature', project: 'p', source: 'cli', description: 'desc' });
  return t.id;
}

describe('readTaskDetail', () => {
  it('a task without log events or runs gives empty lists', async () => {
    const id = await mk();
    const d = await readTaskDetail(factory(), id);
    assert.ok(d);
    assert.deepEqual(d.runs, []);
    assert.deepEqual(d.task?.log, []);
    assert.deepEqual(d.task?.plan, []);
    assert.equal(d.task?.title, 'A task');
    assert.equal(d.summary.state, 'queued');
  });

  it('is undefined for malformed or unknown ids', async () => {
    await writeFile(join(home, 'x.md'), 'x');
    for (const id of ['../x', 'x/y', '%2e%2e', 'nope', 'T-99999', '']) assert.equal(await readTaskDetail(factory(), id), undefined, id);
  });

  it('parses log lines, lists runs newest first, marks older runs without ending as crashed', async () => {
    const id = await mk();
    await createTaskStore(home, 'T').appendLog(id, 'hello world');
    const r1 = await openRunDir(join(home, 'runs', id, '1'));
    await r1.write('process', { pid: DEAD_PID });
    const r2 = await openRunDir(join(home, 'runs', id, '2'));
    await r2.write('process', { pid: DEAD_PID });
    await r2.write('ending', { kind: 'suspended', step: 'sketch', reason: 'waiting' });
    await r2.write('pr', { url: 'https://github.com/o/r/pull/1' });
    await r2.write('workspace', { branch: 'factory/x', baseSha: 'abc' });
    await r2.write('metrics', { totals: { costUsd: 1.5, durationMs: 4000 } });
    await r2.appendTimeline({ step: 'plan', result: { kind: 'suspend', waitingFor: 'go' }, startedAt: '2026-12-16T10:00:00.000Z', ms: 5 });
    const d = await readTaskDetail(factory(), id);
    assert.ok(d?.task);
    assert.ok(d.task.log[0]!.at);
    assert.equal(d.task.log[0]!.text, 'hello world');
    assert.deepEqual(d.runs.map((r) => [r.run, r.state]), [[2, 'suspended'], [1, 'crashed']]);
    const run = d.runs[0]!;
    assert.equal(run.step, 'sketch');
    assert.equal(run.prUrl, 'https://github.com/o/r/pull/1');
    assert.equal(run.branch, 'factory/x');
    assert.equal(run.costUsd, 1.5);
    assert.deepEqual(run.timeline, [{ step: 'plan', result: 'suspend', reason: 'go', startedAt: '2026-12-16T10:00:00.000Z', ms: 5 }]);
    assert.deepEqual(run.artifacts, ['ending', 'metrics', 'pr', 'process', 'workspace']);
  });

  it('an unparseable task file gives an unreadable summary without task; a bad run is unreadable', async () => {
    const bad = await mk();
    await writeFile(join(home, 'tasks', `${bad}.md`), 'garbage');
    const d = await readTaskDetail(factory(), bad);
    assert.equal(d?.summary.state, 'unreadable');
    assert.equal(d?.task, undefined);

    const id = await mk();
    await (await openRunDir(join(home, 'runs', id, '1'))).write('ending', { kind: 'completed', step: 's', reason: 'r' });
    await openRunDir(join(home, 'runs', id, '2'));
    await writeFile(join(home, 'runs', id, '2', 'run.json'), '{bad');
    const e = await readTaskDetail(factory(), id);
    assert.deepEqual(e?.runs.map((r) => [r.run, r.state]), [[2, 'unreadable'], [1, 'completed']]);
  });
});
