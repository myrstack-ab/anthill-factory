import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { judgeSchema, createJudgeStep, flowDecision, planDecision, planFieldsText, unsupervisedDecision } from '../../src/steps/judge.js';
import type { JudgeArtifact } from '../../src/steps/judge.js';
import type { TaskUpdate } from '../../src/tasks/store.js';
import type { StepResult } from '../../src/types.js';
import { approvedSketchCriterion, renderSignoffSlot } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  DEFAULT_CRITERIA,
  factoryConfig,
  judged,
  okResult,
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

// FACTORY_SPEC §4.2 "Flows": judge picks the flow and records it on the task.

const flowAnswer = (name: 'one-shot' | 'solution', sketch: 'none' | 'single' | 'options' = 'none') =>
  okResult({
    auto: true,
    reason: 'A routine change.',
    criteria: DEFAULT_CRITERIA,
    plan: { sketch, reason: ROUTE_REASON },
    flow: { name, reason: `Because ${name}.` },
  });

describe('flowDecision', () => {
  const answer = { name: 'one-shot', reason: ' Simple\n fix. ' } as const;

  it('writes the answer with its reason folded; a blank reason reads "no reason given"', () => {
    assert.deepEqual(flowDecision({}, answer, 'none'), { flow: 'one-shot', reason: 'Simple fix.' });
    assert.deepEqual(flowDecision({}, { name: 'solution', reason: ' ' }, 'none'), { flow: 'solution', reason: 'no reason given' });
  });

  it('a decided flow stands and no answer writes nothing', () => {
    assert.equal(flowDecision({ flow: 'solution' }, answer, 'none'), undefined);
    assert.equal(flowDecision({}, undefined, 'none'), undefined);
  });

  it('one-shot becomes solution when mock-ups or a sign-off are due', () => {
    assert.equal(flowDecision({}, answer, 'single')?.flow, 'solution');
    assert.equal(flowDecision({}, answer, 'options')?.flow, 'solution');
    assert.equal(flowDecision({ signoff: true }, answer, 'none')?.flow, 'solution');
    assert.equal(flowDecision({}, { name: 'solution', reason: 'x' }, 'options')?.flow, 'solution');
  });
});

describe('judge — the flow is stored, logged and recorded', () => {
  for (const name of ['one-shot', 'solution'] as const) {
    it(`${name}: in the file, the log and the artifact`, async () => {
      const run = await runJudge(flowAnswer(name));
      assert.match(run.file, new RegExp(`^flow: ${name}$`, 'm'));
      const stored = await fx.tasks.read(run.ctx.task.id);
      assert.equal(stored.flow, name);
      assert.ok(stored.log.some((l) => l.endsWith(`judge: flow ${name} — Because ${name}.`)), stored.log.join('\n'));
      const artifact = await run.ctx.run.read<JudgeArtifact>('judge');
      assert.deepEqual(artifact.flow, {
        name,
        written: { flow: name, reason: `Because ${name}.` },
        agent: { name, reason: `Because ${name}.` },
      });
    });
  }

  it('a flow a person set stands; one-shot with a sketch becomes solution', async () => {
    const decided = await runJudge(flowAnswer('one-shot'), { flow: 'solution' });
    assert.equal((await fx.tasks.read(decided.ctx.task.id)).flow, 'solution');
    assert.equal((await decided.ctx.run.read<JudgeArtifact>('judge')).flow.written, null);
    const forced = await runJudge(flowAnswer('one-shot', 'options'));
    assert.equal((await fx.tasks.read(forced.ctx.task.id)).flow, 'solution');
  });

  it('the prompt shows both flows\' limits while undecided, only the decided flow\'s otherwise', async () => {
    const limits = { files: 10, lines: 400 };
    const undecided = planFieldsText({}, limits);
    assert.match(undecided, /`flow`: undecided/);
    assert.match(undecided, /one-shot: at most 10 files and 400 lines/);
    assert.match(undecided, /solution: at most 50 files and 5000 lines/);
    const decided = planFieldsText({ flow: 'one-shot' }, limits);
    assert.match(decided, /`flow`: one-shot — decided/);
    assert.doesNotMatch(decided, /solution: at most/);
    const run = await runJudge(flowAnswer('solution'));
    assert.match(run.agents.calls[0]?.prompt ?? '', /solution: at most 50 files/);
  });
});

