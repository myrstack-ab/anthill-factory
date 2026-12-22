import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { orderSection } from '../../src/agents/prompt.js';
import type { PrWatchTrigger, PrWatchTriggerSettings } from '../../src/config.js';
import type { TaskJob } from '../../src/dispatch/dispatcher.js';
import type { PrReviewResult } from '../../src/pr-review/gate.js';
import type { WatchedPullRequest } from '../../src/git/github.js';
import { classifyPullRequest, createPrWatcher, factoryTaskOf, startPrWatching } from '../../src/pr-watch/watcher.js';
import { createTaskStore } from '../../src/tasks/store.js';
import type { TaskStore } from '../../src/tasks/store.js';
import { readOrder } from '../../src/work/order.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { fakeProject } from '../fixture.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const URL = 'https://github.com/owner/fake/pull/7';
const THREAD = { channel: 'C1', threadTs: '1.1' };

function pr(overrides: Partial<WatchedPullRequest> = {}): WatchedPullRequest {
  return {
    url: URL,
    number: 7,
    state: 'OPEN',
    draft: false,
    conflicts: false,
    mergeState: 'CLEAN',
    reviewDecision: null,
    checks: { failing: [], pending: [], passed: 2 },
    branch: 'factory/FAC-1-thing',
    headSha: 'sha1',
    crossRepository: false,
    ...overrides,
  };
}

describe('classifyPullRequest (FAC-8)', () => {
  it('classifies conflict, failing checks, green and none', () => {
    assert.equal(classifyPullRequest(pr({ conflicts: true })), 'conflict');
    assert.equal(classifyPullRequest(pr({ checks: { failing: ['ci'], pending: [], passed: 0 } })), 'checks-failed');
    assert.equal(classifyPullRequest(pr()), 'green');
    assert.equal(classifyPullRequest(pr({ conflicts: true, checks: { failing: ['ci'], pending: [], passed: 0 } })), 'conflict');
    assert.equal(classifyPullRequest(pr({ checks: { failing: [], pending: ['ci'], passed: 0 } })), 'none');
    assert.equal(classifyPullRequest(pr({ conflicts: 'unknown' })), 'none');
    assert.equal(classifyPullRequest(pr({ draft: true })), 'none');
    assert.equal(classifyPullRequest(pr({ state: 'MERGED' })), 'none');
  });

  it('factoryTaskOf reads the task id from the branch', () => {
    assert.equal(factoryTaskOf(pr(), 'FAC'), 'FAC-1');
    assert.equal(factoryTaskOf(pr({ branch: 'feature/FAC-1-x' }), 'FAC'), undefined);
    assert.equal(factoryTaskOf(pr({ crossRepository: true }), 'FAC'), undefined);
  });
});

