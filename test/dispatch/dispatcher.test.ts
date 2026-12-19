import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendDeferredTask, createDispatcher, deferredTasksPath, takeDeferredTasks } from '../../src/dispatch/dispatcher.js';
import type { TaskJob } from '../../src/dispatch/dispatcher.js';
import type { TaskRunResult } from '../../src/pipeline/task.js';
import { deferred, flush } from '../watch/fakes.js';

const thread = { channel: 'C1', threadTs: '1.0' };
const job = (taskId: string): TaskJob => ({ taskId, thread });
const result = (taskId: string, status: TaskRunResult['status'] = 'done'): TaskRunResult => ({
  taskId,
  ending: { kind: 'completed', step: 'x', reason: 'completed' },
  runDir: undefined,
  status,
  harnessError: false,
  exitErrors: [],
});

/** A dispatcher whose runs are gates the test opens, with a manual scheduler. */
function rig(concurrency: number, pending: number) {
  const started: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred<TaskRunResult>>>();
  let active = 0;
  let maxActive = 0;
  const scheduled: (() => void)[] = [];
  const errors: unknown[] = [];
  const dispatcher = createDispatcher({
    limits: { concurrency, pending },
    run(j) {
      started.push(j.taskId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<TaskRunResult>();
      gates.set(j.taskId, gate);
      return gate.promise.finally(() => (active -= 1));
    },
    onError: (e) => errors.push(e),
    schedule: (fn) => void scheduled.push(fn),
  });
  const tick = async (): Promise<void> => {
    while (scheduled.length > 0) scheduled.shift()!();
    await flush();
    while (scheduled.length > 0) scheduled.shift()!();
    await flush();
  };
  const finish = async (id: string, status: TaskRunResult['status'] = 'done'): Promise<void> => {
    gates.get(id)!.resolve(result(id, status));
    await tick();
  };
  return { dispatcher, started, finish, tick, errors, max: () => maxActive };
}

describe('dispatcher (FAC-20)', () => {
  it('submit returns without starting the run; the scheduler starts it', async () => {
    const r = rig(2, 5);
    assert.equal(r.dispatcher.submit(job('A')), 'queued');
    assert.deepEqual(r.started, []);
    await r.tick();
    assert.deepEqual(r.started, ['A']);
  });

  it('starts in FIFO order and never runs more than the concurrency limit', async () => {
    const r = rig(2, 5);
    for (const id of ['A', 'B', 'C']) r.dispatcher.submit(job(id));
    await r.tick();
    assert.deepEqual(r.started, ['A', 'B']);
    assert.equal(r.dispatcher.queued, 1);
    await r.finish('A');
    assert.deepEqual(r.started, ['A', 'B', 'C']);
    await r.finish('B');
    await r.finish('C');
    assert.equal(r.max(), 2);
    assert.equal(r.dispatcher.ongoing, 0);
  });

  it('a waiting job frees its running slot, keeps its ongoing slot, and resumes on a new submit', async () => {
    const r = rig(1, 2);
    for (const id of ['A', 'B']) r.dispatcher.submit(job(id));
    await r.tick();
    assert.deepEqual(r.started, ['A']);
    await r.finish('A', 'waiting');
    assert.equal(r.dispatcher.running, 1);
    assert.equal(r.dispatcher.waiting, 1);
    assert.deepEqual(r.started, ['A', 'B']);
    assert.equal(r.dispatcher.submit(job('A')), 'resumed');
    await r.finish('B');
    assert.deepEqual(r.started, ['A', 'B', 'A']);
    assert.equal(r.dispatcher.waiting, 0);
  });

  it('refuses a job beyond concurrency + pending, but never a resumed one', async () => {
    const r = rig(1, 1);
    assert.equal(r.dispatcher.submit(job('A')), 'queued');
    assert.equal(r.dispatcher.submit(job('B')), 'queued');
    assert.equal(r.dispatcher.submit(job('C')), 'full');
    assert.equal(r.dispatcher.submit(job('B')), 'duplicate');
    await r.tick();
    await r.finish('A', 'waiting');
    await r.finish('B', 'waiting');
    assert.equal(r.dispatcher.ongoing, 2);
    assert.equal(r.dispatcher.running, 0);
    assert.equal(r.dispatcher.submit(job('C')), 'full');
    await r.dispatcher.idle();
    assert.equal(r.dispatcher.submit(job('A')), 'resumed');
    assert.deepEqual(r.errors, []);
  });

  it('a rejected run goes to onError and frees the slot', async () => {
    const errors: unknown[] = [];
    const started: string[] = [];
    const d = createDispatcher({
      limits: { concurrency: 1, pending: 1 },
      run: async (j) => {
        started.push(j.taskId);
        if (j.taskId === 'A') throw new Error('boom');
        return result(j.taskId);
      },
      onError: (e) => errors.push(e),
    });
    d.submit(job('A'));
    d.submit(job('B'));
    await d.idle();
    assert.deepEqual(started, ['A', 'B']);
    assert.equal(errors.length, 1);
    assert.equal(d.ongoing, 0);
  });

  it('drain returns the queued jobs, starts nothing more and idle waits for the running ones', async () => {
    const r = rig(1, 5);
    for (const id of ['A', 'B', 'C']) r.dispatcher.submit(job(id));
    await r.tick();
    const queued = r.dispatcher.drain();
    assert.deepEqual(queued.map((j) => j.taskId), ['B', 'C']);
    let idle = false;
    void r.dispatcher.idle().then(() => (idle = true));
    await r.finish('A');
    assert.deepEqual(r.started, ['A']);
    assert.equal(idle, true);
    assert.equal(r.dispatcher.draining, true);
  });

  describe('deferred tasks', () => {
    let dir: string | undefined;
    afterEach(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
    });
    it('round-trips queued jobs through the file and removes it', async () => {
      dir = await mkdtemp(join(tmpdir(), 'deferred-'));
      const file = deferredTasksPath(dir);
      await appendDeferredTask(file, { taskId: 'A', thread, options: { startAt: 'plan', keepResults: true } });
      await appendDeferredTask(file, job('B'));
      const jobs = await takeDeferredTasks(file, () => undefined);
      assert.deepEqual(jobs, [{ taskId: 'A', thread, options: { startAt: 'plan', keepResults: true } }, job('B')]);
      assert.deepEqual(await takeDeferredTasks(file, () => undefined), []);
    });
  });
});