describe('judge — the investigate flow', () => {
  const investigateAnswer = (auto = true): AgentScript =>
    okResult({
      auto,
      reason: 'A question about the project.',
      criteria: [],
      plan: { sketch: 'none', reason: 'No change.' },
      flow: { name: 'investigate', reason: 'Only information is asked.' },
    });

  it('judgeSchema accepts investigate', () => {
    const parsed = judgeSchema.safeParse({
      auto: true, reason: 'r', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'investigate', reason: 'r' },
    });
    assert.equal(parsed.success, true);
  });

  it('stores the flow, logs it and continues with auto yes on an empty criteria list', async () => {
    const run = await runJudge(investigateAnswer());
    assert.deepEqual(run.result, { kind: 'continue' });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.flow, 'investigate');
    assert.equal(stored.auto, true);
    assert.ok(stored.log.some((l) => l.endsWith('judge: flow investigate — Only information is asked.')));
    assert.equal((await run.ctx.run.read<JudgeArtifact>('judge')).flow.name, 'investigate');
  });

  it('a flow a person set to investigate also needs no criteria', async () => {
    const run = await runJudge(
      okResult({ auto: true, reason: 'ok', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'solution', reason: 'r' } }),
      { flow: 'investigate' },
    );
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal((await fx.tasks.read(run.ctx.task.id)).auto, true);
  });

  it('an empty criteria list still stops a one-shot task', async () => {
    const run = await runJudge(
      okResult({ auto: true, reason: 'ok', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'one-shot', reason: 'r' } }),
    );
    assert.equal(run.result.kind, 'stop');
  });

  it('planFieldsText lists no size limit for investigate', () => {
    const limits = { files: 10, lines: 400 };
    assert.doesNotMatch(planFieldsText({}, limits), /investigate: at most/);
    assert.doesNotMatch(planFieldsText({ flow: 'investigate' }, limits), /Size limits/);
  });
});

// ---- unsupervised mode (FACTORY_SPEC §4.5) ----

describe('unsupervisedDecision (FACTORY_SPEC §4.5)', () => {
  const task = { description: 'Add the thing.' };
  const thread = [{ text: 'Please run this  unsupervised, I am away.' }, { text: 'Be AUTONOMOUS about it' }];

  it('requested with the word in the thread: written, quote kept', () => {
    assert.deepEqual(unsupervisedDecision(task, { requested: true, quote: 'run this unsupervised' }, thread), { unsupervised: true, quote: 'run this unsupervised' });
  });

  it('"autonomous" is written too', () => {
    assert.deepEqual(unsupervisedDecision(task, { requested: true, quote: 'be autonomous' }, thread), { unsupervised: true, quote: 'be autonomous' });
  });

  it('the quote can come from the task description', () => {
    const d = { description: 'Run autonomously please.' };
    assert.ok(unsupervisedDecision(d, { requested: true, quote: 'autonomously' }, []));
  });

  it('a quote without the keyword is ignored', () => {
    assert.equal(unsupervisedDecision(task, { requested: true, quote: 'I am away' }, thread), undefined);
  });

  it('a quote that is not in the thread is ignored', () => {
    assert.equal(unsupervisedDecision(task, { requested: true, quote: 'go unsupervised now' }, thread), undefined);
  });

  it('not requested or no answer: undefined', () => {
    assert.equal(unsupervisedDecision(task, { requested: false, quote: 'unsupervised' }, thread), undefined);
    assert.equal(unsupervisedDecision(task, undefined, thread), undefined);
  });

  it('already decided: undefined', () => {
    assert.equal(unsupervisedDecision({ ...task, unsupervised: false }, { requested: true, quote: 'unsupervised' }, thread), undefined);
    assert.equal(unsupervisedDecision({ ...task, unsupervised: true }, { requested: true, quote: 'unsupervised' }, thread), undefined);
  });
});

describe('judge — unsupervised mode (FACTORY_SPEC §4.5)', () => {
  const asked = (quote: string, requested = true): AgentScript => {
    const base = judgedRoute({ sketch: 'options' }) as { output: object };
    return okResult({ ...base.output, unsupervised: { requested, quote } });
  };

  it('an explicit request in the thread sets the flag, logs it and forces sketch none', async () => {
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'Please do this unsupervised.' }]);
    const run = await runJudge(asked('do this unsupervised'));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.unsupervised, true);
    assert.equal(stored.sketch, 'none');
    assert.match(run.file, /^unsupervised: yes$/m);
    assert.ok(stored.log.some((l) => l.includes('judge: unsupervised — "do this unsupervised"')));
    const artifact = JSON.parse(await readFile(join(run.ctx.run.path, 'judge.json'), 'utf8')) as JudgeArtifact;
    assert.equal(artifact.unsupervised.on, true);
  });

  it('an ordinary request leaves it unset', async () => {
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'The empty state needs a call to action.' }]);
    const run = await runJudge(judgedRoute({ sketch: 'options' }));
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.unsupervised, undefined);
    assert.equal(stored.sketch, 'options');
    assert.doesNotMatch(run.file, /unsupervised/);
  });

  it('a claim whose words are not in the thread leaves it unset', async () => {
    await writeThread(fx, [{ ts: TS1, user: 'U1', text: 'Just do it quickly.' }]);
    const run = await runJudge(asked('run unsupervised'));
    assert.equal((await fx.tasks.read(run.ctx.task.id)).unsupervised, undefined);
  });

  it('a task that already has the flag keeps it and gets sketch none', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'options' }), { unsupervised: true });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.unsupervised, true);
    assert.equal(stored.sketch, 'none');
  });

  it('auto: false on an unsupervised task stops with the reason', async () => {
    const run = await runJudge(judgedRoute({ sketch: 'none' }, false), { unsupervised: true });
    assert.equal(run.result.kind, 'stop');
  });

  it('planFieldsText shows the state', () => {
    assert.match(planFieldsText({}), /`unsupervised`: undecided/);
    assert.match(planFieldsText({ unsupervised: true }), /`unsupervised`: yes/);
  });
});

