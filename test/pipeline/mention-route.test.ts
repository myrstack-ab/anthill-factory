import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ThreadRef } from '../../src/channel/channel.js';
import type { Mention } from '../../src/channel/slack.js';
import { projectForTask, routeMention } from '../../src/pipeline/mention-route.js';
import { createThreadPipeline, threadSteps } from '../../src/pipeline/thread.js';
import type { ThreadPipeline, ThreadRunOptions, ThreadRunResult } from '../../src/pipeline/thread.js';
import type { TaskPipeline } from '../../src/pipeline/task.js';
import type { RunEnding } from '../../src/types.js';
import { fakeProject, followOn, makeFixture, okResult, pipelineDeps, postTexts, scriptedAgents, THREAD, TS1, writeThread } from '../fixture.js';
import type { Fixture } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

const CHANNELS = { [THREAD.channel]: 'spark', CF: 'anthill-factory' };
const RESULT = { ending: { kind: 'completed' } } as unknown as ThreadRunResult;

function recorder(name: string, runs: string[]): Pick<ThreadPipeline, 'run'> {
  return {
    async run(thread: ThreadRef, options?: ThreadRunOptions) {
      runs.push(`${name}:${thread.channel}/${thread.threadTs}:${options?.runTs}`);
      return RESULT;
    },
  };
}

function rig(projects: string[]) {
  const runs: string[] = [];
  const posts: string[] = [];
  const statuses: string[] = [];
  const pipelines = new Map(projects.map((p) => [p, recorder(p, runs)] as const));
  const channel = {
    async post(_t: ThreadRef, text: string) {
      posts.push(text);
      return { ts: '1' };
    },
    async setStatus(_t: ThreadRef, s: string) {
      statuses.push(s);
    },
  };
  return { runs, posts, statuses, deps: { channels: CHANNELS, pipelines, channel } as Parameters<typeof routeMention>[1] };
}

const mention = (flags?: string[]): Mention => ({ thread: THREAD, messageTs: TS1, user: 'U1', ...(flags === undefined ? {} : { flags }) });

describe('routeMention', () => {
  it('runs the factory pipeline for /factory from another project’s channel', async () => {
    const r = rig(['spark', 'anthill-factory']);
    const out = await routeMention(mention(['factory']), r.deps, { runTs: TS1 });
    assert.equal(out.kind, 'ran');
    assert.deepEqual(r.runs, [`anthill-factory:${THREAD.channel}/${THREAD.threadTs}:${TS1}`]);
  });
  it('keeps the channel’s project without flags', async () => {
    const r = rig(['spark', 'anthill-factory']);
    await routeMention(mention(), r.deps, { runTs: TS1 });
    assert.deepEqual(r.runs, [`spark:${THREAD.channel}/${THREAD.threadTs}:${TS1}`]);
  });
  it('refuses /factory with no factory pipeline: posts, sets failed, runs nothing', async () => {
    const r = rig(['spark']);
    const out = await routeMention(mention(['factory']), r.deps, { runTs: TS1 });
    assert.equal(out.kind, 'refused');
    assert.deepEqual(r.runs, []);
    assert.equal(r.posts.length, 1);
    assert.match(r.posts[0] ?? '', /\/factory.*could not run/);
    assert.deepEqual(r.statuses, ['failed']);
  });
  it('throws for a channel without a project', async () => {
    const r = rig(['spark']);
    await assert.rejects(routeMention({ ...mention(), thread: { channel: 'CX', threadTs: '1.1' } }, r.deps, {}), /no project for channel/);
  });
});

describe('projectForTask', () => {
  const job = { taskId: 'FAC-1', thread: THREAD };
  const pipelines = new Map<string, unknown>([['spark', {}], ['anthill-factory', {}]]);
  it('uses the task’s recorded project, else the channel’s', async () => {
    const tasks = { read: async () => ({ project: 'anthill-factory' }) } as never;
    assert.equal(await projectForTask(job, { channels: CHANNELS, pipelines, tasks }), 'anthill-factory');
    const other = { read: async () => ({ project: 'gone' }) } as never;
    assert.equal(await projectForTask(job, { channels: CHANNELS, pipelines, tasks: other }), 'spark');
    const failing = { read: async () => { throw new Error('x'); } } as never;
    assert.equal(await projectForTask(job, { channels: CHANNELS, pipelines, tasks: failing }), 'spark');
  });
});

describe('routeMention — real pipelines', () => {
  async function build(label: string, withFlag: boolean) {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: '<@UBOT> /factory debug this' }]);
    const agents = scriptedAgents().queue('controller', followOn('debug')).queue('factory-debug', okResult({ diagnosis: 'D', evidence: ['e'], nextSteps: [] }));
    const taskPipeline: TaskPipeline = {
      steps: [],
      async run(taskId) {
        const ending: RunEnding = { kind: 'stopped', step: 'judge', reason: 'recorded only' };
        return { taskId, ending, runDir: undefined, status: 'new', harnessError: false, exitErrors: [] };
      },
    };
    const make = (name: string) => createThreadPipeline(pipelineDeps(fx, agents, fakeProject({ name })), threadSteps({ remote: fx.origin }), taskPipeline);
    const pipelines = new Map([['spark', make('spark')], ['anthill-factory', make('anthill-factory')]]);
    await routeMention(mention(withFlag ? ['factory'] : undefined), { channels: CHANNELS, pipelines, channel: fx.channel }, { runTs: TS1 });
    return { fx, agents };
  }
  it('/factory in a spark channel reaches factory-debug', async () => {
    const { agents } = await build('route-flag', true);
    assert.ok(agents.order().includes('factory-debug'), agents.order().join(','));
  });
  it('without the flag the spark run does not reach factory-debug', async () => {
    const { agents, fx } = await build('route-noflag', false);
    assert.ok(!agents.order().includes('factory-debug'));
    assert.ok(postTexts(fx).length > 0);
  });
});
