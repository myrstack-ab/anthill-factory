import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createPullRequestStatusReader, listOpenPullRequests,summarizePullRequestStatus } from '../../src/git/github.js';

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

  it('listOpenPullRequests runs one read-only list and maps the fields (FAC-8)', async () => {
    const commands: string[] = [];
    const prs = await listOpenPullRequests('o/r', async (command) => {
      commands.push(command);
      return { exitCode: 0, output: JSON.stringify([{ ...base, mergeable: 'CONFLICTING', statusCheckRollup: [], headRefName: 'factory/FAC-1-x', headRefOid: 'abc', isCrossRepository: false }]), timedOut: false };
    });
    assert.equal(commands.length, 1);
    assert.match(commands[0]!, /^gh pr list --repo \S+ --state open --limit 100 --json [\w,]+$/);
    assert.equal(prs[0]!.branch, 'factory/FAC-1-x');
    assert.equal(prs[0]!.headSha, 'abc');
    assert.equal(prs[0]!.crossRepository, false);
    assert.equal(prs[0]!.conflicts, true);
    await assert.rejects(() => listOpenPullRequests('o/r', async () => ({ exitCode: 1, output: 'boom', timedOut: false })), /pr list failed/);
  });

  it('throws when the command fails', async () => {
    const reader = createPullRequestStatusReader('o/r', async () => ({ exitCode: 1, output: 'boom' }) as never);
    await assert.rejects(() => reader(base.url, '/tmp', 1000), /gh pr view failed/);
  });
});
