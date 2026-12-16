import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquireLock,
  createStopHandlers,
  createWatchLoop,
  isProcessAlive,
  lockPath,
  main,
  releaseLock,
  watchLine,
} from '../../src/watch/cli.js';
import type { WatchLoop } from '../../src/watch/cli.js';
import type { ListenerSupervisor } from '../../src/watch/supervisor.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';
import { FakeTimers, deferred, flush, settled } from './fakes.js';
import type { Deferred } from './fakes.js';

let root: string;

before(async () => {
  root = await makeTmpDir('watch-cli');
});

after(async () => {
  await removeTmpDir(root);
});

async function freshHome(): Promise<string> {
  return mkdtemp(join(root, 'home-'));
}

const STARTED = new Date('2026-12-16T10:00:00.000Z');

/** A minimal valid factory.yml without `home` (each test appends its own). */
const FACTORY_YML = `task-prefix: FAC
models:
  extract: haiku
  judge: sonnet
  implement: opus
  review: sonnet
`;

describe('watch output', () => {
  it('a watch line is "<ISO time> watch: <text>"', () => {
    assert.equal(watchLine('listener started', STARTED), '2026-12-16T10:00:00.000Z watch: listener started');
  });
});

describe('single instance lock (WATCH_SPEC §7)', () => {
  it('the lock is <home>/watch/watch.lock and holds the pid and start time', async () => {
    const home = await freshHome();
    const file = lockPath(home);
    assert.equal(file, join(home, 'watch', 'watch.lock'));

    const result = acquireLock(file, { pid: 4242, now: () => STARTED, isAlive: () => true });
    assert.deepEqual(result, { kind: 'acquired' });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 4242, started: STARTED.toISOString() });
  });

  it('a lock whose pid is alive refuses the start and names the pid', async () => {
    const home = await freshHome();
    const file = lockPath(home);
    acquireLock(file, { pid: 1111, now: () => STARTED, isAlive: () => true });

    const result = acquireLock(file, { pid: 2222, now: () => new Date(), isAlive: (pid) => pid === 1111 });
    assert.deepEqual(result, { kind: 'held', pid: 1111, started: STARTED.toISOString() });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 1111, 'the held lock is left alone');
  });

  it('a stale lock (pid not alive) is replaced', async () => {
    const home = await freshHome();
    const file = lockPath(home);
    acquireLock(file, { pid: 1111, now: () => STARTED, isAlive: () => true });

    const result = acquireLock(file, { pid: 2222, now: () => STARTED, isAlive: () => false });
    assert.deepEqual(result, { kind: 'acquired', replacedStalePid: 1111 });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 2222);
  });

  it('an unreadable lock is replaced', async () => {
    const home = await freshHome();
    const file = lockPath(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'not json', 'utf8');

    const result = acquireLock(file, { pid: 2222, now: () => STARTED, isAlive: () => true });
    assert.equal(result.kind, 'acquired');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 2222);
  });

  it('the lock is removed on release only by the pid holding it', async () => {
    const home = await freshHome();
    const file = lockPath(home);
    acquireLock(file, { pid: 1111, now: () => STARTED, isAlive: () => true });

    releaseLock(file, 2222);
    assert.equal(existsSync(file), true);
    releaseLock(file, 1111);
    assert.equal(existsSync(file), false);
  });

  it('isProcessAlive sees this process', () => {
    assert.equal(isProcessAlive(process.pid), true);
  });

  it('main exits 2 when another live watch holds the lock, and leaves its lock in place', async () => {
    const home = await freshHome();
    const config = join(home, 'factory.yml');
    await writeFile(config, `${FACTORY_YML}home: ${JSON.stringify(home)}\n`, 'utf8');
    const other = process.ppid; // the test runner: a live process that is not this one
    assert.equal(isProcessAlive(other), true);
    acquireLock(lockPath(home), { pid: other, now: () => STARTED, isAlive: () => true });

    const code = await main(['--config', config]);
    assert.equal(code, 2);
    assert.equal(JSON.parse(readFileSync(lockPath(home), 'utf8')).pid, other);
  });
});

describe('watch configuration on start (WATCH_SPEC §8)', () => {
  it('an invalid watch value stops the watch with exit 2 before it takes the lock', async () => {
    const home = await freshHome();
    const config = join(home, 'factory.yml');
    await writeFile(config, `${FACTORY_YML}home: ${JSON.stringify(home)}\nwatch:\n  interval-minutes: 0\n`, 'utf8');

    const code = await main(['--config', config]);
    assert.equal(code, 2);
    assert.equal(existsSync(lockPath(home)), false);
  });

  it('a missing config file exits 2', async () => {
    const home = await freshHome();
    assert.equal(await main(['--config', join(home, 'absent.yml')]), 2);
  });

  it('an unknown argument exits 2', async () => {
    assert.equal(await main(['--bogus']), 2);
  });
});

