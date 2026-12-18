import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';

import type { SessionStrategy } from '../../src/config.js';
import { renderBrief } from '../../src/steps/brief.js';
import { createImplementStep, implementStep, READING_RULE } from '../../src/steps/implement.js';
import { chooseSession, notesEntries, notesText, NOTES_MAX_ENTRIES } from '../../src/steps/session.js';
import type { SessionChoice } from '../../src/steps/session.js';
import { readSession, writeSession } from '../../src/work/sessions.js';
import type { SessionRecord } from '../../src/work/sessions.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  addWorkspace,
  BRIEF_MARKER,
  dataBlocks,
  factoryConfig,
  hasPlaceholder,
  logTexts,
  makeFixture,
  newRun,
  normPath,
  okResult,
  scriptedAgents,
  SURVEY_BRIEF,
} from '../fixture.js';
import type { AgentScript, Fixture, ScriptedAgents, TaskRunContext } from '../fixture.js';

// EVAL_SPEC.md A5, A6: how `implement` gets its context on a call with findings, per strategy.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('implement-session');
});

after(async () => {
  await fx.cleanup();
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FINDINGS = { from: 'gates', text: 'test failed: FINDINGS-MARKER-77' };

/** An `implement` answer with a session id and reads, as the SDK runner reports them. */
function implementedIn(sessionId: string): AgentScript {
  const result = okResult({ summary: 'done' });
  assert.ok(result.kind === 'ok');
  return { ...result, sessionId, activity: { tools: { Read: 2 }, reads: ['src/greet.js', 'src/greet.js'], searches: ['Glob tests/*'] } };
}

interface Options {
  findings?: { from: string; text: string };
  /** The implement record, relative to this run: `here` (this run, this worktree), `other-run`, or none. */
  record?: 'here' | 'other-run';
  rewinds?: number;
  /** The record's `resumable`; default true. */
  resumable?: boolean;
  /** The step's clock; default the real one. */
  now?: Date;
  /** `agents.warm-minutes`. */
  warmMinutes?: number;
  /** Fill the `brief` slot, made at the worktree's base commit. */
  brief?: boolean;
}

async function runImplement(strategy: SessionStrategy | undefined, options: Options = {}): Promise<{ ctx: TaskRunContext; agents: ScriptedAgents }> {
  const ctx = await newRun(fx);
  const agentsConfig = strategy === undefined ? {} : { agents: { session: strategy, ...(options.warmMinutes !== undefined ? { warmMinutes: options.warmMinutes } : {}) } };
  ctx.factory = { ...factoryConfig(fx), ...agentsConfig };
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  const workspace = await addWorkspace(fx, ctx);
  if (options.findings !== undefined) ctx.findings = options.findings;
  ctx.rewinds = options.rewinds ?? 0;
  const n = Number(basename(ctx.run.path));
  if (options.brief === true) await ctx.work.write('brief', renderBrief(ctx.task.id, workspace.baseSha, new Date(), SURVEY_BRIEF));
  if (options.record !== undefined) {
    await writeSession(ctx.work, 'implement', {
      id: 'session-attempt-1',
      cwd: workspace.path,
      resumable: options.resumable ?? true,
      run: options.record === 'here' ? n : n - 1,
      attempt: 1,
      reads: ['src/greet.js'],
      searches: ['Grep greet'],
      at: '2026-12-17T10:00:00.000Z',
    });
  }
  const agents = scriptedAgents().queue('implement', implementedIn('session-new'));
  ctx.agents = agents;
  const step = options.now === undefined ? implementStep : createImplementStep({ now: () => options.now! });
  assert.deepEqual(await step.run(ctx), { kind: 'continue' });
  return { ctx, agents };
}

describe('implement — session strategies (EVAL_SPEC.md A5)', () => {
  it('cold (and the default): no session, notes None.; the record is written', async () => {
    for (const strategy of ['cold', undefined] as const) {
      const { ctx, agents } = await runImplement(strategy, { findings: FINDINGS, record: 'here', rewinds: 1 });
      const req = agents.calls[0]!;
      assert.equal(req.session, undefined);
      assert.ok(req.prompt.includes('## What you already examined\nNone.'), req.prompt);
      assert.deepEqual(dataBlocks(req.prompt, 'findings'), [FINDINGS.text]);
      const record = await readSession(ctx.work!, 'implement');
      assert.equal(record?.id, 'session-new');
      assert.equal(record?.attempt, 2);
      assert.equal(record?.run, Number(basename(ctx.run.path)));
      assert.equal(normPath(record?.cwd ?? ''), normPath(ctx.workspace!.path));
      assert.deepEqual(record?.reads, ['src/greet.js']);
    }
  });

  it('warm, the first attempt: a new named session with the full prompt', async () => {
    const { agents } = await runImplement('warm');
    const req = agents.calls[0]!;
    assert.equal(req.session?.resume, false);
    assert.match(req.session?.id ?? '', UUID);
    assert.ok(req.prompt.includes('None. This is the first attempt.'));
  });

  it("warm, findings and this run's record in this worktree: resumes it with the follow-up prompt", async () => {
    const { ctx, agents } = await runImplement('warm', { findings: FINDINGS, record: 'here', rewinds: 1 });
    const req = agents.calls[0]!;
    assert.deepEqual(req.session, { id: 'session-attempt-1', resume: true });
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.match(req.system, /You are the `implement` step/);
    assert.ok(req.prompt.includes('The `gates` step rejected the attempt you just made with these findings'), req.prompt);
    assert.deepEqual(dataBlocks(req.prompt, 'findings'), [FINDINGS.text]);
    assert.deepEqual(dataBlocks(req.prompt, 'task'), [], 'the task is not repeated');
    assert.ok(!logTexts(await fx.tasks.read(ctx.task.id)).some((line) => line.includes('warm session unavailable')));
  });

  it("warm, findings and an earlier run's record: a new session with the full prompt, and the log line", async () => {
    const { ctx, agents } = await runImplement('warm', { findings: FINDINGS, record: 'other-run' });
    const req = agents.calls[0]!;
    assert.equal(req.session?.resume, false);
    assert.match(req.session?.id ?? '', UUID);
    assert.equal(dataBlocks(req.prompt, 'task').length, 1);
    assert.ok(logTexts(await fx.tasks.read(ctx.task.id)).includes('implement: warm session unavailable, started cold'));
  });

  it('warm, findings and a record that is not resumable: the same fallback', async () => {
    const { ctx, agents } = await runImplement('warm', { findings: FINDINGS, record: 'here', resumable: false, rewinds: 1 });
    assert.equal(agents.calls[0]!.session?.resume, false);
    assert.ok(logTexts(await fx.tasks.read(ctx.task.id)).includes('implement: warm session unavailable, started cold'));
  });

  it('warm, findings and no record: the same fallback', async () => {
    const { ctx, agents } = await runImplement('warm', { findings: FINDINGS });
    assert.equal(agents.calls[0]!.session?.resume, false);
    assert.ok(logTexts(await fx.tasks.read(ctx.task.id)).includes('implement: warm session unavailable, started cold'));
  });

  it('notes, findings and a record: the full prompt plus the notes block', async () => {
    const { agents } = await runImplement('notes', { findings: FINDINGS, record: 'here', rewinds: 1 });
    const req = agents.calls[0]!;
    assert.equal(req.session, undefined);
    assert.ok(req.prompt.includes('Your previous call (implement, attempt 1) already examined these files and searches.'), req.prompt);
    assert.deepEqual(dataBlocks(req.prompt, 'previous-reads'), ['src/greet.js\nGrep greet']);
  });

  it('notes, the first attempt: notes None.', async () => {
    const { agents } = await runImplement('notes', { record: 'here' });
    assert.deepEqual(dataBlocks(agents.calls[0]!.prompt, 'previous-reads'), []);
  });
});

describe('implement — auto (EVAL_SPEC.md A1)', () => {
  const RECORD_AT = Date.parse('2026-12-17T10:00:00.000Z');
  const after = (minutes: number) => new Date(RECORD_AT + minutes * 60_000);

  it('the first attempt runs in a new named session; the record carries the clock time', async () => {
    const { ctx, agents } = await runImplement('auto', { now: after(0) });
    assert.equal(agents.calls[0]!.session?.resume, false);
    assert.match(agents.calls[0]!.session?.id ?? '', UUID);
    assert.equal((await readSession(ctx.work!, 'implement'))?.at, after(0).toISOString());
  });

  it('findings within agents.warm-minutes of the previous attempt: resumes it', async () => {
    const { agents } = await runImplement('auto', { findings: FINDINGS, record: 'here', rewinds: 1, now: after(10), warmMinutes: 30 });
    assert.deepEqual(agents.calls[0]!.session, { id: 'session-attempt-1', resume: true });
    assert.ok(agents.calls[0]!.prompt.includes('rejected the attempt you just made'));
  });

  it('findings past agents.warm-minutes: a new named session with the notes block, and the idle log line', async () => {
    const { ctx, agents } = await runImplement('auto', { findings: FINDINGS, record: 'here', rewinds: 1, now: after(12), warmMinutes: 10 });
    const req = agents.calls[0]!;
    assert.equal(req.session?.resume, false);
    assert.deepEqual(dataBlocks(req.prompt, 'previous-reads'), ['src/greet.js\nGrep greet']);
    assert.ok(logTexts(await fx.tasks.read(ctx.task.id)).includes('implement: previous session idle 12 min, started fresh with notes'));
  });
});

describe('chooseSession and notesText (EVAL_SPEC.md A1, A6)', () => {
  const record: SessionRecord = { id: 'r', cwd: join('/w'), resumable: true, run: 1, round: 3, reads: ['a'], searches: [], at: '2026-12-17T10:00:00.000Z' };
  const newId = () => 'NEW';
  const choose = (strategy: SessionStrategy, loopBack: boolean, rec: SessionRecord | undefined, usable: boolean, extra: Partial<SessionChoice> = {}) =>
    chooseSession({ strategy, step: 'plan', loopBack, record: rec, usable, newId, ...extra });

  it('cold never names a session', () => {
    for (const loopBack of [true, false]) assert.deepEqual(choose('cold', loopBack, record, true), { followup: false, notes: 'None.' });
  });

  it('warm: a usable record on a loop-back is resumed; otherwise a new session', () => {
    assert.deepEqual(choose('warm', true, record, true), { session: { id: 'r', resume: true }, followup: true, notes: 'None.' });
    assert.deepEqual(choose('warm', false, record, true), { session: { id: 'NEW', resume: false }, followup: false, notes: 'None.' });
    assert.deepEqual(choose('warm', true, record, false, { step: 'implement' }), {
      session: { id: 'NEW', resume: false },
      followup: false,
      notes: 'None.',
      log: 'implement: warm session unavailable, started cold',
    });
  });

  it('notes: the block only on a loop-back with a record', () => {
    assert.equal(choose('notes', false, record, true).notes, 'None.');
    assert.equal(choose('notes', true, undefined, false).notes, 'None.');
    assert.match(choose('notes', true, record, false).notes, /^Your previous call \(plan, round 3\)/);
  });

  describe('auto: warm inside agents.warm-minutes, else notes; always a named session', () => {
    const at = (minutes: number) => new Date(Date.parse(record.at) + minutes * 60_000);

    it('the first call: a new named session, notes None.', () => {
      assert.deepEqual(choose('auto', false, record, true, { now: at(1) }), { session: { id: 'NEW', resume: false }, followup: false, notes: 'None.' });
    });

    it('a loop-back inside the window (default 4 minutes, that of the 5m cache lifetime) resumes the usable record', () => {
      assert.deepEqual(choose('auto', true, record, true, { now: at(3.9) }), { session: { id: 'r', resume: true }, followup: true, notes: 'None.' });
      assert.equal(choose('auto', true, record, true, { now: at(19), warmMinutes: 20 }).followup, true);
    });

    it('a loop-back at or past the window starts fresh with notes and logs the idle minutes', () => {
      const chosen = choose('auto', true, record, true, { now: at(4) });
      assert.deepEqual(chosen.session, { id: 'NEW', resume: false });
      assert.equal(chosen.followup, false);
      assert.match(chosen.notes, /^Your previous call \(plan, round 3\)/);
      assert.equal(chosen.log, 'plan: previous session idle 4 min, started fresh with notes');
      assert.equal(choose('auto', true, record, true, { now: at(30), warmMinutes: 20 }).log, 'plan: previous session idle 30 min, started fresh with notes');
    });

    it('a loop-back without a usable record starts fresh with notes (when there is a record)', () => {
      const unusable = choose('auto', true, record, false, { now: at(1) });
      assert.deepEqual([unusable.session, unusable.followup, unusable.log], [{ id: 'NEW', resume: false }, false, 'plan: warm session unavailable, started fresh with notes']);
      assert.match(unusable.notes, /^Your previous call/);
      assert.equal(choose('auto', true, undefined, false, { now: at(1) }).notes, 'None.');
    });
  });

  it('notesText: reads, then searches; capped with a count of the rest', () => {
    const many: SessionRecord = { ...record, reads: Array.from({ length: NOTES_MAX_ENTRIES }, (_, i) => `f${i}`), searches: ['Grep x', 'Glob y'] };
    const lines = (dataBlocks(notesText('implement', many), 'previous-reads')[0] ?? '').split('\n');
    assert.equal(lines.length, NOTES_MAX_ENTRIES + 1);
    assert.equal(lines.at(-1), '… and 2 more');
    assert.deepEqual(dataBlocks(notesText('plan', { ...record, reads: [] }), 'previous-reads'), ['(none)']);
  });

  it("notesText: the readers' reads and searches under their own line (SURVEY_SPEC.md §2.3)", () => {
    const withReaders: SessionRecord = { ...record, delegated: { reads: ['src/b.ts'], searches: ['Grep z'] } };
    assert.deepEqual((dataBlocks(notesText('plan', withReaders), 'previous-reads')[0] ?? '').split('\n'), ['a', 'Read by reader agents:', 'src/b.ts', 'Grep z']);
    const onlyReaders: SessionRecord = { ...record, reads: [], delegated: { reads: ['src/b.ts'], searches: [] } };
    assert.deepEqual((dataBlocks(notesText('plan', onlyReaders), 'previous-reads')[0] ?? '').split('\n'), ['Read by reader agents:', 'src/b.ts']);
  });

  it('notesEntries: the cap counts own and delegated entries together', () => {
    const full = { reads: Array.from({ length: NOTES_MAX_ENTRIES - 1 }, (_, i) => `f${i}`), searches: [], delegated: { reads: ['d1', 'd2', 'd3'], searches: [] } };
    const lines = notesEntries(full);
    assert.deepEqual(lines.slice(-3), ['Read by reader agents:', 'd1', '… and 2 more']);
  });
});

describe('implement — the brief (SURVEY_SPEC.md §4.3, §4.4)', () => {
  it('with a brief: the prompt carries it, without a drift line at the base commit; no reader agents, no reading section', async () => {
    const { agents } = await runImplement('cold', { brief: true });
    const req = agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    const [brief] = dataBlocks(req.prompt, 'brief');
    assert.ok(brief?.includes(BRIEF_MARKER), req.prompt);
    assert.ok(!req.prompt.includes('Files changed on the base'));
    assert.equal(req.readers, undefined);
    assert.ok(!req.prompt.includes('## Reading the code'));
    assert.match(req.prompt, /do not `cat` whole files the brief already describes/);
  });

  it('without a brief: brief None., reader agents on models.reader and the reading section', async () => {
    const { agents } = await runImplement('cold');
    const req = agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.deepEqual(dataBlocks(req.prompt, 'brief'), []);
    assert.deepEqual(req.readers, { model: 'haiku' });
    assert.ok(req.prompt.includes(`${READING_RULE}## How to work`), req.prompt);
  });

  it('a warm follow-up carries the brief too', async () => {
    const { agents } = await runImplement('warm', { findings: FINDINGS, record: 'here', rewinds: 1, brief: true });
    const req = agents.calls[0]!;
    assert.equal(req.session?.resume, true);
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.ok(dataBlocks(req.prompt, 'brief')[0]?.includes(BRIEF_MARKER));
    assert.equal(req.readers, undefined);
  });
});
