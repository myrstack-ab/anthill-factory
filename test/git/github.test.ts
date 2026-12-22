import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { approvePullRequest, createPullRequestStatusReader, listMergedPullRequests, listOpenPullRequests, mergePullRequest, readPullRequestChanges, summarizePullRequestStatus } from '../../src/git/github.js';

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

  it('listMergedPullRequests lists merged pull requests (FAC-50)', async () => {
    const commands: string[] = [];
    const prs = await listMergedPullRequests('o/r', async (command) => {
      commands.push(command);
      return { exitCode: 0, output: JSON.stringify([{ ...base, state: 'MERGED', mergeable: 'UNKNOWN', statusCheckRollup: [], headRefName: 'factory/FAC-1-x', headRefOid: 'abc', isCrossRepository: true }]), timedOut: false };
    });
    assert.match(commands[0]!, /^gh pr list --repo \S+ --state merged --limit 100 --json [\w,]+$/);
    assert.equal(prs[0]!.state, 'MERGED');
    assert.equal(prs[0]!.branch, 'factory/FAC-1-x');
    assert.equal(prs[0]!.crossRepository, true);
    await assert.rejects(() => listMergedPullRequests('o/r', async () => ({ exitCode: 1, output: 'boom', timedOut: false })), /pr list failed/);
  });

  it('reads a pull request changelist, one JSON object per line (FAC-32)', async () => {
    const ok = (output: string) => ({ exitCode: 0, output, timedOut: false });
    const commands: string[] = [];
    const changes = await readPullRequestChanges('o/r', '#7', async (command) => {
      commands.push(command);
      if (command.startsWith('gh pr view')) return ok(JSON.stringify({ number: 7, url: base.url, state: 'OPEN', isDraft: false, headRefOid: 'abc', changedFiles: 2, body: 'B' }));
      return ok('{"filename":"a.md","previous_filename":null}\n{"filename":"b.md","previous_filename":"b.ts"}\n');
    });
    assert.match(commands[0]!, /^gh pr view '7' --repo 'o\/r' --json number,url,state,isDraft,headRefOid,changedFiles,body$/);
    assert.match(commands[1]!, /^gh api --paginate \S*repos\/o\/r\/pulls\/7\/files\S* --jq /);
    assert.deepEqual(changes.files, [{ path: 'a.md' }, { path: 'b.md', previousPath: 'b.ts' }]);
    assert.equal(changes.headSha, 'abc');
    assert.equal(changes.body, 'B');
    await assert.rejects(() => readPullRequestChanges('o/r', '7', async () => ({ exitCode: 1, output: 'boom', timedOut: false })), /failed/);
  });

  it('approves and squash-merges with the head commit (FAC-32)', async () => {
    const commands: string[] = [];
    const run = async (command: string) => (commands.push(command), { exitCode: 0, output: '', timedOut: false });
    await approvePullRequest('o/r', 7, 'why', run);
    await mergePullRequest('o/r', 7, 'abc', run);
    assert.match(commands[0]!, /^gh pr review 7 --repo \S+ --approve --body /);
    assert.match(commands[1]!, /^gh pr merge 7 --repo \S+ --squash --match-head-commit 'abc'$/);
  });

  it('throws when the command fails', async () => {
    const reader = createPullRequestStatusReader('o/r', async () => ({ exitCode: 1, output: 'boom' }) as never);
    await assert.rejects(() => reader(base.url, '/tmp', 1000), /gh pr view failed/);
  });
});
