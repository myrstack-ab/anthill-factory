import { TASK_OK, TASK_REMOVE, TASK_SUSPEND } from '../../src/channel/buttons.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ThreadRef } from '../../src/channel/channel.js';
import type { SubmitOutcome, TaskJob } from '../../src/dispatch/dispatcher.js';
import type { GithubIssue } from '../../src/git/issues.js';
import { SUBMITTED_LABEL } from '../../src/git/issues.js';
import { createIssueImporter, issueComment, startIssuePolling } from '../../src/intake/github-issues.js';
import type { IssueClient } from '../../src/intake/github-issues.js';
import { createThreadPipeline, fullMessage } from '../../src/pipeline/thread.js';
import { fakeProject, judged, makeFixture, pipelineDeps, scriptedAgents, writeThread } from '../fixture.js';
import type { Fixture } from '../fixture.js';
import { deferred, FakeTimers, flush } from '../watch/fakes.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const ISSUE: GithubIssue = { number: 7, title: 'Greet the world', body: 'Say hello to everyone.', url: 'https://github.com/owner/fake/issues/7', labels: ['READY'] };
const PROJECT = fakeProject({ githubIssues: { enabled: true, label: 'READY', intervalMinutes: 5 } });

async function rig(label: string, options: { outcome?: SubmitOutcome; failSide?: boolean; project?: typeof PROJECT } = {}) {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  let current: GithubIssue[] = [ISSUE];
  const calls: string[] = [];
  const listArgs: [string, string][] = [];
  const opened: ThreadRef[] = [];
  const jobs: TaskJob[] = [];
  const fail = (): void => {
    if (options.failSide) throw new Error('offline');
  };
  const issues: IssueClient = {
    async get(_repo, n) {
      const found = current.find((i) => i.number === n);
      if (found === undefined) throw new Error('not found');
      return found;
    },
    async list(repo, lbl) {
      listArgs.push([repo, lbl]);
      return current;
    },
    ensureLabel: async () => void calls.push('ensure'),
    async addLabel(_r, n, l) {
      calls.push(`label ${n} ${l}`);
      fail();
    },
    async comment(_r, n, body) {
      calls.push(`comment ${n}\n${body}`);
      fail();
    },
  };
  const channel = {
    ...fx.channel,
    async open(channelId: string): Promise<ThreadRef> {
      const thread = { channel: channelId, threadTs: `1800000000.00000${opened.length + 1}` };
      opened.push(thread);
      return thread;
    },
  };
  const importer = createIssueImporter({
    project: options.project ?? PROJECT,
    channel,
    tasks: fx.tasks,
    slackChannel: 'C0PROJECT',
    issues,
    dispatch: (job) => {
      jobs.push(job);
      return options.outcome ?? 'queued';
    },
    dispatchState: () => ({ ongoing: 2, concurrency: 2, pending: 1 }),
    log: () => {},
  });
  return { fx, importer, calls, listArgs, opened, jobs, channel, set: (i: GithubIssue[]) => void (current = i) };
}

describe('GitHub issues import (FAC-35)', () => {
  it('files one task per issue in its own thread, once, and lists with the repo and label', async () => {
    const r = await rig('issues-import');
    const first = await r.importer.poll();
    assert.deepEqual(first.imported, ['FAC-1']);
    assert.deepEqual(r.listArgs, [['owner/fake', 'READY']]);
    const task = await r.fx.tasks.read('FAC-1');
    assert.equal(task.issue, 'owner/fake#7');
    assert.equal(task.type, 'feature');
    assert.equal(task.source, `slack:C0PROJECT/${r.opened[0]!.threadTs}/${r.opened[0]!.threadTs}`);
    assert.match(task.description, /Say hello to everyone\./);
    assert.deepEqual(r.jobs, [{ taskId: 'FAC-1', thread: r.opened[0] }]);
    const prompts = r.fx.channel.posts.filter((p) => p.thread.threadTs === r.opened[0]!.threadTs && /^Filed FAC-1 /.test(p.text));
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0]!.buttons?.map((b) => [b.actionId, b.label]), [[TASK_SUSPEND, 'Suspend'], [TASK_REMOVE, 'Remove'], [TASK_OK, 'OK']]);

    const second = await r.importer.poll();
    assert.deepEqual(second.imported, []);
    assert.equal((await r.fx.tasks.list()).length, 1);
    assert.equal(r.opened.length, 1);
  });

  it('skips an issue that already carries the submitted label', async () => {
    const r = await rig('issues-submitted');
    r.set([{ ...ISSUE, labels: ['READY', SUBMITTED_LABEL] }]);
    const result = await r.importer.poll();
    assert.deepEqual(result.imported, []);
    assert.equal(result.skipped, 1);
  });

  it('labels and comments on the issue after import', async () => {
    const r = await rig('issues-comment');
    await r.importer.poll();
    assert.deepEqual(r.calls.slice(0, 2), ['ensure', `label 7 ${SUBMITTED_LABEL}`]);
    const comment = r.calls[2]!;
    assert.match(comment, /^comment 7/);
    assert.match(comment, /FAC-1/);
    assert.match(comment, /later edits.*will not be honored/s);
    assert.match(comment, /canonical/);
  });

  it('issueComment covers the queued and full outcomes', () => {
    assert.match(issueComment('FAC-1', 'queued'), /dispatched automatically/);
    assert.match(issueComment('FAC-1', 'full'), /needs someone to start it/);
    assert.match(issueComment('FAC-1', 'full'), /will not be honored/);
  });

  it('a failure to label or comment does not lose the task, and is logged on it', async () => {
    const r = await rig('issues-side-fail', { failSide: true });
    await r.importer.poll();
    const task = await r.fx.tasks.read('FAC-1');
    assert.equal(r.jobs.length, 1);
    assert.ok(task.log.some((l) => /issue label failed: offline/.test(l)));
    assert.ok(task.log.some((l) => /issue comment failed: offline/.test(l)));
  });

  it('later changes to the issue do not alter the task', async () => {
    const r = await rig('issues-edit');
    await r.importer.poll();
    const before = await r.fx.tasks.read('FAC-1');
    r.set([{ ...ISSUE, title: 'Something else', body: 'Changed', labels: ['READY', 'bug'] }]);
    await r.importer.poll();
    const after = await r.fx.tasks.read('FAC-1');
    assert.equal(after.title, before.title);
    assert.equal(after.description, before.description);
    assert.equal((await r.fx.tasks.list()).length, 1);
  });

  it('a full dispatch blocks the task and posts the full message in its thread', async () => {
    const r = await rig('issues-full', { outcome: 'full' });
    await r.importer.poll();
    assert.equal((await r.fx.tasks.read('FAC-1')).status, 'blocked');
    assert.ok(r.fx.channel.posts.some((p) => p.thread.threadTs === r.opened[0]!.threadTs && p.text === fullMessage('FAC-1', 2, 2, 1)));
    assert.match(r.calls.join('\n'), /needs someone to start it/);
  });

  it('the task then runs the judge first and posts to the opened thread', async () => {
    const r = await rig('issues-judge');
    await r.importer.poll();
    await writeThread(r.fx, []);
    const agents = scriptedAgents().queue('judge', judged(false));
    const pipeline = createThreadPipeline({ ...pipelineDeps(r.fx, agents, PROJECT), channel: r.channel });
    const ran = await pipeline.taskPipeline.run('FAC-1', r.opened[0]!);
    assert.equal(ran.ending.kind === 'aborted' && ran.ending.reason.startsWith('harness'), false, JSON.stringify(ran.ending));
    assert.equal(agents.order()[0], 'judge');
    assert.ok(r.fx.channel.posts.some((p) => p.thread.threadTs === r.opened[0]!.threadTs && p.text.includes('FAC-1')));
  });
});

