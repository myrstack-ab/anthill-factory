import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { PullRequestStatus } from '../../src/git/github.js';

import { createSessionManager } from '../../src/session/manager.js';
import { createTaskPipeline } from '../../src/pipeline/task.js';
import { createThreadPipeline } from '../../src/pipeline/thread.js';
import type { ThreadRunResult } from '../../src/pipeline/thread.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { SdkTool, Step } from '../../src/types.js';
import { readOrder, readQuestion } from '../../src/work/order.js';
import { activeTasks } from '../../src/runs/diagnosis.js';
import { createWorkDir, writeSuspended } from '../../src/work/workdir.js';
import {
  appendThread,
  applyChange,
  commitToOrigin,
  dataBlocks,
  DEFAULT_CRITERIA,
  extracted,
  factoryConfig,
  fakePullRequest,
  followOn,
  fakeProject,
  gitOut,
  GOOD_CHANGE,
  implementing,
  lines,
  logTexts,
  makeFixture,
  okResult,
  openPrBranch,
  pipelineDeps,
  planned,
  postTexts,
  request,
  revised,
  reviewed,
  scriptedAgents,
  THREAD,
  TS1,
  TS2,
  TS3,
  WORLD_SOURCE,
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
function controlling(calls: [string, Record<string, unknown>][], reply = 'Done.'): AgentScript {
  return async (req) => {
    const tools = req.tools as SdkTool[];
    for (const [name, args] of calls) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, name);
      const result = (await found.handler(args, {})) as { isError?: boolean; content: { text: string }[] };
      assert.equal(result.isError, undefined, result.content.map((c) => c.text).join());
    }
    return okResult({ outcome: 'done', reply });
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

describe('controller — single entry point (FAC-14)', () => {
  it('a request for the controller runs read-thread, controller; no router, extract or judge call, nothing is filed', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-route', 'force FAC-1');
    const before = agents.calls.length;
    agents.queue('controller', okResult({ outcome: 'done', reply: 'Nothing to change.' }));
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
    assert.deepEqual(agents.order().slice(before), ['controller']);
    assert.deepEqual(result.filed, []);
    assert.deepEqual(result.retried, []);
    assert.deepEqual(result.tasks, []);
    assert.equal((await fx.tasks.list()).length, 1);
    const run = await openRunDir(result.runDir ?? '');
    assert.deepEqual((await run.timeline()).map((e) => e.step), ['read-thread', 'controller']);
    assert.equal(await run.has('router'), false);
    assert.equal(postTexts(fx).at(-1), 'Nothing to change.');
  });

  it('"implement FAC-n" and "look at FAC-n" for a task of another thread reach the controller, not extract, and file nothing', async () => {
    for (const text of ['implement FAC-1', 'look at FAC-1']) {
      const rig = await afterDeclined(`ctl-entry-${text.split(' ')[0]}`, 'x');
      const before = rig.agents.calls.length;
      rig.agents.queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'judge' }]], 'Judging it again.')).queue('judge', okResult({ auto: false, reason: 'no' }));
      await writeThread(rig.fx, [{ ts: OTHER.threadTs, user: 'U2', text }]);
      const result = await rig.pipeline.run(OTHER, { runTs: OTHER.threadTs, dispatch: () => 'queued' });
      assert.deepEqual(rig.agents.order().slice(before), ['controller']);
      assert.equal((await rig.fx.tasks.list()).length, 1, 'no second task');
      assert.deepEqual(result.dispatched, [{ taskId: 'FAC-1', outcome: 'queued' }]);
      assert.equal(await (await openRunDir(result.runDir ?? '')).has('router'), false);
    }
  });

  it('a trigger-rule workflow makes no controller agent call and continues with that workflow', async () => {
    const fx = await makeFixture('ctl-trigger-rule');
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' }]);
    const agents = scriptedAgents().queue('extract', extracted(request(TS1)));
    const pipeline = createThreadPipeline(pipelineDeps(fx, agents));
    const result = await pipeline.run(THREAD, { workflow: 'change' });
    assert.equal(agents.callsTo('controller').length, 0);
    assert.equal(agents.callsTo('extract').length, 1);
    const artifact = await (await openRunDir(result.runDir ?? '')).read<{ then: string; reply: string; costUsd: number }>('controller');
    assert.deepEqual({ then: artifact.then, reply: artifact.reply, costUsd: artifact.costUsd }, { then: 'change', reply: 'trigger rule', costUsd: 0 });
  });

  it('the same mention with the follow-on change goes through extract', async () => {
    const { agents, pipeline } = await afterDeclined('ctl-route-change', 'FAC-1 go');
    agents.queue('controller', followOn('change', 'answer')).queue('extract', extracted());
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(agents.callsTo('controller').length, 1);
    assert.equal(agents.callsTo('extract').length, 2);
    assert.equal(result.ending.step === 'extract' || result.ending.kind === 'completed', true);
  });
});

