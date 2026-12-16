import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createJudgeStep, planDecision, planFieldsText } from '../../src/steps/judge.js';
import type { JudgeArtifact } from '../../src/steps/judge.js';
import type { TaskUpdate } from '../../src/tasks/store.js';
import type { StepResult } from '../../src/types.js';
import { approvedSketchCriterion, renderSignoffSlot } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  DEFAULT_CRITERIA,
  factoryConfig,
  judged,
  judgedRoute,
  makeFixture,
  newRun,
  ROUTE_REASON,
  scriptedAgents,
  TS1,
  TS2,
  writeThread,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "Plan fields": judge decides only `sketch` (`plan` decides `signoff`). It
// writes `sketch` only when undecided, appends a dated Plan entry when it wrote it, never touches
// `signoff`, and keeps an approved sketch's criterion.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('judge-route');
  await writeThread(fx, [
    { ts: TS1, user: 'U1', text: 'The empty state needs a call to action.' },
    { ts: TS2, user: 'U1', text: 'Something friendly, you pick the layout.' },
  ]);
});

after(async () => {
  await fx.cleanup();
});

interface RouteRun {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  result: StepResult;
  file: string;
}

/** Files a task (`status: new`), applies `fields` as a person editing the file would, runs judge once with the work directory set. */
async function runJudge(answer: AgentScript, fields: TaskUpdate = {}, prepare?: (ctx: TaskRunContext) => Promise<void>): Promise<RouteRun> {
  const filed = await fx.tasks.create({
    title: 'Empty state call to action',
    type: 'tweak',
    project: 'fake',
    source: `slack:C0123ABCD/${TS1}/${TS2}`,
    description: 'The empty state shows nothing.',
  });
  if (Object.keys(fields).length > 0) await fx.tasks.update(filed.id, fields);
  const ctx = await newRun(fx, { taskId: filed.id });
  ctx.work = createWorkDir(fx.home, filed.id);
  ctx.factory = factoryConfig(fx);
  const agents = scriptedAgents().queue('judge', answer);
  ctx.agents = agents;
  await prepare?.(ctx);
  const result = await createJudgeStep({ remote: fx.origin }).run(ctx);
  const file = (await readFile(join(fx.home, 'tasks', `${filed.id}.md`), 'utf8')).replace(/\r\n/g, '\n');
  return { ctx, agents, result, file };
}

const DATED = /^\d{4}-\d{2}-\d{2} /;

describe('planDecision — the plan field judge writes (FACTORY_SPEC §4.5)', () => {
  it('sketch undecided: writes it from the answer; the entry names it and the agent reason', () => {
    assert.deepEqual(planDecision({}, { sketch: 'options', reason: 'The layout is open.' }), {
      sketch: 'options',
      entry: 'sketch: options — The layout is open.',
    });
    assert.deepEqual(planDecision({}, { sketch: 'none', reason: 'Routine.' }), { sketch: 'none', entry: 'sketch: none — Routine.' });
  });

  it('sketch decided: nothing is written, whatever the answer', () => {
    assert.equal(planDecision({ sketch: 'none' }, { sketch: 'options', reason: 'Open layout.' }), undefined);
    assert.equal(planDecision({ sketch: 'single' }, { sketch: 'single', reason: 'Settled.' }), undefined);
  });

  it('no answer (an older fake agent) decides nothing', () => {
    assert.equal(planDecision({}, undefined), undefined);
  });

  it('a blank reason reads "no reason given"; whitespace in the reason is folded', () => {
    assert.deepEqual(planDecision({}, { sketch: 'single', reason: '  ' }), { sketch: 'single', entry: 'sketch: single — no reason given' });
    assert.deepEqual(planDecision({}, { sketch: 'single', reason: 'One\n  layout.' }), { sketch: 'single', entry: 'sketch: single — One layout.' });
  });

  it('a sketch never forces signoff: the decision carries no signoff', () => {
    const decision = planDecision({}, { sketch: 'options', reason: 'Open layout.' });
    assert.ok(decision !== undefined);
    assert.equal('signoff' in decision, false);
  });
});

describe('planFieldsText — what the judge prompt says about the plan field', () => {
  it('names sketch undecided or decided, and lists earlier Plan entries', () => {
    const decided = planFieldsText({ sketch: 'options', plan: ['2026-12-01 sketch: options — EARLIER-ENTRY'] });
    assert.match(decided, /`sketch`: options — decided/);
    assert.ok(decided.includes('EARLIER-ENTRY'), decided);
    assert.match(planFieldsText({}), /`sketch`: undecided/);
  });

  it('says nothing about signoff: plan decides it', () => {
    assert.doesNotMatch(planFieldsText({ sketch: 'none' }), /signoff/);
    assert.doesNotMatch(planFieldsText({}), /signoff/);
  });
});

