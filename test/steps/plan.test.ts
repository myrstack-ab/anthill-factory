import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ProjectConfig } from '../../src/config.js';
import { repoPath } from '../../src/git/workspace.js';
import { createPlanStep, planEntriesText, signoffDecision, signoffRuleText } from '../../src/steps/plan.js';
import type { PlanArtifact } from '../../src/steps/plan.js';
import type { StepResult } from '../../src/types.js';
import { parseSpecSlot, renderSpecSlot } from '../../src/work/slots.js';
import type { SpecDocument } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  dataBlocks,
  DEFAULT_CRITERIA,
  factoryConfig,
  fakeProject,
  hasPlaceholder,
  logTexts,
  makeFixture,
  newRun,
  normPath,
  planned,
  scriptedAgents,
  SIGNOFF_REASON,
  SPEC_SUMMARY,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

/** The date a Plan entry starts with (FACTORY_SPEC §4.5: `<YYYY-MM-DD> <text>`). */
const DATED = /^\d{4}-\d{2}-\d{2} /;

/** A task's Plan entries without their dates, each checked to carry one. */
function undated(plan: string[] | undefined): string[] {
  for (const entry of plan ?? []) assert.match(entry, DATED);
  return (plan ?? []).map((entry) => entry.replace(DATED, ''));
}

// FACTORY_SPEC §4.5 "plan": writes the `spec` slot (and `signoff`, when undecided) before any
// sketch or build; a revision round follows plan-sign-off's findings.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('plan');
});

after(async () => {
  await fx.cleanup();
});

interface PlanRun {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  result: StepResult;
}

interface RunOptions {
  signoff?: boolean;
  project?: ProjectConfig;
  findings?: { from: string; text: string };
  /** Runs before the step: fill slots, plant files. */
  prepare?: (ctx: TaskRunContext) => Promise<void>;
  /** Start another run of this task. */
  taskId?: string;
  /** Keep the run without a work directory. */
  noWork?: boolean;
}

async function runPlan(scripts: AgentScript[], options: RunOptions = {}): Promise<PlanRun> {
  const project = options.project ?? fakeProject();
  const ctx = await newRun(fx, { project, ...(options.taskId !== undefined ? { taskId: options.taskId } : {}) });
  if (options.taskId === undefined && options.signoff !== undefined) {
    ctx.task = await fx.tasks.update(ctx.task.id, { signoff: options.signoff });
  }
  if (options.noWork !== true) ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  if (options.findings !== undefined) ctx.findings = options.findings;
  const agents = scriptedAgents();
  if (scripts.length > 0) agents.queue('plan', ...scripts);
  ctx.agents = agents;
  await options.prepare?.(ctx);
  const result = await createPlanStep({ remote: fx.origin }).run(ctx);
  return { ctx, agents, result };
}

function doc(id: string, round: number, overrides: Partial<SpecDocument> = {}): SpecDocument {
  return {
    id,
    round,
    summary: `ROUND-${round}-SUMMARY-MARKER`,
    design: 'd',
    changes: [],
    implications: 'none',
    risks: 'none',
    alternatives: 'none',
    testing: 'none',
    ...overrides,
  };
}

// ---- pure helpers ----

describe('plan helpers (FACTORY_SPEC §4.5)', () => {
  it('signoffDecision: writes the answer only when undecided, with a "signoff: yes|no — <reason>" entry', () => {
    assert.deepEqual(signoffDecision({}, { needed: true, reason: 'A new  concept.\n' }), { signoff: true, entry: 'signoff: yes — A new concept.' });
    assert.deepEqual(signoffDecision({}, { needed: false, reason: 'Routine.' }), { signoff: false, entry: 'signoff: no — Routine.' });
    assert.deepEqual(signoffDecision({}, { needed: false, reason: '  ' }), { signoff: false, entry: 'signoff: no — no reason given' });
    assert.equal(signoffDecision({ signoff: true }, { needed: false, reason: 'x' }), undefined);
    assert.equal(signoffDecision({ signoff: false }, { needed: true, reason: 'x' }), undefined);
  });

  it('signoffRuleText: the decided field stands; undecided gives the rules', () => {
    assert.match(signoffRuleText({ signoff: true }), /`signoff` is decided: yes\. It stands whatever you answer/);
    assert.match(signoffRuleText({ signoff: false }), /`signoff` is decided: no\./);
    const rules = signoffRuleText({});
    assert.match(rules, /`signoff` is undecided/);
    assert.match(rules, /`needed: true` when the change is significant or non-obvious/);
    assert.match(rules, /`needed: false` otherwise/);
  });

  it('planEntriesText: the plan fields and the Plan entries as a data block', () => {
    assert.deepEqual(dataBlocks(planEntriesText({ sketch: 'options', plan: ['sketch: options — a new page'] }), 'plan'), [
      'sketch: options\nsignoff: undecided\n- sketch: options — a new page',
    ]);
    assert.deepEqual(dataBlocks(planEntriesText({ signoff: false }), 'plan'), ['sketch: undecided\nsignoff: no']);
  });
});

