import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  CONFIG_ERROR_EXIT,
  CONFIG_ERROR_LIMIT,
  STABLE_UPTIME_MS,
  backoffMs,
  createListenerSupervisor,
} from '../../src/watch/supervisor.js';
import type { ListenerSupervisor } from '../../src/watch/supervisor.js';
import { FakeChild, FakeTimers, settled } from './fakes.js';

interface Harness {
  supervisor: ListenerSupervisor;
  timers: FakeTimers;
  children: FakeChild[];
  spawnOptions: unknown[];
  logs: string[];
  fatal: number[];
  shutdowns: number[];
  updates: number[];
  /** The most recently spawned child. */
  child(): FakeChild;
}

function makeSupervisor(): Harness {
  const timers = new FakeTimers();
  const children: FakeChild[] = [];
  const spawnOptions: unknown[] = [];
  const logs: string[] = [];
  const fatal: number[] = [];
  const shutdowns: number[] = [];
  const updates: number[] = [];
  const supervisor = createListenerSupervisor({
    spawn: (options) => {
      spawnOptions.push(options);
      const child = new FakeChild(1000 + children.length);
      children.push(child);
      return child;
    },
    timers,
    log: (text) => logs.push(text),
    onFatal: (code) => fatal.push(code),
    onShutdown: () => shutdowns.push(1),
    onUpdate: () => updates.push(1),
  });
  return {
    supervisor,
    timers,
    children,
    spawnOptions,
    logs,
    fatal,
    shutdowns,
    updates,
    child: () => {
      const last = children[children.length - 1];
      if (last === undefined) throw new Error('no child spawned');
      return last;
    },
  };
}

describe('listener backoff (WATCH_SPEC §5)', () => {
  it('backoffMs is 5 s doubling per consecutive crash, at most 5 min', () => {
    assert.equal(BACKOFF_START_MS, 5_000);
    assert.equal(BACKOFF_MAX_MS, 300_000);
    assert.equal(backoffMs(1), 5_000);
    assert.equal(backoffMs(2), 10_000);
    assert.equal(backoffMs(3), 20_000);
    assert.equal(backoffMs(6), 160_000);
    assert.equal(backoffMs(7), 300_000);
    assert.equal(backoffMs(100), 300_000);
  });
});