describe('controller — composite request (FAC-14)', () => {
  it('one mention files two tasks (the second after the first), stops one, resumes one and answers once', async () => {
    const rig = await afterDeclined('ctl-composite', 'x');
    const { fx, agents, pipeline } = rig;
    // FAC-1 (declined, triaged) is the task to resume; a second task has a run in flight.
    const busy = await fx.tasks.create({ title: 'Busy', type: 'bug', project: 'fake', source: 'slack:C1/9.9/9.9', description: 'd' });
    activeTasks.add(busy.id);
    try {
      const before = agents.calls.length;
      await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' }, { ts: TS2, user: 'U2', text: `file two, stop ${busy.id}, rerun FAC-1, what is running?` }]);
      agents.queue(
        'controller',
        controlling(
          [
            ['list_runs', {}],
            ['file_task', { title: 'First', type: 'feature', description: 'one' }],
            ['file_task', { title: 'Second', type: 'tweak', description: 'two', after: [0] }],
            ['stop_task', { key: busy.id }],
            ['resume_task', { key: 'FAC-1', step: 'judge' }],
          ],
          'Filed two, stopped one, resumed one.',
        ),
      );
      const dispatchedJobs: string[] = [];
      const result = await pipeline.run(THREAD, { runTs: TS2, dispatch: (job) => (dispatchedJobs.push(job.taskId), 'queued') });
      assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
      assert.deepEqual(agents.order().slice(before), ['controller'], 'only the controller is called');
      const artifact = await (await openRunDir(result.runDir ?? '')).read<{ filed: { taskId: string; after?: string[] }[]; stops: unknown[]; resumes: unknown[] }>('controller');
      assert.equal(artifact.filed.length, 2);
      assert.equal(artifact.stops.length, 1);
      assert.equal(artifact.resumes.length, 1);
      const [first, second] = artifact.filed;
      assert.deepEqual(second!.after, [first!.taskId]);
      assert.ok(existsSync(join(createWorkDir(fx.home, busy.id).path, 'stopped.json')));
      assert.deepEqual(dispatchedJobs, [first!.taskId, 'FAC-1']);
      assert.equal((await fx.tasks.read(second!.taskId)).status, 'blocked');
      assert.equal((await fx.tasks.read(first!.taskId)).source, `slack:${THREAD.channel}/${THREAD.threadTs}/${TS2}`);
      const posts = postTexts(fx).filter((t) => t.includes('Filed two, stopped one'));
      assert.equal(posts.length, 1);
      const prompts = fx.channel.posts.filter((p) => p.buttons !== undefined);
      assert.ok(prompts.some((p) => p.text.startsWith(`Filed ${first!.taskId} `)));
      assert.ok(prompts.some((p) => p.text.startsWith(`Filed ${second!.taskId} `) && p.text.includes('Second')));
      assert.ok(prompts.every((p) => p.buttons!.map((b) => b.label).join() === 'Suspend,Remove,OK'));
    } finally {
      activeTasks.delete(busy.id);
    }
  });

  it('the same script ending in ask files, stops and dispatches nothing', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-composite-ask', 'x');
    agents.queue('controller', async (req) => {
      const tools = req.tools as SdkTool[];
      await tools.find((t) => t.name === 'file_task')!.handler({ title: 'First', type: 'feature', description: 'one' }, {});
      return okResult({ outcome: 'ask', reply: 'Which one?' });
    });
    const dispatched: string[] = [];
    const result = await pipeline.run(THREAD, { runTs: TS2, dispatch: (job) => (dispatched.push(job.taskId), 'queued') });
    assert.deepEqual(dispatched, []);
    assert.equal((await fx.tasks.list()).length, 1);
    assert.deepEqual(result.filed, []);
  });

  it('a follow-on change after a file_task of the same message files no duplicate and still dispatches the controller task', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-composite-then', 'x');
    agents
      .queue('controller', async (req) => {
        const tools = req.tools as SdkTool[];
        await tools.find((t) => t.name === 'file_task')!.handler({ title: 'First', type: 'feature', description: 'one' }, {});
        return okResult({ outcome: 'done', reply: 'Filed it.', then: 'change' });
      })
      .queue('extract', extracted(request(TS2, { title: 'First', type: 'feature', description: 'one' })));
    const dispatched: string[] = [];
    const result = await pipeline.run(THREAD, { runTs: TS2, dispatch: (job) => (dispatched.push(job.taskId), 'queued') });
    assert.equal((await fx.tasks.list()).length, 2, 'exactly one new task');
    assert.equal(dispatched[0], 'FAC-2', 'the controller task starts first');
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
  });
});