describe('judge — an undecided sketch is decided and written (FACTORY_SPEC §4.5)', () => {
  let run: RouteRun;

  before(async () => {
    run = await runJudge(judgedRoute({ sketch: 'options' }));
  });

  it('continues and writes sketch to the task file frontmatter; signoff stays undecided', async () => {
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.match(run.file, /^sketch: options$/m);
    assert.doesNotMatch(run.file, /^signoff:/m);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'options');
    assert.equal(stored.signoff, undefined);
  });

  it('appends one dated Plan entry "sketch: options — <reason>"', async () => {
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.plan?.length, 1);
    const entry = stored.plan?.[0] ?? '';
    assert.match(entry, DATED);
    assert.equal(entry.replace(DATED, ''), `sketch: options — ${ROUTE_REASON}`);
    assert.ok(run.file.includes('## Plan\n- '), run.file);
  });

  it('the artifact records the field and what this run wrote', async () => {
    const artifact = await run.ctx.run.read<JudgeArtifact>('judge');
    assert.deepEqual(artifact.plan, { sketch: 'options', written: { sketch: 'options', entry: `sketch: options — ${ROUTE_REASON}` } });
  });

  it('the prompt shows sketch as undecided and asks for no signoff', () => {
    const req = run.agents.calls[0];
    assert.ok(req);
    assert.match(req.prompt, /`sketch`: undecided/);
    assert.doesNotMatch(req.prompt, /`signoff`/);
  });
});

describe('judge — sketch none or single (FACTORY_SPEC §4.5)', () => {
  it('sketch: single is written as single; signoff is not written', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'single', reason: 'Settled design.' }));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'single');
    assert.equal(stored.signoff, undefined);
    assert.equal(stored.plan?.[0]?.replace(DATED, ''), 'sketch: single — Settled design.');
  });

  it('sketch: none is written as none', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'none', reason: 'Routine.' }));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'none');
    assert.equal(stored.plan?.[0]?.replace(DATED, ''), 'sketch: none — Routine.');
  });
});

describe('judge — decided plan fields stand (FACTORY_SPEC §4.5)', () => {
  it('a sketch a person set is not changed and no Plan entry is appended', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options' }), { sketch: 'none' });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'none');
    assert.equal(stored.plan, undefined);
    assert.doesNotMatch(run.file, /## Plan/);
    assert.equal((await run.ctx.run.read<JudgeArtifact>('judge')).plan.written, null);
  });

  it('the prompt shows the decided sketch as decided', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options' }), { sketch: 'none' });
    const prompt = run.agents.calls[0]?.prompt ?? '';
    assert.match(prompt, /`sketch`: none — decided/);
  });

  it('a signoff a person set is left as it is, whatever the sketch', async () => {
    for (const signoff of [true, false]) {
      const run = await runJudge(judgedRoute({ sketch: 'options' }), { signoff });
      const stored = await fx.tasks.read(run.ctx.task.id);
      assert.equal(stored.sketch, 'options');
      assert.equal(stored.signoff, signoff);
      assert.equal(stored.plan?.length, 1);
      assert.equal(stored.plan?.[0]?.replace(DATED, ''), `sketch: options — ${ROUTE_REASON}`);
    }
  });

  it('a second judge run over a sketch the first decided writes no second entry', async () => {
    const first = await runJudge(judgedRoute({ sketch: 'single' }));
    const id = first.ctx.task.id;
    const ctx = await newRun(fx, { taskId: id });
    ctx.work = createWorkDir(fx.home, id);
    ctx.factory = factoryConfig(fx);
    ctx.agents = scriptedAgents().queue('judge', judgedRoute({ sketch: 'none' }));
    await createJudgeStep({ remote: fx.origin }).run(ctx);
    const stored = await fx.tasks.read(id);
    assert.equal(stored.sketch, 'single');
    assert.equal(stored.plan?.length, 1);
  });

  it('an answer without plan (an older fake) writes no field and no entry', async () => {
    const run = await runJudge(judged(true));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, undefined);
    assert.equal(stored.signoff, undefined);
    assert.equal(stored.plan, undefined);
  });
});

describe('judge — an approved sketch\'s criterion is kept on a later run (FACTORY_SPEC §4.5)', () => {
  const CRITERION = approvedSketchCriterion(2, 1);

  async function withApproval(ctx: TaskRunContext): Promise<void> {
    await ctx.work!.write(
      'signoff-sketches',
      renderSignoffSlot({
        subject: 'sketches',
        round: 1,
        option: 2,
        title: 'Button below the text',
        source: 'sketches/round-1/2.md',
        by: 'U1',
        when: '2026-12-16T10:02:11Z',
        link: 'https://slack.com/archives/C0123ABCD/p1',
        quote: 'option 2',
      }),
    );
  }

  it('re-appends "[human] The result matches the approved sketch, option 2 (round 1)" after the criteria judge wrote', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options' }), {}, withApproval);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.deepEqual(
      stored.acceptance.map(({ method, text }) => ({ method, text })),
      [...DEFAULT_CRITERIA, { method: 'human', text: CRITERION }],
    );
  });

  it('is not added twice when judge already wrote it', async () => {
    const criteria = [...DEFAULT_CRITERIA, { method: 'human' as const, text: CRITERION }];
    const run = await runJudge(judgedRoute({ sketch: 'options' }, true, criteria), {}, withApproval);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.acceptance.filter((c) => c.text === CRITERION).length, 1);
  });

  it('a plan sign-off adds no sketch criterion', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'none' }), {}, async (ctx) => {
      await ctx.work!.write(
        'signoff-plan',
        renderSignoffSlot({ subject: 'plan', round: 1, by: 'U1', when: '2026-12-16T10:02:11Z', link: '', quote: 'go' }),
      );
    });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.acceptance.length, DEFAULT_CRITERIA.length);
  });
});
