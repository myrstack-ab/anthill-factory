import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { acceptVerdictOf, decide, reviewPullRequest } from '../../src/pr-review/gate.js';
import type { AutoMergeSettings } from '../../src/config.js';
import { fakeProject } from '../fixture.js';
import { fakeReview } from './fake.js';

import { DOCS } from './fake.js';
const CODE = [{ path: 'README.md' }, { path: 'src/a.ts' }];

const fake = fakeReview;

const project = (autoMerge?: AutoMergeSettings) => fakeProject(autoMerge === undefined ? {} : { pullRequests: { autoMerge } });
const approveMode: AutoMergeSettings = { mode: 'explicit_approve', rules: ['docs-only'] };
const denyMode: AutoMergeSettings = { mode: 'explicit_deny', rules: ['docs-only'] };

describe('PR review gate (FAC-32)', () => {
  it('decide: explicit_approve needs a passing rule; explicit_deny needs no failing rule', () => {
    assert.equal(decide(DOCS, approveMode).eligible, true);
    assert.equal(decide(CODE, approveMode).eligible, false);
    assert.equal(decide([], approveMode).eligible, false);
    assert.equal(decide(DOCS, denyMode).eligible, true);
    assert.equal(decide(CODE, denyMode).eligible, false);
  });

  it('merges an eligible PR in both modes, approving first and matching the head', async () => {
    for (const mode of [approveMode, denyMode]) {
      const { gh, calls } = fake();
      const result = await reviewPullRequest(gh, project(mode), '7');
      assert.equal(result.outcome, 'merged');
      assert.deepEqual(calls, ['read', 'approve', 'merge abc']);
    }
  });

  it('uses the default settings without a pull-requests block', async () => {
    const { gh, calls } = fake();
    assert.equal((await reviewPullRequest(gh, project(), '7')).outcome, 'merged');
    assert.deepEqual(calls, ['read', 'approve', 'merge abc']);
  });

  it('leaves an ineligible, draft, closed or incomplete PR untouched', async () => {
    for (const mode of [approveMode, denyMode]) {
      const cases = [fake(CODE), fake([]), fake(DOCS, { draft: true }), fake(DOCS, { state: 'CLOSED' }), fake(DOCS, { changedFiles: 5 })];
      for (const { gh, calls } of cases) {
        const result = await reviewPullRequest(gh, project(mode), '7');
        assert.equal(result.outcome, 'ineligible');
        assert.ok(result.reasons.length > 0);
        assert.deepEqual(calls, ['read']);
      }
    }
  });

  it('merges after an own-PR approve refusal, and does not merge after another approve failure', async () => {
    const own = fake(DOCS, {}, { exitCode: 1, output: 'Review Can not approve your own pull request', timedOut: false });
    assert.equal((await reviewPullRequest(own.gh, project(), '7')).outcome, 'merged');
    const other = fake(DOCS, {}, { exitCode: 1, output: 'forbidden', timedOut: false });
    const result = await reviewPullRequest(other.gh, project(), '7');
    assert.equal(result.outcome, 'failed');
    assert.deepEqual(other.calls, ['read', 'approve']);
  });

  it('reads the acceptance verdict from the report section only', () => {
    const body = (v: string) => `# T\n\n## Acceptance test\n\nVerdict: ${v}\n\nPassed: x\n\n## Other\n`;
    for (const v of ['pass', 'fail', 'blocked', 'skipped', 'none']) assert.equal(acceptVerdictOf(body(v)), v);
    assert.equal(acceptVerdictOf(''), 'missing');
    assert.equal(acceptVerdictOf(body('maybe')), 'missing');
    assert.equal(acceptVerdictOf('## Acceptance test\n\nnothing\n\n## Other\nVerdict: pass\n'), 'missing');
    assert.equal(acceptVerdictOf('## Other\nVerdict: pass\n'), 'missing');
  });

  it('auto-merges only on an acceptance pass (or no accept step / accept disabled)', async () => {
    const body = (v: string) => `## Acceptance test\n\nVerdict: ${v}\n`;
    for (const v of ['pass', 'none']) {
      const { gh } = fake(DOCS, { body: body(v) });
      assert.equal((await reviewPullRequest(gh, project(), '7')).outcome, 'merged', v);
    }
    for (const b of [body('fail'), body('blocked'), body('skipped'), '', 'no section']) {
      const { gh, calls } = fake(DOCS, { body: b });
      const result = await reviewPullRequest(gh, project(), '7');
      assert.equal(result.outcome, 'ineligible', b);
      assert.match(result.reasons.join(' '), /acceptance/);
      assert.deepEqual(calls, ['read']);
    }
    const off = fakeProject({ accept: { enabled: false, kind: 'cli', readyTimeoutSeconds: 60, notes: '' } });
    const { gh } = fake(DOCS, { body: '' });
    assert.equal((await reviewPullRequest(gh, off, '7')).outcome, 'merged');
  });

  it('imports no agent module or SDK', () => {
    for (const f of readdirSync('src/pr-review')) {
      const text = readFileSync(`src/pr-review/${f}`, 'utf8');
      assert.doesNotMatch(text, /from '[^']*(agents|claude-agent-sdk|steps)[^']*'/, f);
    }
  });
});