describe('cancel (FAC-31)', () => {
  it('removes a waiting job, frees its slot, and a later submit is queued', async () => {
    const r = rig(1, 0);
    r.dispatcher.submit(job('A'));
    await r.tick();
    await r.finish('A', 'waiting');
    assert.equal(r.dispatcher.waiting, 1);
    assert.equal(r.dispatcher.cancel('A'), true);
    assert.equal(r.dispatcher.waiting, 0);
    assert.equal(r.dispatcher.ongoing, 0);
    assert.equal(r.dispatcher.submit(job('A')), 'queued');
  });

  it('removes a queued job so it never runs, and idle resolves when the running job ends', async () => {
    const r = rig(1, 5);
    r.dispatcher.submit(job('A'));
    r.dispatcher.submit(job('B'));
    await r.tick();
    assert.equal(r.dispatcher.cancel('B'), true);
    assert.equal(r.dispatcher.queued, 0);
    let idle = false;
    void r.dispatcher.idle().then(() => (idle = true));
    await r.finish('A');
    await r.tick();
    assert.equal(idle, true);
    assert.deepEqual(r.started, ['A']);
  });

  it('leaves a running or unknown job alone', async () => {
    const r = rig(1, 5);
    r.dispatcher.submit(job('A'));
    await r.tick();
    assert.equal(r.dispatcher.cancel('A'), false);
    assert.equal(r.dispatcher.cancel('Z'), false);
    assert.equal(r.dispatcher.running, 1);
  });
});
