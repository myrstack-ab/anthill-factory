import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquireLock,
  createStopHandlers,
  createWatchLoop,
  startWatch,
  isProcessAlive,
  lockPath,
  main,
  releaseLock,
  watchLine,
} from '../../src/watch/cli.js';
import type { WatchLoop } from '../../src/watch/cli.js';
import type { CheckResult, ApplyResult, Updater } from '../../src/watch/updater.js';
import type { ListenerSupervisor } from '../../src/watch/supervisor.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';
import { FakeChild, FakeTimers, deferred, flush, settled } from './fakes.js';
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

  it('runNow starts a check at once, but not while one is in flight (FAC-3)', async () => {
    const runs: Deferred<void>[] = [];
    const { loop, timers } = makeLoop(() => {
      const run = deferred();
      runs.push(run);
      return run.promise;
    });
    loop.start();
    loop.runNow();
    assert.equal(runs.length, 1);
    runs[0]!.resolve();
    await loop.idle();
    assert.equal(timers.pending, 1);
    loop.runNow();
    assert.equal(runs.length, 2);
    assert.equal(timers.pending, 0);
    loop.stop();
    runs[1]!.resolve();
    await loop.idle();
    loop.runNow();
    assert.equal(runs.length, 2);
  });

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
      runNow() {},
    };
    return loop;
  }

  it('first Ctrl+C stops checking, waits for the listener and the check in flight, then exits 0', async () => {
    const supervisor = fakeSupervisor();
    const web = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, web, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigint();
    assert.equal(loop.stopped, 1);
    assert.deepEqual(supervisor.stops, [{ drain: false }], 'the listener got the Ctrl+C itself: no drain');

    assert.deepEqual(web.stops, [{ drain: true }], 'the web server is drained as well');
    supervisor.exited.resolve();
    await flush();
    assert.deepEqual(finished, [], 'still waiting for the web server and the check in flight');
    web.exited.resolve();
    await flush();
    assert.deepEqual(finished, [], 'still waiting for the check in flight');
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [0]);
  });

  it('a second Ctrl+C kills the listener and exits 1', async () => {
    const supervisor = fakeSupervisor();
    const web = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, web, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigint();
    stop.onSigint();
    assert.equal(supervisor.kills, 1);
    assert.equal(web.kills, 1, 'the web server is killed too');
    assert.deepEqual(finished, [1]);

    supervisor.exited.resolve();
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [1], 'the exit code is given once');
  });

  it('SIGTERM drains the listener, waits for the check in flight, then exits 0', async () => {
    const supervisor = fakeSupervisor();
    const web = fakeSupervisor();
    const loop = fakeLoop();
    const finished: number[] = [];
    const stop = createStopHandlers({ loop, supervisor, web, log: () => {}, finish: (code) => finished.push(code) });

    stop.onSigterm();
    stop.onSigterm();
    assert.equal(loop.stopped, 1);
    assert.deepEqual(supervisor.stops, [{ drain: true }]);
    assert.deepEqual(web.stops, [{ drain: true }]);
    supervisor.exited.resolve();
    loop.inFlight.resolve();
    await flush();
    assert.deepEqual(finished, [], 'waits for the web server');
    web.exited.resolve();
    await flush();
    assert.deepEqual(finished, [0]);
  });
});

