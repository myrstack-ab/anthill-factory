import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { controllerMessage, controllerStep, createControllerTools, startStepFor } from '../../src/steps/controller.js';
import type { ControllerSession } from '../../src/steps/controller.js';
import type { ThreadArtifact } from '../../src/steps/read-thread.js';
import type { RunContext, SdkTool } from '../../src/types.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { logTexts, makeFixture, newRun, okResult, scriptedAgents, THREAD, TS1 } from '../fixture.js';
import type { Fixture, TaskRunContext } from '../fixture.js';

const fixtures: Fixture[] = [];
after(async () => {
  for (const fx of fixtures) await fx.cleanup();
});

interface Rig {
  fx: Fixture;
  ctx: TaskRunContext;
  session: ControllerSession;
  call(tool: 'get_task' | 'update_task' | 'resume_task', args: Record<string, string>): Promise<{ text: string; isError: boolean }>;
}

async function rig(label: string, keys = ['FAC-1']): Promise<Rig> {
  const fx = await makeFixture(label);
  fixtures.push(fx);
  const ctx = await newRun(fx);
  const session: ControllerSession = { keys, requestedBy: 'U9', updates: [], resumes: new Map() };
  const tools = createControllerTools(ctx, session);
  return {
    fx,
    ctx,
    session,
    async call(name, args) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, `tool ${name}`);
      const result = (await found.handler(args, {})) as { content: { type: string; text: string }[]; isError?: boolean };
      return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true };
    },
  };
}

async function setup(r: Rig, fields: Parameters<Fixture['tasks']['update']>[1]): Promise<void> {
  await r.fx.tasks.update('FAC-1', fields);
}

const fileOf = (r: Rig): Promise<string> => readFile(join(r.fx.home, 'tasks', 'FAC-1.md'), 'utf8');

describe('controller — get_task (FAC-14)', () => {
  it('returns the filed task, also for a lower-case key', async () => {
    const r = await rig('ctl-get');
    for (const key of ['FAC-1', 'fac-1']) {
      const got = await r.call('get_task', { key });
      assert.equal(got.isError, false);
      const task = JSON.parse(got.text) as { id: string; title: string; status: string; steps: string[]; acceptance: string[] };
      assert.equal(task.id, 'FAC-1');
      assert.equal(task.title, 'Greet the whole world');
      assert.equal(task.status, 'triaged');
      assert.ok(task.steps.includes('plan'));
      assert.equal(task.acceptance.length, 2);
    }
  });

  it('is an error for an unknown key, a malformed key and another project\'s task', async () => {
    const r = await rig('ctl-get-bad');
    const other = await r.fx.tasks.create({ title: 'Other', type: 'bug', project: 'elsewhere', source: 'slack:C0123ABCD/1/1', description: 'd' });
    assert.deepEqual(await r.call('get_task', { key: 'FAC-99' }), { text: 'task not found: FAC-99', isError: true });
    assert.equal((await r.call('get_task', { key: '../tasks/FAC-1' })).isError, true);
    assert.equal((await r.call('get_task', { key: 'XYZ-1' })).isError, true);
    const foreign = await r.call('get_task', { key: other.id });
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /not found/);
  });
});

