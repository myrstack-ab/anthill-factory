import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseJobFile } from '../../src/jobs/job.js';
import type { JobDefinition } from '../../src/jobs/job.js';
import { startJobScheduler } from '../../src/jobs/scheduler.js';
import { FakeTimers } from '../watch/fakes.js';

const job = (name: string, schedule = 'hourly'): JobDefinition =>
  parseJobFile(`---\nschedule: ${schedule}\noutcomes:\n  report: optional\ntoken-budget: 10\n---\nGo.`, `/p/${name}.md`, 'fake');

const settle = (): Promise<void> => new Promise((done) => setImmediate(done));

describe('job scheduler (FAC-71, spec §17)', () => {
  it('runs a due job once per due time, on the minute tick', async () => {
    const timers = new FakeTimers();
    let clock = Date.parse('2026-01-01T10:30:00Z');
    const ran: string[] = [];
    const scheduler = startJobScheduler({
      jobs: [job('a')],
      timers,
      now: () => new Date(clock),
      run: async (j) => void ran.push(j.name),
      resumeDue: async () => undefined,
      log: () => undefined,
    });
    await settle();
    assert.deepEqual(ran, []);
    clock = Date.parse('2026-01-01T10:59:00Z');
    timers.advance(60_000);
    await settle();
    assert.deepEqual(ran, []);
    clock = Date.parse('2026-01-01T11:00:00Z');
    timers.advance(60_000);
    await settle();
    assert.deepEqual(ran, ['a']);
    clock = Date.parse('2026-01-01T11:01:00Z');
    timers.advance(60_000);
    await settle();
    assert.deepEqual(ran, ['a']);
    await scheduler.stop();
  });

  it('does not run a job again while it runs, and runs jobs one at a time', async () => {
    const timers = new FakeTimers();
    let clock = Date.parse('2026-01-01T10:30:00Z');
    const events: string[] = [];
    let release: () => void = () => undefined;
    const scheduler = startJobScheduler({
      jobs: [job('a'), job('b')],
      timers,
      now: () => new Date(clock),
      run: async (j) => {
        events.push(`start ${j.name}`);
        if (j.name === 'a') await new Promise<void>((done) => (release = done));
        events.push(`end ${j.name}`);
      },
      resumeDue: async () => undefined,
      log: () => undefined,
    });
    await settle();
    clock = Date.parse('2026-01-01T11:00:00Z');
    timers.advance(60_000);
    await settle();
    assert.deepEqual(events, ['start a']);
    timers.advance(3_600_000);
    await settle();
    assert.deepEqual(events, ['start a'], 'no tick while a run is in flight');
    release();
    await settle();
    await settle();
    assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b']);
    await scheduler.stop();
  });

  it('calls resumeDue every tick', async () => {
    const timers = new FakeTimers();
    let resumes = 0;
    const scheduler = startJobScheduler({
      jobs: [job('a')],
      timers,
      now: () => new Date('2026-01-01T10:30:00Z'),
      run: async () => undefined,
      resumeDue: async () => void resumes++,
      log: () => undefined,
    });
    await settle();
    timers.advance(60_000);
    await settle();
    assert.equal(resumes, 2);
    await scheduler.stop();
    assert.equal(timers.pending, 0);
  });
});