describe('controller request — resuming (FAC-14)', () => {
  it('forces a solution task judged auto: no from plan: auto yes, plan to report run, judge is not asked again', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-force', 'force FAC-1 from the plan step');
    const judgeCalls = agents.callsTo('judge').length;
    agents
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
    assert.deepEqual(timeline.map((e) => e.step), ['plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report']);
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
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'plan', decision: { reason: 'asked', sketch: 'none' } }]]))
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
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'plan', decision: { reason: 'asked', sketch: 'none' } }]]))
      .queue('plan', planned({ needed: true }));
    const result = await pipeline.run(THREAD, { runTs: TS3 });
    assert.equal(agents.callsTo('plan').length, 1);
    assert.equal(result.tasks[0]?.ending.kind, 'suspended', JSON.stringify(result.tasks[0]?.ending));
    assert.equal(result.tasks[0]?.ending.step, 'plan-sign-off');
  });

  it('an agent abort starts no run', async () => {
    const { agents, pipeline, fx } = await afterDeclined('ctl-abort', 'force FAC-1');
    agents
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

/** The thread a person writes in later, not the one the task was filed from. */
const OTHER = { channel: THREAD.channel, threadTs: '1734260000.000100' };

/** A later mention in another thread. */
async function mention(rig: Rig, text: string, ts = OTHER.threadTs): Promise<ThreadRunResult> {
  await writeThread(rig.fx, [{ ts, user: 'U2', text }]);
  return rig.pipeline.run(OTHER, { runTs: ts });
}

describe('controller — operating a task from another thread', () => {
  it('"implement FAC-1": judged again with the guidance and the earlier refusal, built in its own thread, nothing filed twice', async () => {
    const rig = await afterDeclined('op-implement', 'unused');
    const { fx, agents } = rig;
    agents
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'judge', guidance: 'The size limits are higher now.' }]], 'Judging it again.'))
      .queue('judge', okResult({ auto: true, reason: 'Fits now.', criteria: DEFAULT_CRITERIA, plan: { sketch: 'none', reason: 'r' }, flow: { name: 'solution', reason: 'r' } }))
      .queue('plan', planned({ needed: false }))
      .queue('implement', implementing(GOOD_CHANGE))
      .queue('review', reviewed());
    const result = await mention(rig, 'implement the FAC-1 task which was previously reported');
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.equal((await fx.tasks.list()).length, 1);
    for (const step of ['judge', 'plan', 'implement', 'review']) {
      const order = dataBlocks(agents.callsTo(step).at(-1)!.prompt, 'order').join();
      assert.match(order, /The size limits are higher now\./, step);
      assert.match(order, /Too vague to implement unattended/, step);
      assert.match(order, /previously reported/, step);
    }
    const own = fx.channel.posts.filter((p) => p.thread.threadTs === THREAD.threadTs).map((p) => p.text);
    assert.ok(own.some((t) => t.includes('Resuming FAC-1 from judge')), own.join('\n---\n'));
    assert.equal(await readOrder(createWorkDir(fx.home, 'FAC-1')), undefined, 'a completed run ends the order');
  });

  it('"one-shot FAC-1": the controller decides in place of the judge', async () => {
    const rig = await afterDeclined('op-oneshot', 'unused');
    const { fx, agents } = rig;
    const judgeCalls = agents.callsTo('judge').length;
    agents
      .queue(
        'controller',
        controlling([['resume_task', { key: 'FAC-1', step: 'prepare', decision: { reason: 'The person asked for one-shot.', flow: 'one-shot', sketch: 'none', signoff: 'no', criteria: DEFAULT_CRITERIA } }]]),
      )
      .queue('implement', implementing(GOOD_CHANGE))
      .queue('review', reviewed());
    const result = await mention(rig, 'one-shot FAC-1');
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.equal(agents.callsTo('judge').length, judgeCalls);
    assert.equal(agents.callsTo('plan').length, 0);
    const task = await fx.tasks.read('FAC-1');
    assert.deepEqual([task.auto, task.flow, task.sketch, task.signoff], [true, 'one-shot', 'none', false]);
    assert.ok(logTexts(task).some((l) => l.startsWith('controller: judge overruled — flow one-shot')));
  });

  it('a question starts nothing, and its answer without a key comes back to the controller', async () => {
    const rig = await afterDeclined('op-ask', 'unused');
    const { fx, agents } = rig;
    const before = await fx.tasks.read('FAC-1');
    agents.queue('controller', async (req) => {
      const resume = (req.tools as SdkTool[]).find((t) => t.name === 'resume_task')!;
      const recorded = (await resume.handler({ key: 'FAC-1', step: 'plan', decision: { reason: 'maybe' } }, {})) as { isError?: boolean };
      assert.equal(recorded.isError, undefined);
      return okResult({ outcome: 'ask', reply: 'Judge it again or force it?' });
    });
    const asked = await mention(rig, 'do something about FAC-1');
    assert.deepEqual(asked.tasks, []);
    assert.deepEqual(await fx.tasks.read('FAC-1'), before);
    assert.match(postTexts(fx).at(-1) ?? '', /Judge it again or force it\?\nNothing was started/);

    agents.queue('controller', okResult({ outcome: 'done', reply: 'Fine.' }));
    await writeThread(fx, [{ ts: OTHER.threadTs, user: 'U2', text: 'the second one' }]);
    await rig.pipeline.run(OTHER, { runTs: OTHER.threadTs });
    const call = agents.callsTo('controller').at(-1)!;
    assert.match(dataBlocks(call.prompt, 'question').join(), /Judge it again or force it\?/);
    assert.match(call.prompt, /may change or resume: FAC-1/);
    assert.equal(await readQuestion(fx.home, OTHER), undefined);
  });

  it('overrides change the limits of the run; a limit is still enforced without them', async () => {
    const big = { write: { ...GOOD_CHANGE.write, 'src/big.js': lines(6000, '// line') } };
    const decision = { reason: 'asked', flow: 'solution', sketch: 'none' };
    for (const [label, overrides, ending] of [
      ['op-limit', undefined, 'aborted'],
      ['op-limit-raised', { lines: 7000, rewinds: 0, models: { implement: 'opus' }, stepTimeoutMinutes: 2 }, 'completed'],
    ] as const) {
      const rig = await afterDeclined(label, 'unused');
      rig.agents
        .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'plan', decision, ...(overrides !== undefined ? { overrides } : {}) }]]))
        .queue('plan', planned({ needed: false }))
        .queue('implement', implementing(big), implementing(big), implementing(big))
        .queue('review', reviewed());
      const result = await mention(rig, 'force FAC-1');
      assert.equal(result.tasks[0]?.ending.kind, ending, JSON.stringify(result.tasks[0]?.ending));
      if (overrides !== undefined) {
        const call = rig.agents.callsTo('implement')[0]!;
        assert.equal(call.model, 'opus');
        assert.equal(call.timeoutMs, 120_000);
      }
    }
  });
});