describe('controller — update_task (FAC-14)', () => {
  it('sets auto and flow; the file parses with every other field unchanged', async () => {
    const r = await rig('ctl-update');
    await setup(r, { auto: false, flow: 'one-shot' });
    const before = await r.fx.tasks.read('FAC-1');
    assert.equal((await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' })).isError, false);
    assert.equal((await r.call('update_task', { key: 'fac-1', field: 'flow', value: 'solution' })).isError, false);
    const after = await r.fx.tasks.read('FAC-1');
    assert.equal(after.auto, true);
    assert.equal(after.flow, 'solution');
    assert.deepEqual({ ...after, auto: before.auto, flow: before.flow, log: before.log }, before);
    assert.deepEqual(r.session.updates, ['FAC-1: auto yes (was no)', 'FAC-1: flow solution (was one-shot)']);
    assert.ok(logTexts(after).includes('controller: auto yes (was no), asked by U9'));
  });

  it('rejects status, invented fields and invented values; the file stays byte-identical', async () => {
    const r = await rig('ctl-update-bad');
    const before = await fileOf(r);
    const attempts = [
      { field: 'status', value: 'done' },
      { field: 'title', value: 'x' },
      { field: 'sketch', value: 'none' },
      { field: '__proto__', value: 'x' },
      { field: 'flow', value: 'turbo' },
      { field: 'auto', value: 'maybe' },
      { field: 'auto', value: 'true' },
    ];
    for (const a of attempts) {
      const result = await r.call('update_task', { key: 'FAC-1', ...a });
      assert.equal(result.isError, true, JSON.stringify(a));
    }
    assert.match((await r.call('update_task', { key: 'FAC-1', field: 'status', value: 'done' })).text, /allowed fields: auto, flow/);
    assert.equal(await fileOf(r), before);
    assert.deepEqual(r.session.updates, []);
  });

  it('an update that changes nothing succeeds and writes nothing', async () => {
    const r = await rig('ctl-update-same');
    await setup(r, { auto: true });
    const before = await fileOf(r);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
    assert.equal(result.isError, false);
    assert.equal(await fileOf(r), before);
  });

  it('rejects a key the message does not name', async () => {
    const r = await rig('ctl-update-key', ['FAC-2']);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
    assert.equal(result.isError, true);
    assert.match(result.text, /not named in the request/);
  });

  it('rejects a task that is in-progress, validation or done', async () => {
    const r = await rig('ctl-update-status');
    for (const status of ['in-progress', 'validation', 'done'] as const) {
      await setup(r, { status });
      const result = await r.call('update_task', { key: 'FAC-1', field: 'auto', value: 'yes' });
      assert.equal(result.isError, true, status);
      assert.match(result.text, new RegExp(status));
    }
  });

  it('rejects a real change after a resume is recorded', async () => {
    const r = await rig('ctl-update-after');
    await setup(r, { auto: true });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'plan' })).isError, false);
    const result = await r.call('update_task', { key: 'FAC-1', field: 'flow', value: 'one-shot' });
    assert.equal(result.isError, true);
    assert.match(result.text, /update before resuming/);
    assert.equal((await r.fx.tasks.read('FAC-1')).flow, undefined);
  });
});

describe('controller — resume_task (FAC-14)', () => {
  it('rejects an unknown step and lists the valid ones', async () => {
    const r = await rig('ctl-resume-unknown');
    await setup(r, { auto: true, flow: 'solution' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'deploy' });
    assert.equal(result.isError, true);
    assert.match(result.text, /valid steps: judge, plan, plan-sign-off/);
    assert.equal(r.session.resumes.size, 0);
  });

  it('rejects plan for a one-shot task', async () => {
    const r = await rig('ctl-resume-oneshot');
    await setup(r, { auto: true, flow: 'one-shot' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'plan' });
    assert.equal(result.isError, true);
    assert.match(result.text, /one-shot/);
  });

  it('rejects a step after judge while auto is no or undecided, accepts judge', async () => {
    const r = await rig('ctl-resume-auto');
    await setup(r, { auto: false });
    const refused = await r.call('resume_task', { key: 'FAC-1', step: 'plan' });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /set auto to yes/);
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'judge' })).isError, false);
  });

  it('records gates as a run that starts at prepare', async () => {
    const r = await rig('ctl-resume-gates');
    await setup(r, { auto: true, flow: 'solution' });
    const result = await r.call('resume_task', { key: 'FAC-1', step: 'gates' });
    assert.equal(result.isError, false);
    assert.match(result.text, /restarts at prepare/);
    assert.deepEqual(r.session.resumes.get('FAC-1'), { taskId: 'FAC-1', requested: 'gates', startAt: 'prepare', thread: THREAD });
    assert.equal(startStepFor('solution', 'plan'), 'plan');
    assert.equal(startStepFor('solution', 'prepare'), 'prepare');
    assert.equal(startStepFor('investigate', 'investigate'), 'investigate');
  });

  it('rejects a task filed from another channel', async () => {
    const r = await rig('ctl-resume-channel');
    await setup(r, { auto: true, source: 'slack:C0OTHER99/1.1/1.1' });
    assert.equal((await r.call('resume_task', { key: 'FAC-1', step: 'plan' })).isError, true);
  });

  it('mentions an attached spec', async () => {
    const r = await rig('ctl-resume-attach');
    await setup(r, { auto: true });
    const { writeFile } = await import('node:fs/promises');
    const doc = join(r.fx.root, 'spec-doc.md');
    await writeFile(doc, 'spec', 'utf8');
    await createWorkDir(r.fx.home, 'FAC-1').attach('spec', doc);
    assert.match((await r.call('resume_task', { key: 'FAC-1', step: 'plan' })).text, /attached spec/);
  });
});

