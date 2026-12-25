import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextRun, parseSchedule } from '../../src/jobs/schedule.js';

const at = (s: string): Date => new Date(s);
const next = (expr: string, after: string): string => nextRun(parseSchedule(expr), at(after)).toISOString();

describe('schedule parser (FAC-71, spec §17)', () => {
  it('accepts the shortcuts and their @ aliases', () => {
    assert.equal(next('hourly', '2026-01-01T10:30:00Z'), '2026-01-01T11:00:00.000Z');
    assert.equal(next('@hourly', '2026-01-01T10:30:00Z'), '2026-01-01T11:00:00.000Z');
    assert.equal(next('daily', '2026-01-01T10:30:00Z'), '2026-01-02T00:00:00.000Z');
    assert.equal(next('@daily', '2026-01-01T10:30:00Z'), '2026-01-02T00:00:00.000Z');
    // 2026-01-01 is a Thursday; the next Sunday is the 4th.
    assert.equal(next('weekly', '2026-01-01T10:30:00Z'), '2026-01-04T00:00:00.000Z');
    assert.equal(next('@weekly', '2026-01-01T10:30:00Z'), '2026-01-04T00:00:00.000Z');
  });

  it('returns a time strictly after the given one', () => {
    assert.equal(next('hourly', '2026-01-01T10:00:00Z'), '2026-01-01T11:00:00.000Z');
    assert.equal(next('*/15 * * * *', '2026-01-01T10:14:59Z'), '2026-01-01T10:15:00.000Z');
    assert.equal(next('*/15 * * * *', '2026-01-01T10:15:00Z'), '2026-01-01T10:30:00.000Z');
  });

  it('computes cron expressions', () => {
    // Friday 2026-01-02 09:00 is the next weekday run after Thursday 09:00.
    assert.equal(next('0 9 * * 1-5', '2026-01-01T09:00:00Z'), '2026-01-02T09:00:00.000Z');
    assert.equal(next('0 9 * * 1-5', '2026-01-02T09:00:00Z'), '2026-01-05T09:00:00.000Z');
    assert.equal(next('30 2 1,15 * *', '2026-01-02T00:00:00Z'), '2026-01-15T02:30:00.000Z');
    assert.equal(next('0 0 * * 7', '2026-01-01T00:00:00Z'), '2026-01-04T00:00:00.000Z');
  });

  it('rolls over months and years', () => {
    assert.equal(next('0 0 1 * *', '2026-12-31T23:59:00Z'), '2027-01-01T00:00:00.000Z');
    assert.equal(next('0 0 29 2 *', '2026-03-01T00:00:00Z'), '2028-02-29T00:00:00.000Z');
    assert.equal(next('5 4 * 6 *', '2026-07-01T00:00:00Z'), '2027-06-01T04:05:00.000Z');
  });

  it('matches day-of-month or day-of-week when both are restricted', () => {
    // The 13th or any Friday.
    assert.equal(next('0 0 13 * 5', '2026-01-01T00:00:00Z'), '2026-01-02T00:00:00.000Z');
    assert.equal(next('0 0 13 * 5', '2026-01-09T00:00:00Z'), '2026-01-13T00:00:00.000Z');
  });

  it('rejects invalid expressions', () => {
    for (const bad of ['', '   ', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 * ', '* * * * 8', '*/0 * * * *', '5-1 * * * *', 'mon * * * *', '* * * jan *', 'monthly', '1,,2 * * * *', '1-2-3 * * * *', '*/x * * * *', '0 0 30 2 *']) {
      assert.throws(() => parseSchedule(bad), Error, `should reject ${JSON.stringify(bad)}`);
    }
  });
});