describe('judge — the revision flow (FAC-24)', () => {
  const answer = (name: string, auto = true): AgentScript =>
    okResult({
      auto,
      reason: `Judged ${name}.`,
      criteria: [{ method: 'inspect', text: 'REPLACED-CRITERION' }],
      description: 'REPLACED-DESCRIPTION',
      plan: { sketch: 'options', reason: 'r' },
      flow: { name, reason: `FLOW-${name}` },
    });
  const withPr = async (ctx: TaskRunContext): Promise<void> => {
    await ctx.run.write('pr', { url: 'https://github.com/owner/fake/pull/7' });
  };
  const shipped: TaskUpdate = { status: 'validation', auto: true, flow: 'solution', sketch: 'none' };

  it('judgeSchema accepts revision and the prompt describes it', async () => {
    const parsed = judgeSchema.safeParse({ auto: true, reason: 'r', criteria: [], plan: { sketch: 'none', reason: 'r' }, flow: { name: 'revision', reason: 'r' } });
    assert.equal(parsed.success, true);
    assert.match(await readFile(new URL('../../src/prompts/judge.md', import.meta.url), 'utf8'), /`revision`/);
  });

  it('flowDecision: with a pull request revision is written over a decided flow, any other answer writes nothing', () => {
    const task = { status: 'validation', flow: 'solution' } as const;
    assert.deepEqual(flowDecision(task, { name: 'revision', reason: 'Fix it.' }, 'none', 'u'), { flow: 'revision', reason: 'Fix it.' });
    assert.equal(flowDecision(task, { name: 'solution', reason: 'x' }, 'none', 'u'), undefined);
    assert.deepEqual(flowDecision({}, { name: 'revision', reason: 'x' }, 'none'), { flow: 'solution', reason: 'no open pull request to revise' });
  });

  it('planFieldsText names the open pull request and leaves revision out of the size limits', () => {
    const text = planFieldsText({}, { files: 5, lines: 50 }, 'https://github.com/owner/fake/pull/7');
    assert.match(text, /open pull request https:\/\/github\.com\/owner\/fake\/pull\/7. Answer `revision`/);
    assert.doesNotMatch(text, /- revision: at most/);
  });

  it('a shipped task is sent to revision: criteria, description and status stay, the flow is recorded', async () => {
    const run = await runJudge(answer('revision'), shipped, withPr);
    assert.deepEqual(run.result, { kind: 'continue' });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.flow, 'revision');
    assert.equal(stored.status, 'validation');
    assert.equal(stored.description, 'The empty state shows nothing.');
    assert.equal(stored.acceptance.some((c) => c.text === 'REPLACED-CRITERION'), false);
    assert.match(run.agents.callsTo('judge')[0]?.prompt ?? '', /open pull request https:\/\/github\.com\/owner\/fake\/pull\/7/);
  });

  it('a shipped task the judge sends to another flow stops with status validation and is left as it was', async () => {
    const run = await runJudge(answer('solution'), shipped, withPr);
    assert.equal(run.result.kind, 'stop');
    const stopped = run.result as { reason: string; status?: string };
    assert.equal(stopped.status, 'validation');
    assert.match(stopped.reason, /has an open pull request; only the revision flow runs on it — Judged solution\./);
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.flow, 'solution');
    assert.equal(stored.status, 'validation');
  });

  it('auto: no on a revision stops with status validation', async () => {
    const run = await runJudge(answer('revision', false), shipped, withPr);
    assert.equal(run.result.kind, 'stop');
    assert.equal((run.result as { status?: string }).status, 'validation');
    assert.equal((await fx.tasks.read(run.ctx.task.id)).status, 'validation');
  });

  it('a task with no pull request that is answered revision runs solution', async () => {
    const run = await runJudge(answer('revision'));
    assert.equal((await fx.tasks.read(run.ctx.task.id)).flow, 'solution');
  });
});
