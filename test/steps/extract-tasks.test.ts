import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createThreadRunDir } from '../../src/runs/rundir.js';
import { existingTasksOf, extractStep } from '../../src/steps/extract.js';
import type { ExistingTask } from '../../src/steps/extract.js';
import type { RequestsArtifact } from '../../src/steps/extract.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import type { RunContext } from '../../src/types.js';
import { createWorkDir, writeSuspended } from '../../src/work/workdir.js';
import { dataBlocks, extracted, factoryConfig, fakeProject, makeFixture, request, scriptedAgents, THREAD, TS1, TS2, TS3, TS_UNKNOWN } from '../fixture.js';
import type { Fixture } from '../fixture.js';

// FACTORY_SPEC §3, §4.2 extract: extract sees the thread's existing tasks, so an answer to one of
// them (a sign-off answer, an answer to an `auto: no` question) is not filed again.

let fx: Fixture;
const OTHER_THREAD = { channel: THREAD.channel, threadTs: '1734259999.000100' };

before(async () => {
  fx = await makeFixture('extract-tasks');
  // FAC-1: waiting at sign-off. FAC-2: auto no. FAC-3: another thread. FAC-4: waiting without suspended.json.
  const one = await fx.tasks.create({ title: 'Greet the world', type: 'tweak', project: 'fake', source: `slack:${THREAD.channel}/${TS1}/${TS1}`, description: 'd' });
  await fx.tasks.update(one.id, { status: 'waiting', auto: true });
  await writeSuspended(createWorkDir(fx.home, one.id), { step: 'sign-off', waitingFor: 'sign-off of sketch round 1', postedAt: '1734300500.000200', round: 1 });
  const two = await fx.tasks.create({ title: 'README greeting', type: 'feature', project: 'fake', source: `slack:${THREAD.channel}/${TS1}/${TS2}`, description: 'd' });
  await fx.tasks.update(two.id, { status: 'triaged', auto: false });
  await fx.tasks.create({ title: 'OTHER-THREAD-MARKER', type: 'tweak', project: 'fake', source: `slack:${OTHER_THREAD.channel}/${OTHER_THREAD.threadTs}/${OTHER_THREAD.threadTs}`, description: 'd' });
  const four = await fx.tasks.create({ title: 'Footer', type: 'tweak', project: 'fake', source: `slack:${THREAD.channel}/${TS1}/${TS3}`, description: 'd' });
  await fx.tasks.update(four.id, { status: 'waiting' });
});

after(async () => {
  await fx.cleanup();
});

describe('existingTasksOf (FACTORY_SPEC §4.2 extract)', () => {
  it('lists the thread\'s tasks in id order with status, source ts, auto, and for a waiting task what it waits for since when', async () => {
    const existing = await existingTasksOf(fx.home, fx.tasks, THREAD);
    const expected: ExistingTask[] = [
      { id: 'FAC-1', title: 'Greet the world', status: 'waiting', sourceTs: TS1, auto: true, waitingFor: 'sign-off of sketch round 1', waitingSince: '1734300500.000200' },
      { id: 'FAC-2', title: 'README greeting', status: 'triaged', sourceTs: TS2, auto: false },
      { id: 'FAC-4', title: 'Footer', status: 'waiting', sourceTs: TS3 },
    ];
    assert.deepEqual(existing, expected);
  });

  it('a thread without tasks gives an empty list', async () => {
    assert.deepEqual(await existingTasksOf(fx.home, fx.tasks, { channel: 'C9', threadTs: '1.000000' }), []);
  });
});

describe('extract — the prompt carries the existing tasks (FACTORY_SPEC §4.2 extract)', () => {
  it('one tasks data block holding this thread\'s tasks, not another thread\'s', async () => {
    const run = await createThreadRunDir(fx.home, TS3);
    const thread: ThreadArtifact = { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [{ ts: TS1, user: 'U1', text: 'option 2' }] };
    await run.write('thread', thread);
    const agents = scriptedAgents().queue('extract', extracted());
    const ctx: RunContext = {
      factory: factoryConfig(fx),
      project: fakeProject(),
      channel: fx.channel,
      thread: { ...THREAD },
      tasks: fx.tasks,
      agents,
      run,
      rewinds: 0,
    };
    const result = await extractStep.run(ctx);
    assert.equal(result.kind, 'stop', 'nothing new to file');
    const prompt = agents.calls[0]?.prompt ?? '';
    const blocks = dataBlocks(prompt, 'tasks');
    assert.equal(blocks.length, 1);
    const tasks = JSON.parse(blocks[0] ?? '[]') as ExistingTask[];
    assert.deepEqual(tasks.map((t) => t.id), ['FAC-1', 'FAC-2', 'FAC-4']);
    assert.equal(tasks[0]?.waitingSince, '1734300500.000200');
    assert.ok(!prompt.includes('OTHER-THREAD-MARKER'));
    assert.equal(dataBlocks(prompt, 'thread').length, 1);
  });
});