// ---- when it runs ----

describe('plan — when it runs (FACTORY_SPEC §4.5)', () => {
  it('a filled spec slot and no findings: continues at once, no agent call', async () => {
    const run = await runPlan([], { prepare: async (ctx) => ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 1))) });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.agents.calls.length, 0);
  });

  it('an attached spec and no findings: continues at once — plan does not run for it', async () => {
    const run = await runPlan([], {
      prepare: async (ctx) => {
        const file = join(fx.root, `attached-${ctx.task.id}.md`);
        await writeFile(file, '# Our design\n', 'utf8');
        await ctx.work!.attach('spec', file);
      },
    });
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(run.agents.calls.length, 0);
  });

  for (const from of ['review', 'sketch-sign-off', 'gates']) {
    it(`a filled spec slot and findings from ${from}: continues at once`, async () => {
      const run = await runPlan([], {
        findings: { from, text: 'something' },
        prepare: async (ctx) => ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 1))),
      });
      assert.deepEqual(run.result, { kind: 'continue' });
      assert.equal(run.agents.calls.length, 0);
    });
  }

  it('no work directory: throws', async () => {
    await assert.rejects(runPlan([], { noWork: true }), /plan: no work directory/);
  });

  it('an empty spec slot runs it, whatever signoff says', async () => {
    for (const signoff of [true, false, undefined]) {
      const run = await runPlan([planned()], signoff === undefined ? {} : { signoff });
      assert.deepEqual(run.result, { kind: 'continue' });
      assert.equal(run.agents.calls.length, 1);
    }
  });
});

// ---- the first round ----