describe('listener supervisor (WATCH_SPEC §2, §5)', () => {
  it('start spawns the listener once; a second start while it runs spawns nothing', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.supervisor.start();
    assert.equal(h.children.length, 1);
    assert.equal(h.supervisor.running, true);
  });

  it('drain is held until the listener says ready, sent once, resolves on exit, and the exit is not restarted', async () => {
    const h = makeSupervisor();
    h.supervisor.start();
    const child = h.child();
    const drained = h.supervisor.drain();

    assert.deepEqual(child.sent, [], 'no drain before ready');
    child.say({ type: 'ready' });
    assert.deepEqual(child.sent, [{ type: 'drain', restart: true }]);
    child.say({ type: 'drained' });
    assert.equal(await settled(drained), false, 'drain resolves on exit, not on the drained message');

    child.exit(0);
    assert.equal(await settled(drained), true);
    assert.equal(h.supervisor.running, false);
    assert.equal(h.timers.pending, 0, 'no restart scheduled');
    assert.equal(h.children.length, 1);
    assert.deepEqual(child.sent, [{ type: 'drain', restart: true }], 'drain sent exactly once');

    h.supervisor.start();
    assert.equal(h.children.length, 2, 'start after a drain spawns the listener again');
  });

  it('drain marks a restart and the next spawn afterUpdate; a crash respawn does not (FAC-37)', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    void h.supervisor.drain();
    assert.deepEqual(h.child().sent, [{ type: 'drain', restart: true }]);
    h.child().exit(0);
    h.supervisor.start();
    assert.deepEqual(h.spawnOptions[1], { afterUpdate: true });
    h.child().exit(1);
    h.timers.advance(BACKOFF_MAX_MS);
    assert.equal(h.children.length, 3);
    assert.equal(h.spawnOptions[2], undefined);
  });

  it('stop with drain sends a plain drain; the first start has no afterUpdate (FAC-37)', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    assert.equal(h.spawnOptions[0], undefined);
    h.child().say({ type: 'ready' });
    void h.supervisor.stop({ drain: true });
    assert.deepEqual(h.child().sent, [{ type: 'drain' }]);
  });

  it('drain to a listener that is already ready is sent at once', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    void h.supervisor.drain();
    assert.deepEqual(h.child().sent, [{ type: 'drain', restart: true }]);
  });

  it('a drain requested before ready resolves when the listener exits without becoming ready', async () => {
    const h = makeSupervisor();
    h.supervisor.start();
    const drained = h.supervisor.drain();
    h.child().exit(1);
    assert.equal(await settled(drained), true);
    assert.deepEqual(h.child().sent, []);
    assert.equal(h.timers.pending, 0, 'a requested exit is not restarted');
  });

  it('drain with no listener running resolves at once and cancels a pending restart', async () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().exit(1);
    assert.equal(h.timers.pending, 1);
    assert.equal(await settled(h.supervisor.drain()), true);
    assert.equal(h.timers.pending, 0);
    h.timers.advance(BACKOFF_MAX_MS);
    assert.equal(h.children.length, 1);
  });

  it('an unrequested exit restarts after 5 s, doubling per consecutive crash, at most 5 min', () => {
    const h = makeSupervisor();
    h.supervisor.start();

    h.child().exit(1);
    assert.deepEqual(h.timers.delays, [5_000]);
    h.timers.advance(4_999);
    assert.equal(h.children.length, 1, 'not restarted before the backoff ends');
    h.timers.advance(1);
    assert.equal(h.children.length, 2, 'restarted when the backoff ends');

    for (let i = 0; i < 6; i += 1) {
      h.child().exit(1);
      h.timers.advance(h.timers.delays[h.timers.delays.length - 1]!);
    }
    assert.deepEqual(h.timers.delays, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]);
    assert.equal(h.children.length, 8);
    assert.ok(h.logs.some((line) => line.includes('restarting in 5 s')), h.logs.join('\n'));
  });

  it('an exit with code 0 that was not requested counts as a crash', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().exit(0);
    assert.deepEqual(h.timers.delays, [5_000]);
    h.timers.advance(5_000);
    assert.equal(h.children.length, 2);
  });

  it('a listener that stayed up 10 min resets the backoff', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().exit(1);
    h.timers.advance(5_000);
    h.child().exit(1);
    h.timers.advance(10_000);
    assert.deepEqual(h.timers.delays, [5_000, 10_000]);

    h.timers.advance(STABLE_UPTIME_MS);
    h.child().exit(1);
    assert.deepEqual(h.timers.delays, [5_000, 10_000, 5_000]);
  });

  it('exit code 2 five times in a row gives up: onFatal(2), no further restart', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    for (let i = 1; i < CONFIG_ERROR_LIMIT; i += 1) {
      h.child().exit(CONFIG_ERROR_EXIT);
      h.timers.advance(BACKOFF_MAX_MS);
    }
    assert.deepEqual(h.fatal, []);
    assert.equal(h.children.length, CONFIG_ERROR_LIMIT);

    h.child().exit(CONFIG_ERROR_EXIT);
    assert.deepEqual(h.fatal, [2]);
    assert.equal(h.timers.pending, 0);
    h.supervisor.start();
    h.timers.advance(BACKOFF_MAX_MS);
    assert.equal(h.children.length, CONFIG_ERROR_LIMIT, 'a given-up supervisor spawns nothing');
  });

  it('another exit code between configuration errors resets the count', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    const codes = [2, 2, 2, 2, 1, 2, 2, 2, 2];
    for (const code of codes) {
      h.child().exit(code);
      h.timers.advance(BACKOFF_MAX_MS);
    }
    assert.deepEqual(h.fatal, []);
    assert.equal(h.children.length, codes.length + 1);
  });

  it('start during a pending restart spawns at once and cancels the backoff timer', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().exit(1);
    h.supervisor.start();
    assert.equal(h.children.length, 2);
    assert.equal(h.timers.pending, 0);
    h.timers.advance(BACKOFF_MAX_MS);
    assert.equal(h.children.length, 2);
  });

  it('stop without drain waits for the exit, sends nothing and never restarts', async () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    const stopped = h.supervisor.stop({ drain: false });
    assert.deepEqual(h.child().sent, []);
    assert.equal(await settled(stopped), false);
    h.child().exit(0);
    assert.equal(await settled(stopped), true);
    assert.equal(h.timers.pending, 0);
    h.supervisor.start();
    assert.equal(h.children.length, 1, 'a stopped supervisor starts nothing');
  });

  it('stop with drain sends drain and never restarts', async () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    const stopped = h.supervisor.stop({ drain: true });
    assert.deepEqual(h.child().sent, [{ type: 'drain' }]);
    h.child().exit(1);
    assert.equal(await settled(stopped), true);
    assert.equal(h.timers.pending, 0);
  });

  it('a shutdown message from the child calls onShutdown (FAC-29)', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    h.child().say({ type: 'shutdown' });
    assert.equal(h.shutdowns.length, 1);
  });

  it('an update message from the child calls onUpdate (FAC-3)', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.child().say({ type: 'ready' });
    h.child().say({ type: 'update' });
    assert.equal(h.updates.length, 1);
  });

  it('kill hard-kills the listener and never restarts it', () => {
    const h = makeSupervisor();
    h.supervisor.start();
    h.supervisor.kill();
    assert.equal(h.child().kills, 1);
    h.child().exit(null, 'SIGKILL');
    h.timers.advance(BACKOFF_MAX_MS);
    assert.equal(h.children.length, 1);
  });
});