describe('createPrWatcher (FAC-8)', () => {
  let home: string;
  let tasks: TaskStore;
  let jobs: TaskJob[];
  let posts: string[];
  let prs: WatchedPullRequest[];
  let mergedPrs: WatchedPullRequest[];
  let listMerged: (() => Promise<WatchedPullRequest[]>) | undefined;

  before(async () => {
    home = await makeTmpDir('pr-watch');
  });
  after(async () => {
    await removeTmpDir(home);
  });

  /** A task in `validation` whose newest run opened `URL`. */
  async function makeTask(project = 'fake'): Promise<string> {
    const task = await tasks.create({ title: 'Thing', type: 'feature', project, source: `slack:${THREAD.channel}/${THREAD.threadTs}/1.1`, description: 'd' });
    await tasks.update(task.id, { status: 'validation', auto: true });
    await mkdir(join(home, 'runs', task.id, '1'), { recursive: true });
    await writeFile(join(home, 'runs', task.id, '1', 'pr.json'), JSON.stringify({ url: URL }));
    return task.id;
  }

  let reviews: string[] = [];
  let reviewResult: PrReviewResult = { outcome: 'merged', reasons: ['passed docs-only'] };
  function watcher(triggers: Partial<Record<PrWatchTrigger, PrWatchTriggerSettings>>) {
    return createPrWatcher({
      project: fakeProject({ prWatch: { intervalMinutes: 5, triggers } }),
      home,
      taskPrefix: 'FAC',
      tasks,
      channel: { post: async (_thread, text) => (posts.push(text), { ts: '2' }) },
      listPullRequests: async () => prs,
      listMergedPullRequests: async () => (listMerged !== undefined ? listMerged() : mergedPrs),
      review: async (p) => (reviews.push(p.url), reviewResult),
      dispatch: (job) => (jobs.push(job), 'queued'),
      log: () => undefined,
    });
  }

  beforeEach(async () => {
    home = await makeTmpDir('pr-watch-case');
    tasks = createTaskStore(home, 'FAC');
    reviews = [];
    reviewResult = { outcome: 'merged', reasons: ['passed docs-only'] };
    jobs = [];
    posts = [];
    prs = [];
    mergedPrs = [];
    listMerged = undefined;
  });

  const revision = (extra: Partial<PrWatchTriggerSettings> = {}): PrWatchTriggerSettings => ({ workflow: 'revision', maxInvocations: 3, ...extra });

  it('starts the revision workflow for a conflicting PR and notifies on a green one', async () => {
    const id = await makeTask();
    prs = [pr({ conflicts: true })];
    const w = watcher({ conflict: revision(), green: { workflow: 'notify', maxInvocations: 3 } });
    await w.poll();
    assert.deepEqual(jobs.map((j) => [j.taskId, j.options?.startAt]), [[id, 'pr-checkout']]);
    assert.equal((await tasks.read(id)).flow, 'revision');
    assert.equal((await readOrder(createWorkDir(home, id)))?.requestedBy, 'pr-watch');

    prs = [pr({ headSha: 'sha2' })];
    posts = [];
    await w.poll();
    assert.equal(jobs.length, 1);
    assert.ok(posts.some((p) => p.includes('is green')));
  });

  it('starts for failed checks and ignores a disabled trigger', async () => {
    const id = await makeTask();
    prs = [pr({ checks: { failing: ['ci'], pending: [], passed: 0 } })];
    await watcher({ conflict: revision() }).poll();
    assert.equal(jobs.length, 0);
    await watcher({ 'checks-failed': revision() }).poll();
    assert.equal(jobs.length, 1);
    assert.match((await readOrder(createWorkDir(home, id)))?.request ?? '', /failing checks: ci/);
  });

  it('starts at most max-invocations runs, then posts the cap once', async () => {
    await makeTask();
    const w = watcher({ conflict: revision() });
    for (let i = 1; i <= 6; i++) {
      prs = [pr({ conflicts: true, headSha: `sha${i}` })];
      await w.poll();
    }
    assert.equal(jobs.length, 3);
    assert.equal(posts.filter((p) => p.includes('reached its cap of 3')).length, 1);
  });

  it('honours a different cap', async () => {
    await makeTask();
    const w = watcher({ conflict: revision({ maxInvocations: 1 }) });
    for (let i = 1; i <= 3; i++) {
      prs = [pr({ conflicts: true, headSha: `sha${i}` })];
      await w.poll();
    }
    assert.equal(jobs.length, 1);
  });

  it('does not start again for the same head commit', async () => {
    await makeTask();
    prs = [pr({ conflicts: true })];
    const w = watcher({ conflict: revision() });
    await w.poll();
    await w.poll();
    assert.equal(jobs.length, 1);
  });

  it('ignores PRs that are not the factory\'s own', async () => {
    const id = await makeTask();
    const w = watcher({ conflict: revision() });
    prs = [
      pr({ conflicts: true, branch: 'feature/x' }),
      pr({ conflicts: true, crossRepository: true }),
      pr({ conflicts: true, branch: 'factory/FAC-99-x' }),
      pr({ conflicts: true, url: 'https://github.com/owner/fake/pull/8' }),
    ];
    await w.poll();
    assert.equal(jobs.length, 0);
    await tasks.update(id, { project: 'other' });
    prs = [pr({ conflicts: true })];
    await w.poll();
    assert.equal(jobs.length, 0);
  });

  it('passes the instructions into the order; none leaves no guidance', async () => {
    const id = await makeTask();
    prs = [pr({ conflicts: true })];
    await watcher({ conflict: revision({ instructions: 'Keep the public API.' }) }).poll();
    const order = await readOrder(createWorkDir(home, id));
    assert.equal(order?.guidance, 'Keep the public API.');
    assert.ok(orderSection(order).includes('Keep the public API.'));

    prs = [pr({ conflicts: true, headSha: 'sha2' })];
    await watcher({ conflict: revision() }).poll();
    assert.equal('guidance' in ((await readOrder(createWorkDir(home, id))) ?? {}), false);
  });

  describe('merged pull requests (FAC-50)', () => {
    const merged = (overrides: Partial<WatchedPullRequest> = {}): WatchedPullRequest => pr({ state: 'MERGED', ...overrides });
    const status = async (id: string) => (await tasks.read(id)).status;
    const bare = (over: Partial<Parameters<typeof createPrWatcher>[0]>) =>
      createPrWatcher({
        project: fakeProject({ prWatch: { intervalMinutes: 5, triggers: {} } }),
        home,
        taskPrefix: 'FAC',
        tasks,
        channel: { post: async (_t, text) => (posts.push(text), { ts: '2' }) },
        listPullRequests: async () => prs,
        listMergedPullRequests: async () => mergedPrs,
        dispatch: () => 'queued',
        log: () => undefined,
        ...over,
      });

    it('marks a validation task done when its own PR is merged', async () => {
      const id = await makeTask();
      mergedPrs = [merged()];
      const result = await watcher({}).poll();
      assert.equal(await status(id), 'done');
      assert.ok((await tasks.read(id)).log.some((l) => l.includes(`pr-watch: pull request ${URL} was merged`)));
      assert.equal(posts.length, 1);
      assert.deepEqual(result.done, [id]);
    });

    it('sets the :rocket: reaction on the thread of a merged task, and survives a failure', async () => {
      const statuses: string[] = [];
      const logs: string[] = [];
      const id = await makeTask();
      mergedPrs = [merged()];
      const w = bare({ channel: { post: async (_t, text) => (posts.push(text), { ts: '2' }), setStatus: async (_t, s) => void statuses.push(s) } });
      await w.poll();
      assert.deepEqual(statuses, ['shipped']);
      const id2 = await makeTask();
      mergedPrs = [merged({ branch: `factory/${id2}-x` })];
      posts = [];
      const failing = bare({
        log: (t) => void logs.push(t),
        channel: { post: async (_t, text) => (posts.push(text), { ts: '2' }), setStatus: async () => Promise.reject(new Error('slack down')) },
      });
      const result = await failing.poll();
      assert.equal(await status(id2), 'done');
      assert.equal(posts.length, 1);
      assert.deepEqual(result.done, [id2]);
      assert.ok(logs.some((l) => l.includes('slack down')));
      assert.equal(await status(id), 'done');
    });

    it('makes no reaction change for a merged PR that does not conclude a task', async () => {
      const statuses: string[] = [];
      const id = await makeTask();
      await tasks.update(id, { status: 'blocked' });
      mergedPrs = [merged()];
      await bare({ channel: { post: async () => ({ ts: '2' }), setStatus: async (_t, s) => void statuses.push(s) } }).poll();
      assert.deepEqual(statuses, []);
    });

    it('ignores merged PRs that do not match', async () => {
      const id = await makeTask();
      const w = watcher({});
      for (const st of ['in-progress', 'blocked'] as const) {
        await tasks.update(id, { status: st });
        mergedPrs = [merged()];
        assert.deepEqual((await w.poll()).done, []);
        assert.equal(await status(id), st);
      }
      await tasks.update(id, { status: 'validation' });
      for (const other of [merged({ url: 'https://github.com/owner/fake/pull/8' }), merged({ branch: 'feature/x' }), merged({ crossRepository: true })]) {
        mergedPrs = [other];
        assert.deepEqual((await w.poll()).done, []);
        assert.equal(await status(id), 'validation');
      }
      await tasks.update(id, { project: 'other' });
      mergedPrs = [merged()];
      assert.deepEqual((await w.poll()).done, []);
      assert.equal(await status(id), 'validation');
      assert.equal(posts.length, 0);
    });

    it('is idempotent', async () => {
      const id = await makeTask();
      mergedPrs = [merged()];
      const w = watcher({});
      assert.deepEqual((await w.poll()).done, [id]);
      assert.deepEqual((await w.poll()).done, []);
      assert.equal(posts.length, 1);
      assert.equal((await tasks.read(id)).log.filter((l) => l.includes('was merged')).length, 1);
    });

    it('records a merged-list failure and still runs the open pass', async () => {
      await makeTask();
      prs = [pr({ conflicts: true })];
      listMerged = async () => {
        throw new Error('listing down');
      };
      const result = await watcher({ conflict: revision() }).poll();
      assert.ok(result.errors.some((e) => e.startsWith('list merged: listing down')));
      assert.equal(jobs.length, 1);
    });

    it('records an open-list failure and still runs the merged pass', async () => {
      const id = await makeTask();
      mergedPrs = [merged()];
      const result = await bare({
        listPullRequests: async () => {
          throw new Error('open down');
        },
      }).poll();
      assert.ok(result.errors.some((e) => e.startsWith('list: open down')));
      assert.equal(await status(id), 'done');
    });

    it('a failure on one merged PR does not stop the others', async () => {
      const first = await makeTask();
      const second = await makeTask();
      const url2 = 'https://github.com/owner/fake/pull/9';
      await writeFile(join(home, 'runs', second, '1', 'pr.json'), JSON.stringify({ url: url2 }));
      mergedPrs = [merged({ branch: `factory/${first}-x` }), merged({ branch: `factory/${second}-x`, url: url2 })];
      const w = bare({ tasks: { ...tasks, update: async (x: string, f) => (x === first ? Promise.reject(new Error('write boom')) : tasks.update(x, f)) } as TaskStore });
      const result = await w.poll();
      assert.ok(result.errors.some((e) => e.startsWith(`${URL}: write boom`)));
      assert.deepEqual(result.done, [second]);
      assert.equal(await status(second), 'done');
    });

    it('open or closed PRs never mark done', async () => {
      const id = await makeTask();
      const w = watcher({ green: { workflow: 'notify', maxInvocations: 3 } });
      for (const state of ['OPEN', 'CLOSED']) {
        mergedPrs = [merged({ state })];
        await w.poll();
        assert.equal(await status(id), 'validation');
      }
      mergedPrs = [];
      prs = [pr()];
      await w.poll();
      assert.equal(await status(id), 'validation');
    });

    it('a project without pr-watch lists nothing', async () => {
      const id = await makeTask();
      let calls = 0;
      mergedPrs = [merged()];
      const w = bare({
        project: fakeProject({ prWatch: undefined }),
        listPullRequests: async () => (calls++, prs),
        listMergedPullRequests: async () => (calls++, mergedPrs),
      });
      await w.poll();
      assert.equal(calls, 0);
      assert.equal(await status(id), 'validation');
    });

    it('runs from startPrWatching with no prompt', async () => {
      const id = await makeTask();
      mergedPrs = [merged()];
      const timers = { now: () => 0, setTimeout: () => 1, clearTimeout: () => undefined };
      const watching = startPrWatching(watcher({}), 60_000, timers, () => undefined);
      await watching.stop();
      assert.equal(await status(id), 'done');
    });
  });

  describe('pr-review workflow (FAC-32)', () => {
    const review = (): PrWatchTriggerSettings => ({ workflow: 'pr-review', maxInvocations: 3 });

    it('is not run by the default notify workflow', async () => {
      await makeTask();
      prs = [pr()];
      await watcher({ green: { workflow: 'notify', maxInvocations: 3 } }).poll();
      assert.deepEqual(reviews, []);
      assert.ok(posts.some((p) => p.includes('is green')));
    });

    it('reviews a green factory PR once per head and posts the merge', async () => {
      const id = await makeTask();
      prs = [pr()];
      const w = watcher({ green: review() });
      await w.poll();
      assert.deepEqual(reviews, [URL]);
      assert.ok(posts.some((p) => p.includes('was merged')));
      await w.poll();
      assert.equal(reviews.length, 1);
    });

    it('posts the reasons when the PR is ineligible', async () => {
      await makeTask();
      reviewResult = { outcome: 'ineligible', reasons: ['docs-only: src/a.ts is a code file'] };
      prs = [pr()];
      await watcher({ green: review() }).poll();
      assert.ok(posts.some((p) => p.includes('is green') && p.includes('Not auto-merged: docs-only: src/a.ts is a code file')));
    });

    it('never reviews a non-factory PR', async () => {
      await makeTask();
      prs = [pr({ branch: 'feature/x' })];
      await watcher({ green: review() }).poll();
      assert.deepEqual(reviews, []);
    });
  });
});