describe('plan — round 1 (FACTORY_SPEC §4.5)', () => {
  let run: PlanRun;

  before(async () => {
    run = await runPlan([planned({ needed: true, reason: 'A new  greeting\nconcept.' })], {
      prepare: async (ctx) => ctx.work!.write('context', 'CONTEXT-SLOT-MARKER-71c4\n'),
    });
  });

  it('continues', () => {
    assert.deepEqual(run.result, { kind: 'continue' });
  });

  it('asks the plan agent with read access, the clone as cwd, the work directory readable, the opus default', () => {
    assert.equal(run.agents.calls.length, 1);
    const req = run.agents.calls[0]!;
    assert.equal(req.step, 'plan');
    assert.equal(req.access, 'read');
    assert.equal(normPath(req.cwd ?? ''), normPath(repoPath(fx.home, 'fake')));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(run.ctx.work!.path)]);
    assert.equal(req.model, 'opus');
    assert.equal(normPath(req.transcriptPath), normPath(join(run.ctx.run.path, 'agent-plan.jsonl')));
  });

  it('the prompt carries the task, the plan entries, the criteria and the context; every placeholder filled', () => {
    const req = run.agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.equal(hasPlaceholder(req.system), false);
    const task = dataBlocks(req.prompt, 'task')[0] ?? '';
    assert.ok(task.includes(`Id: ${run.ctx.task.id}`), task);
    assert.ok(task.includes('Title: Greet the whole world'), task);
    assert.deepEqual(dataBlocks(req.prompt, 'plan'), ['sketch: undecided\nsignoff: undecided']);
    const criteria = dataBlocks(req.prompt, 'criteria')[0] ?? '';
    for (const c of DEFAULT_CRITERIA) assert.ok(criteria.includes(c.text), criteria);
    assert.deepEqual(dataBlocks(req.prompt, 'context'), ['CONTEXT-SLOT-MARKER-71c4']);
    assert.ok(normPath(req.system + '
' + req.prompt).includes(normPath(run.ctx.work!.path)), 'the prompt names the work directory');
  });

  it('the first round says so: no previous spec, no feedback', () => {
    const req = run.agents.calls[0]!;
    assert.ok(req.prompt.includes('None. This is the first round.'));
    assert.deepEqual(dataBlocks(req.prompt, 'spec'), []);
    assert.deepEqual(dataBlocks(req.prompt, 'feedback'), []);
  });

  it('an undecided signoff: the prompt gives the rules to decide it', () => {
    assert.ok(run.agents.calls[0]!.prompt.includes(signoffRuleText({})));
  });

  it('writes the spec slot in its format, round 1', async () => {
    const id = run.ctx.task.id;
    assert.equal(
      await run.ctx.work!.read('spec'),
      [
        `# Spec — ${id}`,
        '',
        '- Round: 1',
        '',
        '## Summary',
        SPEC_SUMMARY,
        '',
        '## Design',
        'Change the string literal in src/greet.js.',
        '',
        '## Changes',
        '- `src/greet.js` — return the new greeting',
        '- `tests/world.test.js` — assert the new greeting',
        '',
        '## Implications',
        'Every caller of greet() sees the new text.',
        '',
        '## Risks',
        'A caller comparing the old text breaks; none found.',
        '',
        '## Alternatives',
        'none',
        '',
        '## Testing',
        'tests/world.test.js asserts the exact greeting.',
        '',
      ].join('\n'),
    );
  });

  it('writes signoff from the answer with a Plan entry, the reason on one line', async () => {
    const task = await fx.tasks.read(run.ctx.task.id);
    assert.equal(task.signoff, true);
    assert.deepEqual(undated(task.plan), ['signoff: yes — A new greeting concept.']);
  });

  it('logs "plan: round 1"', async () => {
    assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('plan: round 1'));
  });

  it('writes the artifact plan: round, spec, the answer and what it wrote', async () => {
    const artifact = await run.ctx.run.read<PlanArtifact>('plan');
    assert.equal(artifact.round, 1);
    assert.equal(artifact.spec.summary, SPEC_SUMMARY);
    assert.equal(artifact.spec.id, run.ctx.task.id);
    assert.deepEqual(artifact.signoff, { needed: true, reason: 'A new  greeting\nconcept.' });
    assert.deepEqual(artifact.written, { signoff: true, entry: 'signoff: yes — A new greeting concept.' });
    assert.equal(typeof artifact.costUsd, 'number');
  });
});

describe('plan — signoff (FACTORY_SPEC §4.5)', () => {
  it('answer needed false on an undecided task: signoff no, with the entry', async () => {
    const run = await runPlan([planned({ needed: false })]);
    const task = await fx.tasks.read(run.ctx.task.id);
    assert.equal(task.signoff, false);
    assert.deepEqual(undated(task.plan), [`signoff: no — ${SIGNOFF_REASON}`]);
  });

  for (const decided of [true, false]) {
    it(`a decided signoff (${decided ? 'yes' : 'no'}) stands: no entry, the prompt says so, the artifact wrote nothing`, async () => {
      const run = await runPlan([planned({ needed: !decided })], { signoff: decided });
      const task = await fx.tasks.read(run.ctx.task.id);
      assert.equal(task.signoff, decided);
      assert.deepEqual(task.plan ?? [], []);
      const prompt = run.agents.calls[0]!.prompt;
      assert.ok(prompt.includes(signoffRuleText({ signoff: decided })));
      assert.deepEqual(dataBlocks(prompt, 'plan'), [`sketch: undecided\nsignoff: ${decided ? 'yes' : 'no'}`]);
      assert.equal((await run.ctx.run.read<PlanArtifact>('plan')).written, null);
      assert.ok(await run.ctx.work!.filled('spec'));
    });
  }

  it('changes with a blank path are dropped; no changes render as (none)', async () => {
    const run = await runPlan([planned({ needed: false }, { changes: [{ path: '  ', intent: 'nothing' }] })]);
    const spec = parseSpecSlot((await run.ctx.work!.read('spec')) ?? '');
    assert.equal(spec.sections.get('Changes'), '(none)');
  });

  it('a model set for plan in the factory config is used', async () => {
    const run = await runPlan([planned()], {
      prepare: async (ctx) => {
        ctx.factory = { ...ctx.factory, models: { ...ctx.factory.models, plan: 'PLAN-MODEL-X' } };
      },
    });
    assert.equal(run.agents.calls[0]!.model, 'PLAN-MODEL-X');
  });
});