describe('supervisor options for the web server', () => {
  function make(options: { name?: string; drainTimeoutMs?: number }) {
    const timers = new FakeTimers();
    const children: FakeChild[] = [];
    const logs: string[] = [];
    const supervisor = createListenerSupervisor({
      spawn: () => {
        const child = new FakeChild(2000 + children.length);
        children.push(child);
        return child;
      },
      timers,
      log: (text) => logs.push(text),
      ...options,
    });
    return { supervisor, timers, children, logs };
  }

  it('name is used in log lines', () => {
    const h = make({ name: 'web server' });
    h.supervisor.start();
    h.children[0]!.say({ type: 'ready' });
    assert.ok(h.logs.every((l) => l.startsWith('web server ')), h.logs.join('\n'));
  });

  it('without onFatal exit code 2 never makes the supervisor give up', () => {
    const h = make({});
    h.supervisor.start();
    for (let i = 0; i < CONFIG_ERROR_LIMIT * 3; i += 1) {
      h.children[h.children.length - 1]!.exit(CONFIG_ERROR_EXIT);
      h.timers.advance(BACKOFF_MAX_MS);
    }
    assert.equal(h.children.length, CONFIG_ERROR_LIMIT * 3 + 1);
    assert.equal(h.supervisor.running, true);
  });

  it('drainTimeoutMs kills a child that does not exit after drain, also before ready', async () => {
    const h = make({ drainTimeoutMs: 10_000 });
    h.supervisor.start();
    h.children[0]!.say({ type: 'ready' });
    void h.supervisor.drain();
    h.timers.advance(9_999);
    assert.equal(h.children[0]!.kills, 0);
    h.timers.advance(1);
    assert.equal(h.children[0]!.kills, 1);

    const h2 = make({ drainTimeoutMs: 10_000 });
    h2.supervisor.start();
    void h2.supervisor.drain();
    h2.timers.advance(10_000);
    assert.equal(h2.children[0]!.kills, 1);
  });

  it('the drain timer is cleared when the child exits', async () => {
    const h = make({ drainTimeoutMs: 10_000 });
    h.supervisor.start();
    h.children[0]!.say({ type: 'ready' });
    const drained = h.supervisor.drain();
    h.children[0]!.exit(0);
    await drained;
    assert.equal(h.timers.pending, 0);
    assert.equal(h.children[0]!.kills, 0);
  });
});
