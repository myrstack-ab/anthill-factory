import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createThreadPipeline } from '../../src/pipeline/thread.js';
import type { ThreadRunResult } from '../../src/pipeline/thread.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { SdkTool } from '../../src/types.js';
import { createWorkDir, writeSuspended } from '../../src/work/workdir.js';
import {
  DEFAULT_CRITERIA,
  extracted,
  GOOD_CHANGE,
  implementing,
  logTexts,
  makeFixture,
  okResult,
  pipelineDeps,
  planned,
  postTexts,
  request,
  reviewed,
  scriptedAgents,
  THREAD,
  TS1,
  TS2,
  TS3,
  writeThread,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

/** A `judge` answer that picks the solution flow but declines auto-implementation. */
const judgedNo: AgentScript = okResult({
  auto: false,
  reason: 'Too vague to implement unattended.',
  criteria: DEFAULT_CRITERIA,
  plan: { sketch: 'none', reason: 'Routine.' },
  flow: { name: 'solution', reason: 'bigger change' },
});

/** A controller agent that calls the tools in order, then replies. */
function controlling(calls: [string, Record<string, string>][], reply = 'Done.'): AgentScript {
  return async (req) => {
    const tools = req.tools as SdkTool[];
    for (const [name, args] of calls) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, name);
      const result = (await found.handler(args, {})) as { isError?: boolean; content: { text: string }[] };
      assert.equal(result.isError, undefined, result.content.map((c) => c.text).join());
    }
    return okResult({ reply });
  };
}

interface Rig {
  fx: Fixture;
  agents: ScriptedAgents;
  pipeline: ReturnType<typeof createThreadPipeline>;
  first: ThreadRunResult;
}

/** A first mention that files FAC-1 and stops at judge (auto: no); the thread then holds a second message. */
async function afterDeclined(label: string, secondText: string): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' }]);
  const agents = scriptedAgents().queue('extract', extracted(request(TS1))).queue('judge', judgedNo);
  const pipeline = createThreadPipeline(pipelineDeps(fx, agents));
  const first = await pipeline.run(THREAD);
  assert.equal(first.tasks[0]?.status, 'triaged', JSON.stringify(first.tasks[0]?.ending));
  await writeThread(fx, [
    { ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' },
    { ts: TS2, user: 'U2', text: secondText },
  ]);
  return { fx, agents, pipeline, first };
}

describe('controller request — routing (FAC-14)', () => {
  it('a request classified as controller runs read-thread, router, controller; extract and judge are not called, nothing is filed', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-route', 'force FAC-1');
    const before = agents.calls.length;
    agents.queue('router', okResult({ type: 'controller', reason: 'force' })).queue('controller', okResult({ reply: 'Nothing to change.' }));
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
    assert.deepEqual(agents.order().slice(before), ['router', 'controller']);
    assert.deepEqual(result.filed, []);
    assert.deepEqual(result.retried, []);
    assert.deepEqual(result.tasks, []);
    assert.equal((await fx.tasks.list()).length, 1);
    const timeline = await (await openRunDir(result.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => e.step), ['read-thread', 'router', 'controller']);
    assert.equal(postTexts(fx).at(-1), 'Nothing to change.');
  });

  it('the same mention classified as change goes through extract', async () => {
    const { agents, pipeline } = await afterDeclined('ctl-route-change', 'FAC-1 go');
    agents.queue('router', okResult({ type: 'change', reason: 'answer' })).queue('extract', extracted());
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(agents.callsTo('router').length, 1);
    assert.equal(agents.callsTo('extract').length, 2);
    assert.equal(result.ending.step === 'extract' || result.ending.kind === 'completed', true);
  });

  it('a controller answer for a mention without a task key falls back to change: extract runs, controller does not', async () => {
    const { agents, pipeline } = await afterDeclined('ctl-route-nokey', 'please also greet the moon');
    agents.queue('router', okResult({ type: 'controller', reason: 'confused' })).queue('extract', extracted());
    await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(agents.callsTo('router').length, 1);
    assert.equal(agents.callsTo('extract').length, 2);
    assert.equal(agents.callsTo('controller').length, 0);
  });
});