describe('check schedule (WATCH_SPEC §4)', () => {
  const INTERVAL = 5 * 60_000;

  function makeLoop(cycle: () => Promise<unknown>): { loop: WatchLoop; timers: FakeTimers; logs: string[] } {
    const timers = new FakeTimers();
    const logs: string[] = [];
    const loop = createWatchLoop({ cycle, timers, intervalMs: INTERVAL, log: (text) => logs.push(text) });
    return { loop, timers, logs };
  }

  it('checks once at start, then the interval after each check ends; checks never overlap', async () => {
    const runs: Deferred<void>[] = [];
    const { loop, timers } = makeLoop(() => {
      const run = deferred();
      runs.push(run);
      return run.promise;
    });

    loop.start();
    assert.equal(runs.length, 1, 'a check at start');
    timers.advance(INTERVAL * 3);
    assert.equal(runs.length, 1, 'no second check while the first runs');
    assert.equal(timers.pending, 0);

    runs[0]!.resolve();
    await loop.idle();
    assert.deepEqual(timers.delays, [INTERVAL]);
    timers.advance(INTERVAL - 1);
    assert.equal(runs.length, 1);
    timers.advance(1);
    assert.equal(runs.length, 2, 'the next check one interval after the previous ended');
  });

  it('a failed check is logged and the schedule carries on', async () => {
    let runs = 0;
    const { loop, timers, logs } = makeLoop(async () => {
      runs += 1;
      throw new Error('CYCLE-FAILURE');
    });
    loop.start();
    await loop.idle();
    assert.ok(logs.some((line) => line.includes('CYCLE-FAILURE')), logs.join('\n'));
    timers.advance(INTERVAL);
    await loop.idle();
    assert.equal(runs, 2);
  });

  it('stop: no further check starts; idle waits for the check in flight', async () => {
    const run = deferred();
    let runs = 0;
    const { loop, timers } = makeLoop(() => {
      runs += 1;
      return run.promise;
    });
    loop.start();
    loop.stop();
    const idle = loop.idle();
    assert.equal(await settled(idle), false);
    run.resolve();
    await idle;
    assert.equal(timers.pending, 0);
    timers.advance(INTERVAL * 2);
    assert.equal(runs, 1);
  });
});

describe('stopping the watch (WATCH_SPEC §5)', () => {
  interface FakeSupervisor extends ListenerSupervisor {
    stops: { drain: boolean }[];
    kills: number;
    exited: Deferred<void>;
  }

  function fakeSupervisor(): FakeSupervisor {
    const exited = deferred();
    const supervisor: FakeSupervisor = {
      stops: [],
      kills: 0,
      exited,
      start() {},
      drain: () => exited.promise,
      stop(options) {
        supervisor.stops.push(options);
        return exited.promise;
      },
      kill() {
        supervisor.kills += 1;
      },
      running: true,
    };
    return supervisor;
  }

  function fakeLoop(): WatchLoop & { stopped: number; inFlight: Deferred<void> } {
    const inFlight = deferred();
    const loop = {
      stopped: 0,
      inFlight,
      start() {},
      stop() {
        loop.stopped += 1;
      },
      idle: () => inFlight.promise,
    };
    return loop;
  }

  it('first Ctrl+C stops checking, waits for the listener and the check in flight, then exits 0', async () => {
    const supervisor = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigint();
    assert.equal(loop.stopped, 1);
    assert.deepEqual(supervisor.stops, [{ drain: false }], 'the listener got the Ctrl+C itself: no drain');

    supervisor.exited.resolve();
    await flush();
    assert.deepEqual(finished, [], 'still waiting for the check in flight');
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [0]);
  });

  it('a second Ctrl+C kills the listener and exits 1', async () => {
    const supervisor = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigint();
    stop.onSigint();
    assert.equal(supervisor.kills, 1);
    assert.deepEqual(finished, [1]);

    supervisor.exited.resolve();
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [1], 'the exit code is given once');
  });

  it('SIGTERM drains the listener, waits for the check in flight, then exits 0', async () => {
    const supervisor = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigterm();
    stop.onSigterm();
    assert.equal(loop.stopped, 1);
    assert.deepEqual(supervisor.stops, [{ drain: true }]);
    supervisor.exited.resolve();
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [0]);
  });
});