describe('controller — continuing from earlier code', () => {
  const oneShot = { reason: 'asked', flow: 'one-shot', sketch: 'none', signoff: 'no' };

  /** FAC-1 blocked by an agent error, with the change of run 2 on its branch. */
  async function afterFailure(label: string, step: 'implement' | 'review'): Promise<Rig> {
    const rig = await afterDeclined(label, 'unused');
    rig.agents.queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'prepare', decision: oneShot }]]));
    if (step === 'review') rig.agents.queue('implement', implementing(GOOD_CHANGE)).queue('review', { kind: 'error', message: 'overloaded' });
    else {
      rig.agents.queue('implement', async (req) => {
        await applyChange(req.cwd!, GOOD_CHANGE);
        return { kind: 'error', message: 'timed out TIMEOUT-MARKER' };
      });
    }
    const result = await mention(rig, 'one-shot FAC-1');
    assert.equal(result.tasks[0]?.ending.step, step, JSON.stringify(result.tasks[0]?.ending));
    assert.equal(result.tasks[0]?.status, 'blocked');
    return rig;
  }

  const resume = (rig: Rig, args: Record<string, unknown>): void => {
    rig.agents.queue('controller', controlling([['resume_task', { key: 'FAC-1', ...args }]]));
  };

  it('from gates: the checks run on the earlier code without a new implementation', async () => {
    const rig = await afterFailure('op-gates', 'review');
    resume(rig, { step: 'gates', code: 'continue' });
    rig.agents.queue('review', reviewed());
    const result = await mention(rig, 'finish FAC-1');
    const run = result.tasks[0]!;
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    const timeline = await (await openRunDir(run.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => e.step), ['prepare', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report']);
  });

  it('from gates: a check that sends the work back reaches implement', async () => {
    const rig = await afterFailure('op-gates-back', 'review');
    resume(rig, { step: 'gates', code: 'continue' });
    const rejected = reviewed({ criteria: [{ n: 1, verdict: 'not-met', evidence: 'src/greet.js:2' }, { n: 2, verdict: 'cannot-tell', evidence: 'x', manualSteps: 'y' }] });
    rig.agents.queue('review', rejected, reviewed()).queue('implement', implementing({ write: { 'src/extra.js': '// more\n' } }));
    const result = await mention(rig, 'finish FAC-1');
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.equal(rig.agents.callsTo('implement').length, 2);
  });

  it('from implement: uncommitted work of a failed attempt is kept, and its ending is the findings', async () => {
    const rig = await afterFailure('op-implement-on', 'implement');
    resume(rig, { step: 'implement', code: 'continue' });
    rig.agents
      .queue('implement', async (req) => {
        assert.ok(existsSync(join(req.cwd!, 'tests/world.test.js')), 'the earlier change is in the worktree');
        assert.match(dataBlocks(req.prompt, 'findings').join(), /TIMEOUT-MARKER/);
        return okResult({ summary: 'Already there.' });
      })
      .queue('review', reviewed());
    const result = await mention(rig, 'go on with FAC-1');
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.equal((await readOrder(createWorkDir(rig.fx.home, 'FAC-1')))?.continueFrom, undefined);
  });

  it('a forced task stays forced: a plain mention in its thread runs it again, also when the judge refuses', async () => {
    const rig = await afterFailure('op-stays-forced', 'review');
    await writeThread(rig.fx, [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' }, { ts: TS2, user: 'U2', text: 'try again' }]);
    rig.agents
      .queue('extract', extracted())
      .queue('judge', okResult({ auto: false, reason: 'Still too vague.', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'solution', reason: 'r' } }))
      .queue('implement', implementing(GOOD_CHANGE))
      .queue('review', reviewed());
    const result = await rig.pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    const task = await rig.fx.tasks.read('FAC-1');
    assert.equal(task.acceptance.length, DEFAULT_CRITERIA.length, 'unusable criteria do not replace the ones the order was checked with');
    assert.ok(logTexts(task).includes('judge: overruled by the order of U2 — Still too vague.'));
  });

  it('earlier code must be answered for: without code the tool refuses', async () => {
    const rig = await afterFailure('op-code-missing', 'review');
    rig.agents.queue('controller', async (req) => {
      const tool = (req.tools as SdkTool[]).find((t) => t.name === 'resume_task')!;
      const text = async (args: object): Promise<string> => ((await tool.handler({ key: 'FAC-1', ...args }, {})) as { content: { text: string }[] }).content[0]!.text;
      assert.match(await text({ step: 'prepare' }), /code is missing: run 2 left 1 commit/);
      assert.match(await text({ step: 'gates', code: 'fresh' }), /gates needs code to work on/);
      return okResult({ outcome: 'ask', reply: 'Fresh or on top?' });
    });
    const result = await mention(rig, 'again FAC-1');
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
  });

  it('a conflict with the base aborts the run and says so', async () => {
    const rig = await afterFailure('op-conflict', 'review');
    await commitToOrigin(rig.fx, { write: { 'src/greet.js': "module.exports = function greet() {\n  return 'moved on';\n};\n" } }, 'Move on');
    resume(rig, { step: 'gates', code: 'continue' });
    const result = await mention(rig, 'finish FAC-1');
    assert.equal(result.tasks[0]?.ending.kind, 'aborted');
    assert.match(result.tasks[0]?.ending.reason ?? '', /code of run 2 conflicts with the current main/);
  });
});

describe('controller — a task in validation is revised (FAC-24)', () => {
  /** FAC-1 shipped: validation, solution flow, a pull request branch in the origin, a thread asking for the revision. */
  async function shipped(label: string, project = fakeProject()): Promise<{ fx: Fixture; agents: ScriptedAgents; branch: string; pipeline: ReturnType<typeof createThreadPipeline> }> {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const filed = await fx.tasks.create({
      title: 'Greet the whole world',
      type: 'tweak',
      project: 'fake',
      source: `slack:${THREAD.channel}/${TS1}/${TS1}`,
      description: 'The greeting should address the whole world.',
      status: 'validation',
    });
    await fx.tasks.setAcceptance(filed.id, DEFAULT_CRITERIA);
    await fx.tasks.update(filed.id, { auto: true, flow: 'solution', sketch: 'none' });
    const branch = await openPrBranch(fx, filed, { write: { 'src/greet.js': WORLD_SOURCE } });
    await commitToOrigin(fx, { write: { 'src/greet.js': "module.exports = function greet() {\n  return 'hello there';\n};\n" } }, 'the base moves');
    await writeThread(fx, [
      { ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' },
      { ts: TS2, user: 'U2', text: 'FAC-1 has merge conflicts, please fix them' },
    ]);
    const agents = scriptedAgents();
    const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents, project), pullRequests: fakePullRequest(branch) });
    return { fx, agents, branch, pipeline };
  }

  const resolving: AgentScript = async (req) => {
    await applyChange(req.cwd as string, { write: { 'src/greet.js': WORLD_SOURCE } });
    return revised('Resolved the conflict.');
  };
  const reviseNow = controlling([['resume_task', { key: 'FAC-1', step: 'revise', guidance: 'fix the merge conflicts', decision: { reason: 'Conflicts on the PR.', flow: 'revision' } }]], 'Revising.');

  it('runs pr-checkout, revise, revision-checks and push-revision, tells the thread and ends in validation', async () => {
    const { fx, agents, branch, pipeline } = await shipped('ctl-revise');
    agents.queue('controller', reviseNow).queue('revise', resolving);
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    const task = result.tasks[0];
    assert.equal(task?.status, 'validation', JSON.stringify(task?.ending));
    assert.equal(task?.ending.kind, 'completed');
    const timeline = await (await openRunDir(task?.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => e.step), ['pr-checkout', 'revise', 'revision-checks', 'push-revision']);
    assert.ok(postTexts(fx).some((text) => text.startsWith('FAC-1: dry run — nothing pushed')), postTexts(fx).join('\n'));
    assert.equal(agents.callsTo('revise')[0]?.model, 'sonnet');
    assert.ok(logTexts(await fx.tasks.read('FAC-1')).some((l) => l.includes('controller: run from revise')));
    assert.equal((await fx.tasks.read('FAC-1')).flow, 'revision');
    assert.equal(gitOut(fx.origin, ['rev-parse', branch]).length, 40);
  });

  it('a project whose tests always fail gets three revise attempts, then aborts with the task still in validation', async () => {
    const project = fakeProject({ commands: { test: 'node -e "process.exit(1)"' } });
    const { fx, agents, pipeline } = await shipped('ctl-revise-fail', project);
    agents.queue('controller', reviseNow).queue('revise', resolving, resolving, resolving);
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    const task = result.tasks[0];
    assert.equal(agents.callsTo('revise').length, 3);
    assert.equal(task?.ending.kind, 'aborted');
    assert.match(task?.ending.reason ?? '', /rewind limit reached \(2\) at revision-checks/);
    assert.equal(task?.status, 'validation');
    assert.ok(postTexts(fx).some((text) => text.includes('aborted at revision-checks')));
  });

  it('resuming at judge lets the judge choose revision', async () => {
    const { fx, agents, pipeline } = await shipped('ctl-revise-judge');
    agents
      .queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'judge', guidance: 'fix the merge conflicts' }]], 'Judging.'))
      .queue(
        'judge',
        okResult({ auto: true, reason: 'Conflicts.', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'revision', reason: 'PR feedback' } }),
      )
      .queue('revise', resolving);
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    const task = result.tasks[0];
    assert.equal(task?.status, 'validation', JSON.stringify(task?.ending));
    const timeline = await (await openRunDir(task?.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => e.step), ['judge', 'pr-checkout', 'revise', 'revision-checks', 'push-revision']);
    assert.equal((await fx.tasks.read('FAC-1')).acceptance.length, DEFAULT_CRITERIA.length);
  });
});