describe('issue polling loop (FAC-35)', () => {
  it('polls now and after each interval, never two at once, and stop waits', async () => {
    const timers = new FakeTimers();
    const gate = deferred<void>();
    let polls = 0;
    const importer = {
      async poll() {
        polls += 1;
        if (polls === 1) await gate.promise;
        return { imported: [], skipped: 0, errors: [] };
      },
    };
    const poller = startIssuePolling(importer, 60_000, timers, () => {});
    assert.equal(polls, 1);
    timers.advance(120_000);
    assert.equal(polls, 1, 'no timer while a poll is in flight');
    gate.resolve();
    await flush();
    assert.deepEqual(timers.delays, [60_000]);
    timers.advance(60_000);
    assert.equal(polls, 2);
    await flush();
    await poller.stop();
    assert.equal(timers.pending, 0);
  });
});

describe('GitHub issue import on request (FAC-11)', () => {
  const PLAIN: GithubIssue = { ...ISSUE, labels: ['docs'] };

  it('imports an issue without the auto-import label', async () => {
    const r = await rig('issues-one');
    r.set([PLAIN]);
    const result = await r.importer.importOne(7);
    assert.equal(result.kind, 'imported');
    assert.equal((result as { taskId: string }).taskId, 'FAC-1');
    assert.equal((await r.fx.tasks.read('FAC-1')).issue, 'owner/fake#7');
    assert.equal(r.opened.length, 1);
    assert.deepEqual(r.jobs, [{ taskId: 'FAC-1', thread: r.opened[0] }]);
    assert.ok(r.calls.includes(`label 7 ${SUBMITTED_LABEL}`));
    assert.ok(r.calls.some((c) => c.startsWith('comment 7')));
    assert.deepEqual(r.listArgs, []);
  });

  it('an issue that is already a task returns existing, without a duplicate', async () => {
    const r = await rig('issues-one-existing');
    await r.importer.poll();
    assert.deepEqual(await r.importer.importOne(7), { kind: 'existing', taskId: 'FAC-1' });
    assert.equal((await r.fx.tasks.list()).length, 1);
    assert.equal(r.opened.length, 1);
  });

  it('skips an issue with the submitted label or a closed issue', async () => {
    const r = await rig('issues-one-skip');
    r.set([{ ...PLAIN, labels: [SUBMITTED_LABEL] }]);
    assert.equal((await r.importer.importOne(7)).kind, 'skipped');
    r.set([{ ...PLAIN, state: 'closed' }]);
    assert.equal((await r.importer.importOne(7)).kind, 'skipped');
    assert.equal((await r.fx.tasks.list()).length, 0);
  });

  it('returns failed when not configured or the fetch fails', async () => {
    const off = await rig('issues-one-off', { project: fakeProject({ githubIssues: { enabled: false, label: 'READY', intervalMinutes: 5 } }) });
    const a = await off.importer.importOne(7);
    assert.equal(a.kind, 'failed');
    assert.match((a as { error: string }).error, /not configured/);
    const r = await rig('issues-one-missing');
    const b = await r.importer.importOne(99);
    assert.equal(b.kind, 'failed');
    assert.match((b as { error: string }).error, /could not fetch/);
  });

  it('the poll still lists with the configured label', async () => {
    const r = await rig('issues-one-poll');
    await r.importer.poll();
    assert.deepEqual(r.listArgs, [['owner/fake', 'READY']]);
  });
});
