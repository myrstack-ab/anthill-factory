import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createPullRequestStatusReader, summarizePullRequestStatus } from '../../src/git/github.js';

const base = { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', isDraft: false, mergeStateStatus: 'DIRTY', reviewDecision: '' };

describe('summarizePullRequestStatus (FAC-25)', () => {
  it('classifies check runs and status contexts', () => {
    const status = summarizePullRequestStatus({
      ...base,
      mergeable: 'CONFLICTING',
      statusCheckRollup: [
        { name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'slow', status: 'IN_PROGRESS', conclusion: null },
        { context: 'legacy/status', state: 'ERROR' },
        { context: 'other/status', state: 'PENDING' },
        { context: 'fine/status', state: 'SUCCESS' },
      ],
    });
    assert.deepEqual(status.checks, { failing: ['ci', 'legacy/status'], pending: ['slow', 'other/status'], passed: 2 });
    assert.equal(status.conflicts, true);
    assert.equal(status.reviewDecision, null);
    assert.equal(status.mergeState, 'DIRTY');
  });

  it('maps mergeable to the conflict flag', () => {
    assert.equal(summarizePullRequestStatus({ ...base, mergeable: 'MERGEABLE', statusCheckRollup: [] }).conflicts, false);
    assert.equal(summarizePullRequestStatus({ ...base, mergeable: 'UNKNOWN' }).conflicts, 'unknown');
  });
});

describe('createPullRequestStatusReader (FAC-25)', () => {
  it('only runs read-only pr view commands', async () => {
    const commands: string[] = [];
    const reader = createPullRequestStatusReader('o/r', async (command) => {
      commands.push(command);
      return { exitCode: 0, output: JSON.stringify({ ...base, mergeable: 'MERGEABLE' }) } as never;
    });
    const status = await reader(base.url, '/tmp', 1000);
    assert.equal(status.number, 7);
    assert.ok(commands.length > 0);
    for (const command of commands) assert.match(command, /^gh pr view \S+ --repo \S+ --json [\w,]+$/);
  });

  it('throws when the command fails', async () => {
    const reader = createPullRequestStatusReader('o/r', async () => ({ exitCode: 1, output: 'boom' }) as never);
    await assert.rejects(() => reader(base.url, '/tmp', 1000), /gh pr view failed/);
  });
});