describe('controller — a status report (FAC-25)', () => {
  it('a report answered done starts no run and changes no task', async () => {
    const fx = await makeFixture('ctl-report');
    fixtures.push(fx);
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world.' }]);
    const agents = scriptedAgents().queue('extract', extracted(request(TS1))).queue('judge', judgedNo);
    const status = async (): Promise<PullRequestStatus> => {
      throw new Error('not expected: no task has a pull request');
    };
    const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents), pullRequestStatus: status });
    await pipeline.run(THREAD);
    const before = await fx.tasks.list();
    const files = await readFile(join(fx.home, 'tasks', 'FAC-1.md'), 'utf8');
    await writeThread(fx, [{ ts: TS2, user: 'U2', text: 'Just tell me what is blocked' }]);
    let listed = '';
    agents.queue('controller', async (req) => {
      const tool = (req.tools as SdkTool[]).find((t) => t.name === 'list_tasks')!;
      listed = ((await tool.handler({}, {})) as { content: { text: string }[] }).content[0]!.text;
      return okResult({ outcome: 'done', reply: 'REPORT FAC-1 waits for an answer.' });
    });
    const result = await pipeline.run(THREAD, { runTs: TS2 });
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
    assert.match(listed, /FAC-1/);
    assert.deepEqual(result.retried, []);
    assert.deepEqual(result.tasks, []);
    const artifact = await (await openRunDir(result.runDir ?? '')).read<{ resumes: unknown[]; updates: unknown[] }>('controller');
    assert.deepEqual([artifact.resumes, artifact.updates], [[], []]);
    assert.equal(existsSync(join(fx.home, 'work', 'FAC-1', 'order.json')), false);
    assert.deepEqual(await fx.tasks.list(), before);
    assert.equal(await readFile(join(fx.home, 'tasks', 'FAC-1.md'), 'utf8'), files);
    assert.match(postTexts(fx).at(-1) ?? '', /REPORT FAC-1/);
  });
  it('a keyless report in a new thread runs the controller, starts no run and changes no task', async () => {
    const rig = await afterDeclined('ctl-report-new-thread', 'unused');
    const { fx, agents } = rig;
    const before = await fx.tasks.list();
    const extractCalls = agents.callsTo('extract').length;
    let listed = '';
    agents.queue('controller', async (req) => {
      const tool = (req.tools as SdkTool[]).find((t) => t.name === 'list_tasks')!;
      listed = ((await tool.handler({}, {})) as { content: { text: string }[] }).content[0]!.text;
      return okResult({ outcome: 'done', reply: 'REPORT FAC-1 waits.' });
    });
    const result = await mention(rig, 'backlog status check');
    assert.equal(result.ending.kind, 'completed', JSON.stringify(result.ending));
    assert.match(listed, /FAC-1/);
    assert.equal(agents.callsTo('controller').length, 1);
    assert.equal(agents.callsTo('extract').length, extractCalls);
    assert.deepEqual(result.tasks, []);
    assert.deepEqual(await fx.tasks.list(), before);
    assert.match(postTexts(fx).at(-1) ?? '', /REPORT FAC-1/);
  });
});

