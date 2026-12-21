import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBus, failureCause } from '../src/bus.js';
import type { JobFailedEvent } from '../src/bus.js';

interface Events {
  a: { n: number };
}

describe('the message bus (FAC-47)', () => {
  it('delivers a published event to every subscriber of the topic', () => {
    const bus = createBus<Events>({ log: () => {} });
    const one: number[] = [];
    const two: number[] = [];
    bus.subscribe('a', (e) => void one.push(e.n));
    bus.subscribe('a', (e) => void two.push(e.n));
    bus.publish('a', { n: 1 });
    assert.deepEqual([one, two], [[1], [1]]);
  });

  it('unsubscribe stops delivery', () => {
    const bus = createBus<Events>({ log: () => {} });
    const seen: number[] = [];
    const off = bus.subscribe('a', (e) => void seen.push(e.n));
    bus.publish('a', { n: 1 });
    off();
    bus.publish('a', { n: 2 });
    assert.deepEqual(seen, [1]);
  });

  it('a handler that throws or rejects is logged; other handlers and the publisher go on', async () => {
    const logs: string[] = [];
    const bus = createBus<Events>({ log: (l) => logs.push(l) });
    const seen: number[] = [];
    bus.subscribe('a', () => {
      throw new Error('sync boom');
    });
    bus.subscribe('a', async () => {
      throw new Error('async boom');
    });
    bus.subscribe('a', (e) => void seen.push(e.n));
    bus.publish('a', { n: 7 });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(seen, [7]);
    assert.deepEqual(logs, ['bus a: handler failed — sync boom', 'bus a: handler failed — async boom']);
  });
});

describe('failureCause (FAC-47)', () => {
  const ending = (e: Partial<JobFailedEvent['ending']>): JobFailedEvent['ending'] => ({ kind: 'aborted', step: 's', reason: 'r', ...e });
  it('maps each ending', () => {
    assert.equal(failureCause(ending({ kind: 'completed' })), undefined);
    assert.equal(failureCause(ending({ kind: 'suspended' })), undefined);
    assert.equal(failureCause(ending({ kind: 'stopped', status: 'discarded' })), 'stopped');
    assert.equal(failureCause(ending({ kind: 'stopped', status: 'blocked' })), 'stopped');
    assert.equal(failureCause(ending({ reason: 'harness error in boom' })), 'exception');
    assert.equal(failureCause(ending({ reason: 'implement gave up: nope' })), 'agent-abort');
    assert.equal(failureCause(ending({ reason: 'tests failed' })), 'aborted');
  });
});
