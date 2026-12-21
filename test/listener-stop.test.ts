import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { stopListener } from '../src/listener-stop.js';
import type { ListenerStopDeps } from '../src/listener-stop.js';
import { deferred, flush } from './watch/fakes.js';

function harness(announceOffline?: () => Promise<void>) {
  const events: string[] = [];
  const gate = deferred();
  const deps: ListenerStopDeps = {
    listener: {
      queue: { pending: 0, idle: async () => void events.push('queue.idle') },
      stop: async () => void events.push('listener.stop'),
      drain: async () => void events.push('listener.drain'),
      disconnect: async () => void events.push('listener.disconnect'),
    },
    pollers: [{ stop: async () => void events.push('poller.stop') }],
    dispatcher: {
      drain: () => [],
      idle: async () => {
        events.push('dispatcher.idle');
        await gate.promise;
      },
    },
    sessions: { suspend: async () => void events.push('sessions.suspend') },
    deferTask: async () => {},
    deferredTasksFile: 'x',
    out: (line) => {
      if (line === 'drained') events.push('out drained');
    },
    sendToParent: async (m) => void events.push(`parent ${m.type}`),
    announceOffline:
      announceOffline ??
      (async () => {
        events.push('offline');
      }),
  };
  return { events, gate, deps };
}

describe('listener stop posts factory offline (FAC-37)', () => {
  it('drain: offline after in-flight work and before drained', async () => {
    const h = harness();
    const done = stopListener('drain', h.deps);
    await flush();
    assert.ok(!h.events.includes('offline'));
    h.gate.resolve();
    await done;
    assert.deepEqual(h.events, ['poller.stop', 'listener.drain', 'sessions.suspend', 'dispatcher.idle', 'listener.disconnect', 'offline', 'out drained', 'parent drained']);
  });

  it('drain: the Slack connection stays open until the task runs have ended (WATCH_SPEC §2)', async () => {
    const h = harness();
    const done = stopListener('restart', h.deps);
    await flush();
    assert.ok(h.events.includes('dispatcher.idle'));
    assert.ok(!h.events.includes('listener.disconnect'), 'disconnected while a task run was still going');
    h.gate.resolve();
    await done;
    assert.ok(h.events.indexOf('listener.disconnect') < h.events.indexOf('parent drained'));
  });

  it('signal: offline after the queue and dispatcher are idle', async () => {
    const h = harness();
    h.gate.resolve();
    await stopListener('signal', h.deps);
    assert.deepEqual(h.events, ['poller.stop', 'listener.stop', 'queue.idle', 'sessions.suspend', 'dispatcher.idle', 'offline']);
  });

  it('restart: drains without an offline post', async () => {
    const h = harness();
    h.gate.resolve();
    await stopListener('restart', h.deps);
    assert.ok(!h.events.includes('offline'));
    assert.ok(h.events.includes('parent drained'));
  });

  it('a failing offline post does not block the stop', async () => {
    const h = harness(async () => {
      throw new Error('slack down');
    });
    h.gate.resolve();
    await stopListener('drain', h.deps);
    assert.ok(h.events.includes('parent drained'));
  });
});