describe('controller — stopping a run (FAC-28)', () => {
  /** FAC-1's run holds at `judge` until it is stopped; `plan` records that it ran. */
  async function holding(label: string) {
    const { fx, agents } = await afterDeclined(label, 'stop FAC-1');
    const deps = pipelineDeps(fx, agents);
    const ran: string[] = [];
    let first = true;
    let started!: () => void;
    const hasStarted = new Promise<void>((resolve) => (started = resolve));
    const steps: Step[] = [
      {
        name: 'judge',
        async run(ctx) {
          ran.push('judge');
          if (!first) return { kind: 'continue' };
          first = false;
          started();
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted === true) resolve();
            ctx.signal?.addEventListener('abort', () => resolve());
            setTimeout(resolve, 10_000).unref();
          });
          return { kind: 'continue' };
        },
      },
      { name: 'plan', async run() { ran.push('plan'); return { kind: 'continue' }; } },
    ];
    const taskPipeline = createTaskPipeline(deps, steps);
    const pipeline = createThreadPipeline(deps, undefined, taskPipeline);
    const inflight = taskPipeline.run('FAC-1', THREAD);
    await hasStarted;
    agents.queue('controller', controlling([['stop_task', { key: 'FAC-1' }]], 'Stopping FAC-1.'));
    const asked = await pipeline.run(THREAD, { runTs: TS2 });
    return { fx, agents, deps, ran, taskPipeline, pipeline, inflight, asked };
  }

  it('stops the run in flight at its step and sets the task to blocked, logging the requester', async () => {
    const { fx, ran, inflight, asked } = await holding('ctl-stop-run');
    const run = await inflight;
    assert.equal(asked.harnessError, false, JSON.stringify(asked));
    assert.equal(run.ending.kind, 'stopped');
    assert.equal(run.ending.status, 'blocked');
    assert.deepEqual(ran, ['judge'], 'the later step did not run');
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.status, 'blocked');
    assert.ok(existsSync(join(createWorkDir(fx.home, 'FAC-1').path, 'stopped.json')));
    assert.ok(logTexts(task).some((l) => l === 'controller: run stopped, task blocked, asked by U2'), logTexts(task).join('\n'));
    assert.ok(postTexts(fx).some((p) => p.includes('- Stopping FAC-1')));
    assert.ok(postTexts(fx).some((p) => p.includes('FAC-1: stopped at judge') && p.includes('stays blocked')));
  });

  it('stays blocked: a later mention, a retry and a run start no work; the run stops before its first step', async () => {
    const { fx, agents, ran, taskPipeline, pipeline, inflight } = await holding('ctl-stop-stays');
    await inflight;
    await appendThread(fx, { ts: TS3, user: 'U3', text: 'any news?' });
    agents.queue('controller', followOn('change', 'chatter')).queue('extract', extracted());
    const later = await pipeline.run(THREAD, { runTs: TS3 });
    assert.deepEqual(later.retried, []);
    assert.equal(later.tasks.length, 0);
    assert.equal((await fx.tasks.read('FAC-1')).status, 'blocked');

    const again = await taskPipeline.run('FAC-1', THREAD);
    assert.equal(again.ending.kind, 'stopped');
    assert.equal(again.ending.status, 'blocked');
    assert.equal(again.ending.step, 'judge');
    assert.deepEqual(ran, ['judge'], 'no step ran');
    assert.equal((await fx.tasks.read('FAC-1')).status, 'blocked');
  });

  it('a later controller request resumes it through resume_task: the marker goes and the run starts', async () => {
    const { fx, agents, ran, pipeline, inflight } = await holding('ctl-stop-resume');
    await inflight;
    await appendThread(fx, { ts: TS3, user: 'U3', text: 'resume FAC-1' });
    agents.queue('controller', controlling([['resume_task', { key: 'FAC-1', step: 'judge' }]], 'Resuming.'));
    const result = await pipeline.run(THREAD, { runTs: TS3 });
    assert.equal(result.harnessError, false, JSON.stringify(result));
    assert.equal(existsSync(join(createWorkDir(fx.home, 'FAC-1').path, 'stopped.json')), false);
    assert.deepEqual(ran, ['judge', 'judge', 'plan']);
    assert.equal(result.tasks[0]?.ending.kind, 'completed', JSON.stringify(result.tasks[0]?.ending));
    assert.ok(logTexts(await fx.tasks.read('FAC-1')).some((l) => l.startsWith('controller: run from judge')));
  });
});

