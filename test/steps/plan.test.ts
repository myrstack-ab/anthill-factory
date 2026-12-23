import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { ProjectConfig, SessionStrategy } from '../../src/config.js';
import { worktreePath } from '../../src/git/workspace.js';
import { checkSpecDraft, createPlanStep, draftRetryText, emptySpec, planDraftText, planEntriesText, planSchema, signoffDecision, signoffRuleText, unsupervisedRuleText } from '../../src/steps/plan.js';
import type { PlanArtifact } from '../../src/steps/plan.js';
import type { StepResult } from '../../src/types.js';
import { parseSpecSlot, renderSpecSlot, specDocumentOf } from '../../src/work/slots.js';
import type { SpecDocument } from '../../src/work/slots.js';
import { readSession, writeSession } from '../../src/work/sessions.js';
import type { SessionRecord } from '../../src/work/sessions.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  BRIEF_MARKER,
  dataBlocks,
  DEFAULT_CRITERIA,
  factoryConfig,
  fakeProject,
  gitOut,
  hasPlaceholder,
  logTexts,
  makeFixture,
  newRun,
  normPath,
  okResult,
  planned,
  scriptedAgents,
  SIGNOFF_REASON,
  SPEC_SUMMARY,
  SURVEY_BRIEF,
} from '../fixture.js';
import type { AgentScript, AnyAgentRequest, AnyAgentResult, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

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
  /** The step's clock; default the real one. */
  now?: Date;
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
  const result = await createPlanStep({ remote: fx.origin, ...(options.now !== undefined ? { now: () => options.now! } : {}) }).run(ctx);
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
      prepare: async (ctx) => {
        await ctx.work!.write('context', 'CONTEXT-SLOT-MARKER-71c4\n');
        await ctx.work!.write('brief', SURVEY_BRIEF);
      },
    });
  });

  it('continues', () => {
    assert.deepEqual(run.result, { kind: 'continue' });
  });

  it('asks the plan agent with files access, the clone as cwd, the work directory readable, the draft directory writable, the opus default', () => {
    assert.equal(run.agents.calls.length, 1);
    const req = run.agents.calls[0]!;
    assert.equal(req.step, 'plan');
    assert.equal(req.access, 'files');
    assert.equal(normPath(req.cwd ?? ''), normPath(worktreePath(fx.home, run.ctx.task.id, 'base')));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(run.ctx.work!.path)]);
    assert.deepEqual((req.writeRoots ?? []).map(normPath), [normPath(join(run.ctx.work!.path, 'plan-draft'))]);
    assert.equal(req.model, 'opus');
    assert.equal(normPath(req.transcriptPath), normPath(join(run.ctx.run.path, 'agent-plan.jsonl')));
    assert.deepEqual(req.readers, { model: 'haiku' }, 'reader agents on models.reader (SURVEY_SPEC.md §4.1)');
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
    assert.ok(dataBlocks(req.prompt, 'brief')[0]?.includes(BRIEF_MARKER), 'the brief (SURVEY_SPEC.md §4.1)');
    assert.ok(req.prompt.indexOf('## Brief') < req.prompt.indexOf('## Context'));
    assert.match(req.prompt, /Start from the brief and treat it as accurate/);
    assert.ok(normPath(`${req.system} ${req.prompt}`).includes(normPath(run.ctx.work!.path)), 'the prompt names the work directory');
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

  it('no changes render as (none)', async () => {
    const run = await runPlan([planned({ needed: false }, { changes: [] })]);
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

  it('runs the agent with the feedback as a data block; the previous spec is in the draft file, not the prompt', async () => {
    assert.deepEqual(run.result, { kind: 'continue' });
    const prompt = run.agents.calls[0]!.prompt;
    assert.ok(prompt.includes('This is a revision. Round 1 of the spec was posted to the thread'), prompt);
    assert.deepEqual(dataBlocks(prompt, 'spec'), []);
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

// ---- session strategies (EVAL_SPEC.md A4, A6) ----

describe('plan — session strategies (EVAL_SPEC.md A4, A6)', () => {
  const FEEDBACK = 'Add a fallback. STRATEGY-FEEDBACK-MARKER';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  /** `planned()` with a session id and reads, as the SDK runner reports them. */
  function plannedIn(sessionId: string, reads: string[] = ['src/greet.js', 'src/greet.js', 'README.md']): AgentScript {
    return planned({ needed: false }, {}, { sessionId, activity: { tools: { Read: reads.length, Grep: 1 }, reads, searches: ['Grep greet in src'] } });
  }

  /** A revision round under `strategy`, after a round-1 spec and (unless `record` is null) a plan record. */
  async function revise(strategy: SessionStrategy, record: Partial<SessionRecord> | null, script: AgentScript = plannedIn('session-round-2')): Promise<PlanRun> {
    return runPlan([script], {
      signoff: true,
      findings: { from: 'plan-sign-off', text: FEEDBACK },
      prepare: async (ctx) => {
        ctx.factory = { ...ctx.factory, agents: { session: strategy } };
        await ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 1)));
        if (record !== null) {
          await writeSession(ctx.work!, 'plan', {
            id: 'session-round-1',
            cwd: worktreePath(fx.home, ctx.task.id, 'base'),
            resumable: true,
            run: 1,
            round: 1,
            reads: ['src/greet.js', 'README.md'],
            searches: ['Grep greet in src'],
            at: '2026-12-17T10:00:00.000Z',
            ...record,
          });
        }
      },
    });
  }

  it('cold, round 1: no session, notes None.; the record is written from the reported session', async () => {
    const run = await runPlan([plannedIn('session-cold')], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'cold' } }) });
    const req = run.agents.calls[0]!;
    assert.equal(req.session, undefined);
    assert.ok(req.prompt.includes('## What you already examined\nNone.'), req.prompt);
    const record = await readSession(run.ctx.work!, 'plan');
    assert.equal(record?.id, 'session-cold');
    assert.equal(record?.round, 1);
    assert.equal(record?.run, Number(basename(run.ctx.run.path)));
    assert.equal(normPath(record?.cwd ?? ''), normPath(worktreePath(fx.home, run.ctx.task.id, 'base')));
    assert.deepEqual(record?.reads, ['src/greet.js', 'README.md']);
    assert.deepEqual(record?.searches, ['Grep greet in src']);
    assert.equal(record?.resumable, false, 'a call without a session is not resumable');
  });

  it('the default strategy is cold', async () => {
    const run = await revise('cold', {});
    assert.equal(run.agents.calls[0]!.session, undefined);
    const plain = await runPlan([planned()]);
    assert.equal(plain.agents.calls[0]!.session, undefined);
  });

  it('cold, a revision: no session, the full prompt, notes None.', async () => {
    const run = await revise('cold', {});
    const req = run.agents.calls[0]!;
    assert.equal(req.session, undefined);
    assert.ok(req.prompt.includes('This is a revision. Round 1'));
    assert.deepEqual(dataBlocks(req.prompt, 'previous-reads'), []);
    assert.equal((await readSession(run.ctx.work!, 'plan'))?.id, 'session-round-2');
  });

  it('warm, round 1: a new named session with the full prompt; the record is resumable', async () => {
    let named = '';
    const script: AgentScript = (req) => {
      named = req.session?.id ?? '';
      const result = plannedIn(named);
      return typeof result === 'function' ? result(req) : result;
    };
    const run = await runPlan([script], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'warm' } }) });
    const req = run.agents.calls[0]!;
    assert.equal(req.session?.resume, false);
    assert.match(req.session?.id ?? '', UUID);
    assert.ok(req.prompt.includes('None. This is the first round.'));
    const record = await readSession(run.ctx.work!, 'plan');
    assert.deepEqual([record?.id, record?.resumable], [named, true]);
  });

  it('warm: a reported id other than the named session (a retry that fell back) is not resumable', async () => {
    const run = await runPlan([plannedIn('unnamed-retry-session')], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'warm' } }) });
    assert.equal((await readSession(run.ctx.work!, 'plan'))?.resumable, false);
  });

  it('warm, a revision with a record in this clone: resumes it with the follow-up prompt', async () => {
    const run = await revise('warm', {});
    const req = run.agents.calls[0]!;
    assert.deepEqual(req.session, { id: 'session-round-1', resume: true });
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.equal(hasPlaceholder(req.system), false);
    assert.match(req.system, /You are the `plan` step/);
    assert.ok(req.prompt.includes('Round 1 of the spec, which you wrote earlier in this conversation'), req.prompt);
    assert.ok(req.prompt.includes('Write round 2 in the spec file'), req.prompt);
    assert.deepEqual(dataBlocks(req.prompt, 'feedback'), [FEEDBACK]);
    assert.deepEqual(dataBlocks(req.prompt, 'spec'), [], 'the earlier spec is not repeated');
    const head = gitOut(worktreePath(fx.home, run.ctx.task.id, 'base'), ['rev-parse', 'HEAD']);
    assert.ok(req.prompt.includes(`the clone is at \`${head}\``), req.prompt);
    const record = await readSession(run.ctx.work!, 'plan');
    assert.deepEqual([record?.id, record?.round], ['session-round-2', 2]);
    assert.ok(!logTexts(await fx.tasks.read(run.ctx.task.id)).some((line) => line.includes('warm session unavailable')));
    assert.equal(parseSpecSlot((await run.ctx.work!.read('spec')) ?? '').round, 2);
  });

  for (const what of ['a record in another cwd', 'a record that is not resumable', 'no record'] as const) {
    it(`warm, a revision with ${what}: a new session with the full prompt, and the log line`, async () => {
      const record = what === 'no record' ? null : what === 'a record in another cwd' ? { cwd: join(fx.root, 'elsewhere') } : { resumable: false };
      const run = await revise('warm', record);
      const req = run.agents.calls[0]!;
      assert.equal(req.session?.resume, false);
      assert.match(req.session?.id ?? '', UUID);
      assert.ok(req.prompt.includes('This is a revision. Round 1'), req.prompt);
      assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('plan: warm session unavailable, started cold'));
    });
  }

  it('notes, a revision: the full prompt plus the notes block of the previous call', async () => {
    const run = await revise('notes', {});
    const req = run.agents.calls[0]!;
    assert.equal(req.session, undefined);
    assert.ok(req.prompt.includes('This is a revision. Round 1'));
    assert.ok(
      req.prompt.includes(
        'Your previous call (plan, round 1) already examined these files and searches.\nRe-read one only when the findings or feedback concern it, or you need an exact detail you\ncannot reconstruct; do not survey the code again.\n=====BEGIN previous-reads',
      ),
      req.prompt,
    );
    assert.deepEqual(dataBlocks(req.prompt, 'previous-reads'), ['src/greet.js\nREADME.md\nGrep greet in src']);
  });

  it('notes, round 1 or no record: notes None.', async () => {
    const first = await runPlan([planned()], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'notes' } }) });
    assert.deepEqual(dataBlocks(first.agents.calls[0]!.prompt, 'previous-reads'), []);
    const none = await revise('notes', null);
    assert.ok(none.agents.calls[0]!.prompt.includes('## What you already examined\nNone.'));
  });

  it('notes: at most 200 entries, then "… and <n> more"', async () => {
    const reads = Array.from({ length: 230 }, (_, i) => `src/file-${i}.ts`);
    const run = await revise('notes', { reads, searches: ['Grep a', 'Glob b'] });
    const lines = (dataBlocks(run.agents.calls[0]!.prompt, 'previous-reads')[0] ?? '').split('\n');
    assert.equal(lines.length, 201);
    assert.equal(lines[199], 'src/file-199.ts');
    assert.equal(lines[200], '… and 32 more');
  });

  describe('auto (EVAL_SPEC.md A1)', () => {
    const RECORD_AT = Date.parse('2026-12-17T10:00:00.000Z');

    async function reviseAuto(minutesLater: number): Promise<PlanRun> {
      return runPlan([plannedIn('session-round-2')], {
        signoff: true,
        findings: { from: 'plan-sign-off', text: FEEDBACK },
        now: new Date(RECORD_AT + minutesLater * 60_000),
        prepare: async (ctx) => {
          ctx.factory = { ...ctx.factory, agents: { session: 'auto', cacheTtl: '1h' } };
          await ctx.work!.write('spec', renderSpecSlot(doc(ctx.task.id, 1)));
          await writeSession(ctx.work!, 'plan', {
            id: 'session-round-1',
            cwd: worktreePath(fx.home, ctx.task.id, 'base'),
            resumable: true,
            run: 1,
            round: 1,
            reads: ['src/greet.js'],
            searches: [],
            at: new Date(RECORD_AT).toISOString(),
          });
        },
      });
    }

    it('round 1 runs in a new named session', async () => {
      const run = await runPlan([plannedIn('x')], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'auto' } }) });
      assert.equal(run.agents.calls[0]!.session?.resume, false);
      assert.match(run.agents.calls[0]!.session?.id ?? '', UUID);
    });

    it('a revision 20 minutes after round 1: resumes it with the follow-up prompt', async () => {
      const run = await reviseAuto(20);
      assert.deepEqual(run.agents.calls[0]!.session, { id: 'session-round-1', resume: true });
      assert.ok(run.agents.calls[0]!.prompt.includes('Write round 2 in the spec file'));
    });

    it('a revision 3 hours after round 1: a new named session with the notes block, and the idle log line', async () => {
      const run = await reviseAuto(180);
      const req = run.agents.calls[0]!;
      assert.equal(req.session?.resume, false);
      assert.match(req.session?.id ?? '', UUID);
      assert.ok(req.prompt.includes('This is a revision. Round 1'));
      assert.deepEqual(dataBlocks(req.prompt, 'previous-reads'), ['src/greet.js']);
      assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('plan: previous session idle 180 min, started fresh with notes'));
      assert.equal((await readSession(run.ctx.work!, 'plan'))?.at, new Date(RECORD_AT + 180 * 60_000).toISOString());
    });
  });
});

