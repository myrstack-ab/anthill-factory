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

// FACTORY_SPEC §4.5 "Plan fields": judge writes only the undecided plan fields, applies
// `sketch ⇒ signoff`, appends a dated Plan entry when it wrote a field, and keeps an approved
// sketch's criterion.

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

describe('planDecision — the plan fields judge writes (FACTORY_SPEC §4.5)', () => {
  const answer = { sketch: 'options' as const, signoff: true, reason: 'The layout is open.' };

  it('both fields undecided: writes both from the answer; the entry names them and the agent reason', () => {
    assert.deepEqual(planDecision({}, answer), { sketch: 'options', signoff: true, entry: 'sketch: options, signoff: yes — The layout is open.' });
  });

  it('a decided field is never written; only the undecided one is', () => {
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.deepEqual(planDecision({ sketch: 'none' }, { sketch: 'options', signoff: true, reason: 'Hard to undo.' }), {
      signoff: true,
      entry: 'signoff: yes — Hard to undo.',
    });
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.deepEqual(planDecision({ signoff: true }, { sketch: 'none', signoff: false, reason: 'Routine.' }), {
      sketch: 'none',
      entry: 'sketch: none — Routine.',
    });
  });

  it('both fields decided and consistent: nothing is written', () => {
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.equal(planDecision({ sketch: 'none', signoff: false }, answer), undefined);
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.equal(planDecision({ sketch: 'single', signoff: true }, answer), undefined);
  });

  it('no answer (an older fake agent) decides nothing', () => {
    assert.equal(planDecision({}, undefined), undefined);
  });

  it('sketch other than none forces signoff: yes, with the rule named in the entry', () => {
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.deepEqual(planDecision({}, { sketch: 'single', signoff: false, reason: 'Settled design.' }), {
      sketch: 'single',
      signoff: true,
      entry: 'sketch: single, signoff: yes — Settled design.; mock-ups are always signed off',
    });
  });

  it('the sketch ⇒ signoff rule also applies to fields a person decided; the agent reason is left out when the agent wrote nothing', () => {
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.deepEqual(planDecision({ sketch: 'options', signoff: false }, answer), {
      signoff: true,
      entry: 'signoff: yes — mock-ups are always signed off',
    });
  });

  it('sketch none leaves signoff as answered', () => {
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.deepEqual(planDecision({}, { sketch: 'none', signoff: false, reason: 'Routine.' }), {
      sketch: 'none',
      signoff: false,
      entry: 'sketch: none, signoff: no — Routine.',
    });
  });
});

describe('planFieldsText — what the judge prompt says about the plan fields', () => {
  it('names each field undecided or decided, and lists earlier Plan entries', () => {
    const text = planFieldsText({ sketch: 'options', plan: ['2026-12-01 sketch: options, signoff: yes — EARLIER-ENTRY'] });
    assert.match(text, /`sketch`: options — decided/);
    assert.match(text, /`signoff`: undecided/);
    assert.ok(text.includes('EARLIER-ENTRY'), text);
  });
});

describe('judge — undecided plan fields are decided and written (FACTORY_SPEC §4.5)', () => {
  let run: RouteRun;

  before(async () => {
    run = await runJudge(judgedRoute({ sketch: 'options', signoff: true }));
  });

  it('continues and writes sketch and signoff to the task file frontmatter', async () => {
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.match(run.file, /^sketch: options$/m);
    assert.match(run.file, /^signoff: yes$/m);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'options');
    assert.equal(stored.signoff, true);
  });

  it('appends one dated Plan entry "sketch: options, signoff: yes — <reason>"', async () => {
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.plan?.length, 1);
    const entry = stored.plan?.[0] ?? '';
    assert.match(entry, DATED);
    assert.equal(entry.replace(DATED, ''), `sketch: options, signoff: yes — ${ROUTE_REASON}`);
    assert.ok(run.file.includes('## Plan\n- '), run.file);
  });

  it('the artifact records the fields and what this run wrote', async () => {
    const artifact = await run.ctx.run.read<JudgeArtifact>('judge');
    assert.equal(artifact.plan.sketch, 'options');
    // @ts-expect-error -- `signoff` is decided by `plan` (PLAN_SPEC §2); this case awaits its rewrite
    assert.equal(artifact.plan.signoff, true);
    assert.deepEqual(artifact.plan.written, { sketch: 'options', signoff: true, entry: `sketch: options, signoff: yes — ${ROUTE_REASON}` });
  });

  it('the prompt shows both fields as undecided', () => {
    const req = run.agents.calls[0];
    assert.ok(req);
    assert.match(req.prompt, /`sketch`: undecided/);
    assert.match(req.prompt, /`signoff`: undecided/);
  });
});