describe('controller request — closing (FAC-31)', () => {
  it('close_task closes the task and reaches the dispatcher through options.cancel', async () => {
    const { fx, agents, pipeline } = await afterDeclined('ctl-close-cancel', 'close FAC-1, it is a duplicate');
    agents
      .queue('controller', controlling([['close_task', { key: 'FAC-1', reason: 'duplicate' }]], 'Closed FAC-1.'));
    const cancelled: string[] = [];
    const result = await pipeline.run(THREAD, { runTs: TS2, cancel: (id) => (cancelled.push(id), true) });
    assert.equal(result.harnessError, false, JSON.stringify(result));
    assert.deepEqual(cancelled, ['FAC-1']);
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.status, 'discarded');
    assert.ok(logTexts(task).some((l) => l === 'controller: closed — duplicate, asked by U2'));
    assert.ok(postTexts(fx).some((p) => p.includes('- Changed FAC-1: closed (was triaged)')));
  });
});

describe('controller request — interactive sessions (FAC-5)', () => {
  it('lists and terminates an open session through the thread pipeline', async () => {
    const { fx, agents } = await afterDeclined('ctl-sessions', 'unused');
    const sessionThread = { channel: THREAD.channel, threadTs: '1734251999.000009' };
    const manager = createSessionManager({
      factory: factoryConfig(fx),
      channel: fx.channel,
      contextFor: () => ({ project: fakeProject(), agents, tasks: fx.tasks }),
      timers: { now: () => 0, setTimeout: () => 0, clearTimeout: () => {} },
      cwd: fx.root,
      log: () => {},
    });
    agents.queue('session', okResult({ reply: 'hi', close: false }));
    await manager.launch({ thread: sessionThread, model: 'sonnet', requestedBy: 'U1', firstMessage: { ts: sessionThread.threadTs, user: 'U1', text: 'start' } });
    await manager.idle();
    const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents), sessionControl: manager });
    agents
      .queue('controller', controlling([['list_sessions', {}], ['terminate_session', { channel: sessionThread.channel, threadTs: sessionThread.threadTs }]], 'Ended it.'));
    await writeThread(fx, [{ ts: OTHER.threadTs, user: 'U2', text: 'end the interactive session' }]);
    const result = await pipeline.run(OTHER, { runTs: OTHER.threadTs });
    assert.equal(result.harnessError, false, JSON.stringify(result));
    assert.equal(manager.owns(sessionThread), false);
    assert.ok(fx.channel.posts.some((p) => p.thread.threadTs === sessionThread.threadTs && p.text.startsWith('Interactive session ended: terminated by')));
  });
});