describe('controller — the agent and its message (FAC-14)', () => {
  async function stepRig(label: string): Promise<{ ctx: RunContext; agents: ReturnType<typeof scriptedAgents> }> {
    const fx = await makeFixture(label);
    fixtures.push(fx);
    const ctx = await newRun(fx);
    const agents = scriptedAgents();
    ctx.agents = agents;
    ctx.mentionTs = TS1;
    const thread: ThreadArtifact = { channel: THREAD.channel, threadTs: THREAD.threadTs, messages: [{ ts: TS1, user: 'U7', text: 'force FAC-1 please' }] };
    await ctx.run.write('thread', thread);
    return { ctx, agents };
  }

  it('gets access none, no cwd and exactly get_task, update_task and resume_task', async () => {
    const { ctx, agents } = await stepRig('ctl-agent');
    agents.queue('controller', okResult({ reply: 'Nothing to do.' }));
    assert.deepEqual(await controllerStep.run(ctx), { kind: 'continue' });
    const request = agents.callsTo('controller')[0]!;
    assert.equal(request.access, 'none');
    assert.equal(request.cwd, undefined);
    assert.deepEqual((request.tools as SdkTool[]).map((t) => t.name), ['get_task', 'update_task', 'resume_task']);
    assert.deepEqual(await ctx.run.read('controller'), { reply: 'Nothing to do.', updates: [], resumes: [], costUsd: 0.01 });
  });

  it('an agent abort drops recorded resumes and names the changes already made', async () => {
    const { ctx, agents } = await stepRig('ctl-agent-abort');
    agents.queue('controller', async (req) => {
      const tools = req.tools as SdkTool[];
      await tools.find((t) => t.name === 'update_task')!.handler({ key: 'FAC-1', field: 'auto', value: 'yes' }, {});
      return { kind: 'abort', reason: 'cannot do it' };
    });
    const result = await controllerStep.run(ctx);
    assert.equal(result.kind, 'abort');
    assert.match((result as { reason: string }).reason, /changes already made: FAC-1: auto yes \(was undecided\)/);
    assert.equal(await ctx.run.has('controller'), false);
  });

  it('controllerMessage lists the reply, the changes and each run, and where replies go', () => {
    const text = controllerMessage(
      {
        reply: 'Forcing it.',
        updates: ['FAC-1: auto yes (was no)'],
        resumes: [
          { taskId: 'FAC-1', requested: 'gates', startAt: 'prepare', thread: { channel: 'C1', threadTs: '9.9' } },
        ],
        costUsd: 0,
      },
      { channel: 'C1', threadTs: '1.1' },
    );
    assert.match(text, /^Forcing it\./);
    assert.match(text, /- Changed FAC-1: auto yes \(was no\)/);
    assert.match(text, /- Resuming FAC-1 from prepare \(gates needs a worktree/);
    assert.match(text, /replies will appear in its own thread \(9\.9\)/);
  });
});