describe('extract — the order between requests (FAC-30)', () => {
  it('after is remapped past a dropped request; forward, self and dropped references are removed', async () => {
    const run = await createThreadRunDir(fx.home, 'extract-after');
    const messages = [TS1, TS2, TS3].map((ts) => ({ ts, user: 'U1', text: 'm' }));
    await run.write('thread', { channel: THREAD.channel, threadTs: THREAD.threadTs, messages } satisfies ThreadArtifact);
    const agents = scriptedAgents().queue(
      'extract',
      extracted(
        request(TS1, { title: 'A' }),
        request(TS_UNKNOWN, { title: 'B' }),
        request(TS2, { title: 'C', after: [0, 1, 2, 3] }),
        request(TS3, { title: 'D', after: [2, 1] }),
      ),
    );
    const ctx: RunContext = { factory: factoryConfig(fx), project: fakeProject(), channel: fx.channel, thread: { ...THREAD }, tasks: fx.tasks, agents, run, rewinds: 0 };
    assert.equal((await extractStep.run(ctx)).kind, 'continue');
    const { requests } = await run.read<RequestsArtifact>('requests');
    assert.deepEqual(requests.map((r) => [r.title, r.after]), [['A', undefined], ['C', [0]], ['D', [1]]]);
  });
});

describe('extract — a controller-routed run files only the triggering message (FAC-53)', () => {
  async function runWith(label: string, extra: Partial<RunContext>, ...requests: ReturnType<typeof request>[]) {
    const run = await createThreadRunDir(fx.home, label);
    const messages = [TS1, TS2].map((ts) => ({ ts, user: 'U1', text: 'm' }));
    await run.write('thread', { channel: THREAD.channel, threadTs: THREAD.threadTs, messages } satisfies ThreadArtifact);
    const agents = scriptedAgents().queue('extract', extracted(...requests));
    const ctx: RunContext = { factory: factoryConfig(fx), project: fakeProject(), channel: fx.channel, thread: { ...THREAD }, tasks: fx.tasks, agents, run, rewinds: 0, ...extra };
    const result = await extractStep.run(ctx);
    return { result, artifact: await run.read<RequestsArtifact>('requests') };
  }

  it('keeps only the mention\'s request and drops the older one', async () => {
    const { result, artifact } = await runWith('fac53-a', { mentionTs: TS2 }, request(TS1, { title: 'A' }), request(TS2, { title: 'B' }));
    assert.equal(result.kind, 'continue');
    assert.deepEqual(artifact.requests.map((r) => r.title), ['B']);
    assert.deepEqual(artifact.dropped.map((r) => r.title), ['A']);
  });

  it('stops with nothing to act on when only older requests are listed', async () => {
    const { result, artifact } = await runWith('fac53-b', { mentionTs: TS2 }, request(TS1, { title: 'A' }));
    assert.deepEqual(result, { kind: 'stop', reason: 'nothing to act on' });
    assert.equal(artifact.dropped.length, 1);
  });

  it('keeps both with a trigger-rule workflow or without a mention ts', async () => {
    const rule = await runWith('fac53-c', { mentionTs: TS2, workflow: 'change' }, request(TS1, { title: 'A' }), request(TS2, { title: 'B' }));
    assert.deepEqual(rule.artifact.requests.map((r) => r.title), ['A', 'B']);
    const none = await runWith('fac53-d', {}, request(TS1, { title: 'A' }), request(TS2, { title: 'B' }));
    assert.deepEqual(none.artifact.requests.map((r) => r.title), ['A', 'B']);
  });
});