// ---- revision rounds ----

describe('plan — a revision round from plan-sign-off (FACTORY_SPEC §4.5)', () => {
  let run: PlanRun;
  const FEEDBACK = 'Keep the old greeting as a fallback. FEEDBACK-MARKER-2a9c';

  before(async () => {
    run = await runPlan([planned({ needed: false }, { summary: 'ROUND-2-SUMMARY' })], {
      signoff: true,
      findings: { from: 'plan-sign-off', text: FEEDBACK },
      prepare: async (ctx) => ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 1))),
    });
  });

  it('runs the agent with the previous spec and the feedback as data blocks', () => {
    assert.deepEqual(run.result, { kind: 'continue' });
    const prompt = run.agents.calls[0]!.prompt;
    assert.ok(prompt.includes('This is a revision. Round 1 of the spec was posted to the thread'), prompt);
    assert.deepEqual(dataBlocks(prompt, 'spec'), [renderSpecSlot(doc(run.ctx.task.id, 1)).trim()]);
    assert.deepEqual(dataBlocks(prompt, 'feedback'), [FEEDBACK]);
    assert.ok(!prompt.includes('None. This is the first round.'));
  });

  it('writes round 2 over the slot and logs it', async () => {
    const spec = parseSpecSlot((await run.ctx.work!.read('spec')) ?? '');
    assert.equal(spec.round, 2);
    assert.equal(spec.sections.get('Summary'), 'ROUND-2-SUMMARY');
    assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('plan: round 2'));
    assert.equal((await run.ctx.run.read<PlanArtifact>('plan')).round, 2);
  });

  it('the decided signoff stands', async () => {
    assert.equal((await fx.tasks.read(run.ctx.task.id)).signoff, true);
  });

  it('a round past limits.revision-rounds aborts "no sign-off after <n> plan rounds" with the feedback, no agent call', async () => {
    const project = fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 2 } });
    const r = await runPlan([], {
      project,
      signoff: true,
      findings: { from: 'plan-sign-off', text: 'Again.' },
      prepare: async (ctx) => ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 2))),
    });
    assert.deepEqual(r.result, { kind: 'abort', reason: 'no sign-off after 2 plan rounds', detail: 'Again.' });
    assert.equal(r.agents.calls.length, 0);
  });

  it('a spec without a round line counts as round 1: the revision is round 2', async () => {
    const r = await runPlan([planned()], {
      signoff: true,
      findings: { from: 'plan-sign-off', text: 'More.' },
      prepare: async (ctx) => ctx.work!.write('spec', '# Spec\n\n## Summary\nNo round.\n'),
    });
    assert.equal(parseSpecSlot((await r.ctx.work!.read('spec')) ?? '').round, 2);
  });

  it('a revision of an attached spec aborts: revise the document and retry; no agent call', async () => {
    const r = await runPlan([], {
      signoff: true,
      findings: { from: 'plan-sign-off', text: 'Change the design.' },
      prepare: async (ctx) => {
        const file = join(fx.root, `attached-rev-${ctx.task.id}.md`);
        await writeFile(file, '# Our design\n', 'utf8');
        await ctx.work!.attach('spec', file);
      },
    });
    assert.deepEqual(r.result, { kind: 'abort', reason: 'the spec is an attached document: revise it and retry the task', detail: 'Change the design.' });
    assert.equal(r.agents.calls.length, 0);
  });

  it('an agent abort is an abort; the slot is left as it was', async () => {
    const r = await runPlan([{ kind: 'abort', reason: 'the request is unclear' }]);
    assert.ok(r.result.kind === 'abort' && r.result.reason.includes('the request is unclear'), JSON.stringify(r.result));
    assert.equal(await r.ctx.work!.filled('spec'), false);
  });
});