describe('startWatch: the web server next to the listener (WATCH_SPEC §1, §4, §5)', () => {
  const INTERVAL = 60_000;

  function setup(checks: CheckResult[] = []) {
    const timers = new FakeTimers();
    const listeners: FakeChild[] = [];
    const webs: FakeChild[] = [];
    const finished: number[] = [];
    const notices: string[] = [];
    const queue = [...checks];
    const updater: Updater = {
      refused: new Set(),
      check: async () => queue.shift() ?? { kind: 'skip', reason: 'up-to-date' },
      apply: async (from, to): Promise<ApplyResult> => ({ kind: 'applied', from, to, npmCi: false, watchChanged: false }),
    };
    const stop = startWatch({
      spawnListener: () => {
        const child = new FakeChild(100 + listeners.length);
        listeners.push(child);
        return child;
      },
      spawnWeb: () => {
        const child = new FakeChild(200 + webs.length);
        webs.push(child);
        return child;
      },
      updater,
      notify: async (text) => {
        notices.push(text);
      },
      timers,
      intervalMs: INTERVAL,
      log: () => {},
      finish: (code) => finished.push(code),
    });
    return { timers, listeners, webs, finished, notices, stop };
  }

  it('starts one listener child and one separate web child at start-up', () => {
    const w = setup();
    assert.equal(w.listeners.length, 1);
    assert.equal(w.webs.length, 1);
    assert.notEqual(w.listeners[0], w.webs[0]);
  });

  it('a shutdown message from the listener drains both, exits 0 and restarts nothing (FAC-29)', async () => {
    const w = setup();
    w.listeners[0]!.say({ type: 'ready' });
    w.webs[0]!.say({ type: 'ready' });
    w.listeners[0]!.say({ type: 'shutdown' });
    await flush();
    assert.deepEqual(w.listeners[0]!.sent, [{ type: 'drain' }]);
    w.listeners[0]!.exit(0);
    w.webs[0]!.exit(0);
    await flush();
    assert.deepEqual(w.finished, [0]);
    assert.equal(w.listeners.length, 1);
    assert.equal(w.webs.length, 1);
  });

  it('an applied update drains the web server, which is spawned again afterwards', async () => {
    const w = setup([{ kind: 'update', from: 'a'.repeat(40), to: 'b'.repeat(40) }]);
    w.listeners[0]!.say({ type: 'ready' });
    w.webs[0]!.say({ type: 'ready' });
    await flush();
    assert.deepEqual(w.listeners[0]!.sent, [{ type: 'drain', restart: true }]);
    w.listeners[0]!.exit(0);
    await flush();
    assert.deepEqual(w.webs[0]!.sent, [{ type: 'drain', restart: true }]);
    assert.equal(w.webs.length, 1, 'not yet restarted');
    w.webs[0]!.exit(0);
    await flush();
    assert.equal(w.webs.length, 2, 'the web server runs again');
    assert.equal(w.listeners.length, 2, 'and so does the listener');
  });

  it('a web crash respawns after 5 s and leaves the listener alone; code 2 never ends the watch', () => {
    const w = setup();
    for (let i = 0; i < 8; i += 1) {
      const web = w.webs[w.webs.length - 1]!;
      web.exit(2);
      assert.equal(w.webs.length, i + 1);
      w.timers.advance(5 * 60_000);
      assert.equal(w.webs.length, i + 2);
    }
    assert.equal(w.listeners.length, 1);
    assert.equal(w.listeners[0]!.kills, 0);
    assert.deepEqual(w.finished, []);
  });

  it('a fatal listener exit kills the web server, notifies, then finishes', async () => {
    const w = setup();
    for (let i = 0; i < 5; i += 1) {
      w.listeners[w.listeners.length - 1]!.exit(2);
      w.timers.advance(5 * 60_000);
    }
    await flush();
    assert.deepEqual(w.finished, [2]);
    assert.equal(w.webs[0]!.kills, 1);
    assert.ok(w.notices.some((n) => n.includes('configuration error') && n.includes('stopped')), w.notices.join('\n'));
  });

  it('a stuck checkout is notified once, then again when updates resume (WATCH_SPEC §6)', async () => {
    const dirty: CheckResult = { kind: 'skip', reason: 'dirty', detail: 'checkout has uncommitted changes to tracked files' };
    const w = setup([dirty, dirty, dirty]);
    await flush();
    w.timers.advance(INTERVAL);
    await flush();
    w.timers.advance(INTERVAL);
    await flush();
    assert.equal(w.notices.length, 1, w.notices.join('\n'));
    assert.ok(w.notices[0]!.includes('not updating') && w.notices[0]!.includes('uncommitted changes'), w.notices[0]);
    w.timers.advance(INTERVAL);
    await flush();
    assert.equal(w.notices.length, 2, w.notices.join('\n'));
    assert.ok(w.notices[1]!.includes('updating again'), w.notices[1]);
  });

  it('a listener crash loop is notified once per streak, and its recovery once it stays up', () => {
    const w = setup();
    for (let i = 0; i < 4; i += 1) {
      w.listeners[w.listeners.length - 1]!.exit(1);
      w.timers.advance(5 * 60_000);
    }
    const loops = w.notices.filter((n) => n.includes('the listener crashed'));
    assert.equal(loops.length, 1, w.notices.join('\n'));
    assert.ok(loops[0]!.includes('3 times in a row') && loops[0]!.includes('code 1'), loops[0]);
    w.listeners[w.listeners.length - 1]!.say({ type: 'ready' });
    w.timers.advance(60_000);
    w.listeners[w.listeners.length - 1]!.exit(1);
    w.timers.advance(5 * 60_000);
    w.listeners[w.listeners.length - 1]!.say({ type: 'ready' });
    assert.ok(!w.notices.some((n) => n.includes('running again')), 'a short-lived ready is not a recovery');
    assert.equal(w.notices.filter((n) => n.includes('the listener crashed')).length, 1, 'still one alert for the streak');
    w.timers.advance(10 * 60_000);
    assert.equal(w.notices.filter((n) => n.includes('the listener is running again')).length, 1, w.notices.join('\n'));
  });

  it('SIGTERM and SIGINT drain the web server and the watch finishes after it exits', async () => {
    for (const signal of ['onSigterm', 'onSigint'] as const) {
      const w = setup();
      w.listeners[0]!.say({ type: 'ready' });
      w.webs[0]!.say({ type: 'ready' });
      w.stop[signal]();
      assert.deepEqual(w.webs[0]!.sent, [{ type: 'drain' }]);
      w.listeners[0]!.exit(0);
      await flush();
      assert.deepEqual(w.finished, []);
      w.webs[0]!.exit(0);
      await flush();
      assert.deepEqual(w.finished, [0]);
    }
  });

  it('a second Ctrl+C kills both children', () => {
    const w = setup();
    w.stop.onSigint();
    w.stop.onSigint();
    assert.equal(w.listeners[0]!.kills, 1);
    assert.equal(w.webs[0]!.kills, 1);
    assert.deepEqual(w.finished, [1]);
  });
});