describe('judge — sketch ⇒ signoff: yes (FACTORY_SPEC §4.5)', () => {
  it('an answer sketch: single with signoff: false is written as signoff: yes', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'single', signoff: false }));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'single');
    assert.equal(stored.signoff, true);
    assert.match(stored.plan?.[0] ?? '', /signoff: yes — .*mock-ups are always signed off$/);
  });

  it('a person\'s sketch: options with signoff: no gets signoff: yes', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'none', signoff: false }), { sketch: 'options', signoff: false });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'options', 'the decided sketch stands');
    assert.equal(stored.signoff, true);
  });
});

describe('judge — decided plan fields stand (FACTORY_SPEC §4.5)', () => {
  it('fields a person set are not changed and no Plan entry is appended', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options', signoff: true }), { sketch: 'none', signoff: false });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'none');
    assert.equal(stored.signoff, false);
    assert.equal(stored.plan, undefined);
    assert.doesNotMatch(run.file, /## Plan/);
    assert.equal((await run.ctx.run.read<JudgeArtifact>('judge')).plan.written, null);
  });

  it('the prompt shows the decided fields as decided', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options', signoff: true }), { sketch: 'none', signoff: false });
    const prompt = run.agents.calls[0]?.prompt ?? '';
    assert.match(prompt, /`sketch`: none — decided/);
    assert.match(prompt, /`signoff`: no — decided/);
  });

  it('one decided field: only the other is written, and the entry names only it', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options', signoff: false, reason: 'Hard to undo.' }), { sketch: 'none' });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.sketch, 'none');
    assert.equal(stored.signoff, false);
    assert.equal(stored.plan?.[0]?.replace(DATED, ''), 'signoff: no — Hard to undo.');
  });

  it('a second judge run over fields the first decided writes no second entry', async () => {
    const first = await runJudge(judgedRoute({ sketch: 'single', signoff: true }));
    const id = first.ctx.task.id;
    const ctx = await newRun(fx, { taskId: id });
    ctx.work = createWorkDir(fx.home, id);
    ctx.factory = factoryConfig(fx);
    ctx.agents = scriptedAgents().queue('judge', judgedRoute({ sketch: 'none', signoff: false }));
    await createJudgeStep({ remote: fx.origin }).run(ctx);
    const stored = await fx.tasks.read(id);
    assert.equal(stored.sketch, 'single');
    assert.equal(stored.signoff, true);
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
    const run = await runJudge(judgedRoute({ sketch: 'options', signoff: true }), {}, withApproval);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.deepEqual(
      stored.acceptance.map(({ method, text }) => ({ method, text })),
      [...DEFAULT_CRITERIA, { method: 'human', text: CRITERION }],
    );
  });

  it('is not added twice when judge already wrote it', async () => {
    const criteria = [...DEFAULT_CRITERIA, { method: 'human' as const, text: CRITERION }];
    const run = await runJudge(judgedRoute({ sketch: 'options', signoff: true }, true, criteria), {}, withApproval);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.acceptance.filter((c) => c.text === CRITERION).length, 1);
  });

  it('a plan sign-off adds no sketch criterion', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'none', signoff: true }), {}, async (ctx) => {
      await ctx.work!.write(
        'signoff-sketches',
        renderSignoffSlot({ subject: 'plan', by: 'U1', when: '2026-12-16T10:02:11Z', link: '', quote: 'go' }),
      );
    });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.acceptance.length, DEFAULT_CRITERIA.length);
  });
});
