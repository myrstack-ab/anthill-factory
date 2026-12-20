import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FETCH_FAILURES_BEFORE_ALERT, STUCK_REMINDER_MS, createUpdateHealth } from '../../src/watch/health.js';
import type { CheckResult, SkipReason } from '../../src/watch/updater.js';

function setup() {
  const notices: string[] = [];
  let time = 0;
  const health = createUpdateHealth({
    notify: async (text) => {
      notices.push(text);
    },
    now: () => time,
  });
  return {
    notices,
    health,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

const skip = (reason: SkipReason, detail?: string): CheckResult => (detail === undefined ? { kind: 'skip', reason } : { kind: 'skip', reason, detail });

describe('update health alerts (WATCH_SPEC §6)', () => {
  it('each blocking reason alerts once with its detail and a remedy', async () => {
    for (const reason of ['git-failed', 'detached', 'no-upstream', 'diverged', 'dirty'] as const) {
      const h = setup();
      await h.health.observe(skip(reason, `detail of ${reason}`));
      await h.health.observe(skip(reason, `detail of ${reason}`));
      assert.equal(h.notices.length, 1, `${reason}: ${h.notices.join('\n')}`);
      assert.ok(h.notices[0]!.includes('not updating') && h.notices[0]!.includes(`detail of ${reason}`) && h.notices[0]!.includes('To fix:'), h.notices[0]);
    }
  });

  it('up-to-date, refused and refused-before never alert', async () => {
    const h = setup();
    await h.health.observe(skip('up-to-date'));
    await h.health.observe(skip('refused-before'));
    await h.health.observe({ kind: 'refused', sha: 'abc', command: 'npm test', logFile: '/x' });
    await h.health.observe({ kind: 'applied', from: 'a', to: 'b', npmCi: false, watchChanged: false });
    assert.equal(h.notices.length, 0);
  });

  it('leaving a blocking state notifies that updates resume, once', async () => {
    const h = setup();
    await h.health.observe(skip('diverged', 'ahead'));
    await h.health.observe(skip('up-to-date'));
    await h.health.observe(skip('up-to-date'));
    assert.equal(h.notices.length, 2, h.notices.join('\n'));
    assert.ok(h.notices[1]!.includes('updating again') && h.notices[1]!.includes('diverged'), h.notices[1]);
  });

  it('switching to another blocking reason alerts again', async () => {
    const h = setup();
    await h.health.observe(skip('diverged', 'ahead'));
    await h.health.observe(skip('dirty', 'uncommitted'));
    assert.equal(h.notices.length, 2);
    assert.ok(h.notices[1]!.includes('uncommitted'));
  });

  it('staying stuck repeats the alert every reminder interval', async () => {
    const h = setup();
    await h.health.observe(skip('dirty', 'uncommitted'));
    h.advance(STUCK_REMINDER_MS - 1);
    await h.health.observe(skip('dirty', 'uncommitted'));
    assert.equal(h.notices.length, 1);
    h.advance(1);
    await h.health.observe(skip('dirty', 'uncommitted'));
    assert.equal(h.notices.length, 2);
    assert.ok(h.notices[1]!.includes('still not updating'), h.notices[1]);
  });

  it('a failed fetch alerts only after several in a row', async () => {
    const h = setup();
    for (let i = 1; i < FETCH_FAILURES_BEFORE_ALERT; i += 1) await h.health.observe(skip('fetch-failed', 'no network'));
    assert.equal(h.notices.length, 0);
    await h.health.observe(skip('up-to-date'));
    for (let i = 1; i < FETCH_FAILURES_BEFORE_ALERT; i += 1) await h.health.observe(skip('fetch-failed', 'no network'));
    assert.equal(h.notices.length, 0, 'a success in between resets the count');
    await h.health.observe(skip('fetch-failed', 'no network'));
    assert.equal(h.notices.length, 1);
    assert.ok(h.notices[0]!.includes('no network'));
  });

  it('a failed apply changes nothing: it is notified by the cycle itself', async () => {
    const h = setup();
    await h.health.observe(skip('dirty', 'uncommitted'));
    await h.health.observe({ kind: 'failed', from: 'a', to: 'b', error: 'npm ci failed' });
    await h.health.observe(skip('dirty', 'uncommitted'));
    assert.equal(h.notices.length, 1);
  });
});