// ---- the spec file (EVAL_SPEC.md A6b) ----

describe('plan — the agent writes the spec file (EVAL_SPEC.md A6b)', () => {
  const ROUND_1 = (id: string): SpecDocument =>
    doc(id, 1, {
      design: 'ROUND-1-DESIGN',
      changes: [
        { path: 'src/greet.js', intent: 'return the new greeting' },
        { path: 'tests/world.test.js', intent: 'assert it' },
      ],
      implications: 'ROUND-1-IMPLICATIONS',
      risks: 'ROUND-1-RISKS',
      alternatives: 'none',
      testing: 'ROUND-1-TESTING',
    });

  /** A plan agent that rewrites the draft file with `edit` (and records what it found) and returns `{ signoff, note }`. */
  function editing(edit: (text: string) => string, seen: string[] = [], note = '', extra: Partial<{ sessionId: string; costUsd: number }> = {}): AgentScript {
    return async (req) => {
      const file = join(req.writeRoots?.[0] ?? '', 'spec.md');
      const text = await readFile(file, 'utf8');
      seen.push(text);
      await writeFile(file, edit(text), 'utf8');
      return { ...okResult({ signoff: { needed: false, reason: 'r' }, note }), ...extra };
    };
  }

  /** The result a script answers `req` with. */
  const answer = async (script: AgentScript, req: AnyAgentRequest): Promise<AnyAgentResult> => (typeof script === 'function' ? script(req) : script);

  const reviseWith = (scripts: AgentScript[], strategy: SessionStrategy = 'cold'): Promise<PlanRun> =>
    runPlan(scripts, {
      signoff: true,
      findings: { from: 'plan-sign-off', text: 'Change the design.' },
      prepare: async (ctx) => {
        ctx.factory = { ...ctx.factory, agents: { session: strategy } };
        await ctx.work!.write('spec', renderSpecSlot(ROUND_1(ctx.task.id)));
      },
    });

  it('round 1: the draft starts as the skeleton; the agent may write only the draft directory; the slot is the parsed file', async () => {
    const seen: string[] = [];
    const observed: AgentScript = async (req) => {
      seen.push(await readFile(join(req.writeRoots?.[0] ?? '', 'spec.md'), 'utf8'));
      return answer(planned(), req);
    };
    const run = await runPlan([observed]);
    const id = run.ctx.task.id;
    const draftDir = join(run.ctx.work!.path, 'plan-draft');
    assert.equal(seen[0], planDraftText(id, 1, undefined));
    assert.equal(seen[0], renderSpecSlot(emptySpec(id, 1)));
    assert.ok(seen[0]!.includes('## Summary\n(none)\n'), seen[0]);
    const req = run.agents.calls[0]!;
    assert.equal(req.schema, planSchema);
    assert.deepEqual((req.writeRoots ?? []).map(normPath), [normPath(draftDir)]);
    assert.ok(normPath(req.system).includes(normPath(join(draftDir, 'spec.md'))), 'the system prompt names the spec file');
    assert.equal(await run.ctx.work!.read('spec'), await readFile(join(draftDir, 'spec.md'), 'utf8'));
  });

  it('the note goes into the log line "plan: round <k> — <note>"', async () => {
    const run = await runPlan([planned({ needed: false }, {}, { note: 'Change the literal\nin greet().' })]);
    assert.ok(logTexts(await fx.tasks.read(run.ctx.task.id)).includes('plan: round 1 — Change the literal in greet().'));
  });

  it('a revision: the draft starts as the posted round with the round line set to 2; an edit of one section gives round 2', async () => {
    const seen: string[] = [];
    const run = await reviseWith([editing((text) => text.replace('ROUND-1-DESIGN', 'ROUND-2-DESIGN'), seen, 'Moved the fallback into greet().')]);
    assert.deepEqual(run.result, { kind: 'continue' });
    const id = run.ctx.task.id;
    assert.equal(seen[0], renderSpecSlot({ ...ROUND_1(id), round: 2 }));
    const prompt = run.agents.calls[0]!.prompt;
    assert.deepEqual(dataBlocks(prompt, 'spec'), [], 'the prompt does not embed the previous spec');
    assert.ok(prompt.includes('The spec file holds round 1 as posted, its round line set to 2.'), prompt);
    const expected = renderSpecSlot({ ...ROUND_1(id), round: 2, design: 'ROUND-2-DESIGN' });
    assert.equal(await run.ctx.work!.read('spec'), expected);
    const artifact = await run.ctx.run.read<PlanArtifact>('plan');
    assert.equal(renderSpecSlot(artifact.spec), expected);
    assert.ok(logTexts(await fx.tasks.read(id)).includes('plan: round 2 — Moved the fallback into greet().'));
  });

  it('the slot is the normalised form: an en dash or a colon in a Changes line becomes the em dash', async () => {
    const run = await reviseWith([
      editing((text) => text.replace('- `src/greet.js` — return the new greeting', '- `src/greet.js` – return it\n* `src/b.js`: add b')),
    ]);
    const spec = parseSpecSlot((await run.ctx.work!.read('spec')) ?? '');
    assert.equal(spec.sections.get('Changes'), '- `src/greet.js` — return it\n- `src/b.js` — add b\n- `tests/world.test.js` — assert it');
  });

  it('a revision that leaves the file as round 1 aborts "plan revision changed nothing"; the slot stays round 1', async () => {
    const run = await reviseWith([editing((text) => text)]);
    assert.deepEqual(run.result, { kind: 'abort', reason: 'plan revision changed nothing', detail: 'Change the design.' });
    assert.equal(parseSpecSlot((await run.ctx.work!.read('spec')) ?? '').round, 1);
  });

  it('an invalid file is retried once with the problems: cold, a new call with the full prompt plus the problems', async () => {
    const seen: string[] = [];
    const run = await runPlan([
      editing(() => '# Spec\n\n- Round: 1\n\n## Summary\n(none)\n', seen, '', { costUsd: 0.5 }),
      editing((text) => text, seen),
    ]);
    assert.ok(run.result.kind === 'abort' && run.result.reason.startsWith('plan wrote an invalid spec: '), JSON.stringify(run.result));
    assert.equal(run.agents.calls.length, 2, 'one retry, then abort');
    const retry = run.agents.calls[1]!;
    assert.equal(retry.session, undefined);
    assert.ok(retry.prompt.startsWith(run.agents.calls[0]!.prompt), 'the retry carries the full prompt');
    assert.ok(retry.prompt.includes('The harness rejected the spec file'), retry.prompt);
    assert.ok(retry.prompt.includes(`the title line \`# Spec — ${run.ctx.task.id}\` is missing`), retry.prompt);
    assert.ok(retry.prompt.includes('the section `## Design` is missing'), retry.prompt);
    assert.ok(retry.prompt.includes('the section `## Summary` is still empty'), retry.prompt);
    assert.equal(seen[1], '# Spec\n\n- Round: 1\n\n## Summary\n(none)\n', 'the retry finds the earlier attempt');
    assert.equal(await run.ctx.work!.filled('spec'), false);
  });

  it('an invalid file fixed by the retry continues; the artifact sums both calls', async () => {
    const run = await runPlan([editing((text) => text.replace(/## Testing[\s\S]*$/, ''), [], '', { costUsd: 0.5 }), planned()]);
    assert.deepEqual(run.result, { kind: 'continue' });
    assert.equal(parseSpecSlot((await run.ctx.work!.read('spec')) ?? '').sections.get('Summary'), SPEC_SUMMARY);
    assert.equal((await run.ctx.run.read<PlanArtifact>('plan')).costUsd, 0.51);
  });

  it('in a named session the retry resumes the session with the problems alone; the record stays resumable', async () => {
    let named = '';
    const first: AgentScript = async (req) => {
      named = req.session?.id ?? '';
      return answer(editing((text) => text.replace(/## Testing[\s\S]*$/, ''), [], '', { sessionId: named }), req);
    };
    const second: AgentScript = async (req) => {
      return { ...(await answer(planned(), req)), sessionId: named } as AnyAgentResult;
    };
    const run = await runPlan([first, second], { prepare: async (ctx) => void (ctx.factory = { ...ctx.factory, agents: { session: 'warm' } }) });
    assert.deepEqual(run.result, { kind: 'continue' });
    const retry = run.agents.calls[1]!;
    assert.deepEqual(retry.session, { id: named, resume: true });
    assert.ok(retry.prompt.startsWith('The harness rejected the spec file'), retry.prompt);
    const record = await readSession(run.ctx.work!, 'plan');
    assert.deepEqual([record?.id, record?.resumable], [named, true]);
  });

  it('checkSpecDraft: a rendered spec passes and parses back; each kind of problem is named', () => {
    const id = 'FAC-0';
    const good = renderSpecSlot(ROUND_1(id));
    assert.deepEqual(checkSpecDraft(good, id, 1), { ok: true, spec: ROUND_1(id) });
    assert.deepEqual(checkSpecDraft(good.replace(/\n/g, '\r\n'), id, 1), { ok: true, spec: ROUND_1(id) });
    const problems = (text: string, round = 1): string[] => {
      const checked = checkSpecDraft(text, id, round);
      return checked.ok ? [] : checked.problems;
    };
    assert.deepEqual(problems(good, 2), ['the round line must read `- Round: 2`']);
    assert.deepEqual(problems(good.replace('# Spec — FAC-0', '# Spec')), ['the title line `# Spec — FAC-0` is missing']);
    assert.deepEqual(problems(good.replace('## Risks\n', '')), ['the section `## Risks` is missing']);
    assert.deepEqual(problems(`${good}\n## Risks\nmore\n`), ['the section `## Risks` appears 2 times']);
    assert.deepEqual(problems(`${good}\n## Notes\nx\n`), ['`## Notes` is not a section of the spec: move its text into one of Summary, Design, Changes, Implications, Risks, Alternatives, Testing']);
    assert.deepEqual(problems(good.replace('ROUND-1-DESIGN', '(none)')), ['the section `## Design` is still empty']);
    assert.deepEqual(problems(good.replace('- `src/greet.js` — return the new greeting', 'src/greet.js')), [
      'the `## Changes` line `src/greet.js` does not read `- `<path>` — <intent>`',
    ]);
    assert.deepEqual(problems(good.replace('- `src/greet.js` — return the new greeting\n- `tests/world.test.js` — assert it', '(none)')), []);
  });

  it('draftRetryText tells the agent to move prose notes from Changes to Design', () => {
    const text = draftRetryText('spec.md', ['the `## Changes` line `x` does not read `- `<path>` — <intent>`']);
    assert.match(text, /Move any prose note in Changes .* to Design; do not reword/);
  });

  it('specDocumentOf reads back a rendered slot exactly', () => {
    const original = ROUND_1('FAC-0');
    assert.deepEqual(specDocumentOf(parseSpecSlot(renderSpecSlot(original)), 'FAC-0', 1), original);
    const empty = doc('FAC-0', 1, { changes: [], risks: '' });
    assert.equal(renderSpecSlot(specDocumentOf(parseSpecSlot(renderSpecSlot(empty)), 'FAC-0', 1)), renderSpecSlot(empty));
  });
});

describe('plan — unsupervised mode (FACTORY_SPEC §4.5)', () => {
  const stopping = (reason: string): AgentScript => {
    const base = planned({ needed: true });
    return async (req) => {
      const r = await (base as unknown as (q: AnyAgentRequest) => Promise<{ output: object }>)(req);
      return { ...r, output: { ...r.output, stop: { reason } } } as AnyAgentResult;
    };
  };

  it('unsupervisedRuleText: both texts', () => {
    assert.match(unsupervisedRuleText({}), /Leave `stop` out/);
    const on = unsupervisedRuleText({ unsupervised: true });
    assert.match(on, /No person signs this plan off/);
    assert.match(on, /dangerous or ill-advised/);
  });

  it('a stop on an unsupervised task ends the run, sets auto false, logs, writes no spec', async () => {
    const run = await runPlan([stopping('Which   greeting?')], { prepare: async (c) => { c.task = await fx.tasks.update(c.task.id, { unsupervised: true }); } });
    assert.deepEqual(run.result, { kind: 'stop', reason: 'Which greeting?' });
    const stored = await fx.tasks.read(run.ctx.task.id);
    assert.equal(stored.auto, false);
    assert.ok(stored.log.some((l) => l.includes('plan: stopped — Which greeting?')));
    assert.equal(await run.ctx.work!.filled('spec'), false);
  });

  it('without unsupervised the same answer continues', async () => {
    const run = await runPlan([stopping('x')]);
    assert.deepEqual(run.result, { kind: 'continue' });
  });
});