describe('controller request — resuming (FAC-14)', () => {
  it('forces a solution task judged auto: no from plan: auto yes, plan to report run, judge is not asked again', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-force', 'force FAC-1 from the plan step');
    const judgeCalls = agents.callsTo('judge').length;
    agents
      .queue('router', okResult({ type: 'controller', reason: 'force' }))
      .queue(
        'controller',
        controlling(
          [
            ['update_task', { key: 'FAC-1', field: 'auto', value: 'yes' }],
            ['resume_task', { key: 'FAC-1', step: 'plan' }],
          ],
          'Forcing FAC-1.',
        ),
      )
      .queue('plan', planned({ needed: false }))
      .queue('implement', implementing(GOOD_CHANGE))
      .queue('review', reviewed());
    const result = await pipeline.run(THREAD, { runTs: TS2 });

    assert.equal(result.harnessError, false, JSON.stringify(result));
    assert.deepEqual(result.retried, ['FAC-1']);
    const run = result.tasks[0]!;
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    const timeline = await (await openRunDir(run.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => e.step), ['plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare', 'implement', 'gates', 'prove', 'review', 'open-pr', 'report']);
    assert.equal(agents.callsTo('judge').length, judgeCalls, 'judge is not asked again');
    assert.equal(agents.callsTo('plan').length, 1);
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.auto, true);
    assert.ok(logTexts(task).some((l) => l === 'controller: auto yes (was no), asked by U2'));
    const posts = postTexts(fx);
    assert.ok(posts.some((p) => p.includes('Forcing FAC-1.') && p.includes('- Resuming FAC-1 from plan')), posts.join('\n---\n'));
  });

  it('a task with an existing spec calls the plan agent again; the old spec is kept as spec.previous.md', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-replan', 'rerun FAC-1 from plan');
    await fx.tasks.update('FAC-1', { auto: true, status: 'blocked' });
    const work = createWorkDir(fx.home, 'FAC-1');
    await work.write('spec', '# Old spec');
    agents
      .queue('router', okResult({ type: 'controller', reason: 'rerun' }))
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'plan' }]]))
      .queue('plan', planned({ needed: false }))
      .queue('implement', implementing(GOOD_CHANGE))
      .queue('review', reviewed());
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(agents.callsTo('plan').length, 1);
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.equal(await work.read('spec') === '# Old spec', false);
    assert.ok(existsSync(join(work.path, 'spec.previous.md')));
  });

  it('a task waiting at plan-sign-off gets a fresh start: suspended.json is cleared and the plan is posted again', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-waiting', 'rerun FAC-1 from plan');
    await fx.tasks.update('FAC-1', { auto: true, status: 'waiting' });
    const work = createWorkDir(fx.home, 'FAC-1');
    await work.write('spec', '# Old spec');
    await writeSuspended(work, { step: 'plan-sign-off', waitingFor: 'plan sign-off', postedAt: TS2 });
    agents
      .queue('router', okResult({ type: 'controller', reason: 'rerun' }))
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'plan' }]]))
      .queue('plan', planned({ needed: true }));
    const result = await pipeline.run(THREAD, { runTs: TS3 });
    assert.equal(agents.callsTo('plan').length, 1);
    assert.equal(result.tasks[0]?.ending.kind, 'suspended', JSON.stringify(result.tasks[0]?.ending));
    assert.equal(result.tasks[0]?.ending.step, 'plan-sign-off');
  });

  it('an agent abort starts no run', async () => {
    const { agents, pipeline, fx } = await afterDeclined('ctl-abort', 'force FAC-1');
    agents
      .queue('router', okResult({ type: 'controller', reason: 'force' }))
      .queue('controller', async (req) => {
        const tools = req.tools as SdkTool[];
        await tools.find((t) => t.name === 'update_task')!.handler({ key: 'FAC-1', field: 'auto', value: 'yes' }, {});
        await tools.find((t) => t.name === 'resume_task')!.handler({ key: 'FAC-1', step: 'plan' }, {});
        return { kind: 'abort', reason: 'changed my mind' };
      });
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(result.ending.kind, 'aborted');
    assert.deepEqual(result.tasks, []);
    assert.match(postTexts(fx).at(-1) ?? '', /changes already made: FAC-1: auto yes/);
  });
});
