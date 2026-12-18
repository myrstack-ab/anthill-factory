import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { createTaskPipeline, resetFrom } from '../../src/pipeline/task.js';
import type { FlowName, Step, StepResult } from '../../src/types.js';
import {
  clearSessions,
  readSession,
  readSessions,
  removeSessions,
  sessionRecord,
  SESSIONS_FILE,
  writeSession,
} from '../../src/work/sessions.js';
import type { SessionRecord } from '../../src/work/sessions.js';
import { createWorkDir } from '../../src/work/workdir.js';
import { makeFixture, pipelineDeps, scriptedAgents, THREAD, TS1 } from '../fixture.js';
import type { Fixture } from '../fixture.js';

// EVAL_SPEC.md A3: `<home>/work/<ID>/sessions.json` holds the last call of `plan` and `implement`.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('sessions');
});

after(async () => {
  await fx.cleanup();
});

const record = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  id: 'session-1',
  cwd: '/clones/fake',
  resumable: true,
  run: 1,
  reads: ['src/a.ts'],
  searches: ['Grep foo'],
  at: '2026-12-17T10:00:00.000Z',
  ...overrides,
});

let next = 0;
const work = () => createWorkDir(fx.home, `FAC-S${++next}`);

describe('sessions.json — read and write (EVAL_SPEC.md A3)', () => {
  it('a missing file reads as no records', async () => {
    const w = work();
    assert.deepEqual(await readSessions(w), {});
    assert.equal(await readSession(w, 'plan'), undefined);
  });

  it('round trip: each step keeps its own record; a write replaces only that step', async () => {
    const w = work();
    await writeSession(w, 'plan', record({ round: 1 }));
    await writeSession(w, 'implement', record({ id: 'session-2', attempt: 1 }));
    await writeSession(w, 'plan', record({ id: 'session-3', round: 2 }));
    assert.deepEqual(await readSessions(w), { plan: record({ id: 'session-3', round: 2 }), implement: record({ id: 'session-2', attempt: 1 }) });
    assert.ok(existsSync(join(w.path, SESSIONS_FILE)));
  });

  it('removeSessions removes the named steps; clearSessions deletes the file; neither fails without one', async () => {
    const w = work();
    await removeSessions(w, ['plan']);
    await clearSessions(w);
    await writeSession(w, 'plan', record());
    await writeSession(w, 'implement', record());
    await removeSessions(w, ['implement']);
    assert.deepEqual(Object.keys(await readSessions(w)), ['plan']);
    await clearSessions(w);
    assert.equal(existsSync(join(w.path, SESSIONS_FILE)), false);
  });

  it('sessionRecord: reads de-duplicated in order of first read; none without a session id', () => {
    const activity = { tools: { Read: 3 }, reads: ['b.ts', 'a.ts', 'b.ts'], searches: ['Glob *.ts'] };
    const at = new Date('2026-12-17T10:00:00.000Z');
    assert.deepEqual(sessionRecord({ sessionId: 's', activity }, { cwd: '/w', run: 2, attempt: 3, resumable: true }, at), {
      id: 's',
      cwd: '/w',
      resumable: true,
      run: 2,
      attempt: 3,
      reads: ['b.ts', 'a.ts'],
      searches: ['Glob *.ts'],
      at: '2026-12-17T10:00:00.000Z',
    });
    assert.equal(sessionRecord({ activity }, { cwd: '/w', run: 2, resumable: false }), undefined);
  });

  it("sessionRecord: the readers' reads de-duplicated and their searches (SURVEY_SPEC.md §2.3)", () => {
    const activity = { tools: { Agent: 1 }, reads: [], searches: [], delegated: { reads: ['x.ts', 'x.ts', 'y.ts'], searches: ['Grep q'] } };
    assert.deepEqual(sessionRecord({ sessionId: 's', activity }, { cwd: '/w', run: 1, resumable: false })?.delegated, { reads: ['x.ts', 'y.ts'], searches: ['Grep q'] });
  });
});

describe('resetFrom — removes the session records of the steps that run again (EVAL_SPEC.md A3)', () => {
  async function remaining(flow: FlowName, startAt: string): Promise<string[]> {
    const created = await fx.tasks.create({
      title: 'Sessions',
      type: 'tweak',
      project: 'fake',
      source: 'slack:C0123ABCD/1734251000.001200/1734251033.004500',
      description: 'x',
      status: 'triaged',
    });
    const task = await fx.tasks.update(created.id, { flow });
    const w = createWorkDir(fx.home, task.id);
    await writeSession(w, 'plan', record());
    await writeSession(w, 'implement', record());
    await resetFrom(fx.tasks, w, task, startAt);
    return Object.keys(await readSessions(w)).sort();
  }

  it('solution flow from plan: both records removed', async () => {
    assert.deepEqual(await remaining('solution', 'plan'), []);
  });

  it('solution flow from judge: both records removed', async () => {
    assert.deepEqual(await remaining('solution', 'judge'), []);
  });

  it('solution flow from prepare or implement: the implement record removed, plan kept', async () => {
    assert.deepEqual(await remaining('solution', 'prepare'), ['plan']);
    assert.deepEqual(await remaining('solution', 'implement'), ['plan']);
  });

  it('a start after implement keeps both', async () => {
    assert.deepEqual(await remaining('solution', 'gates'), ['implement', 'plan']);
    assert.deepEqual(await remaining('one-shot', 'review'), ['implement', 'plan']);
  });

  it('one-shot flow from implement: the implement record removed', async () => {
    assert.deepEqual(await remaining('one-shot', 'implement'), ['plan']);
  });
});

describe('the exit routine clears sessions.json with the run order (EVAL_SPEC.md A3)', () => {
  async function runEnding(result: StepResult): Promise<boolean> {
    const { id } = await fx.tasks.create({ title: 'T', type: 'tweak', project: 'fake', source: `slack:C1/${TS1}/${TS1}`, description: 'D', status: 'triaged' });
    const w = createWorkDir(fx.home, id);
    await writeSession(w, 'implement', record());
    const step: Step = { name: 'only', run: async () => result };
    await createTaskPipeline(pipelineDeps(fx, scriptedAgents()), [step]).run(id, THREAD);
    return existsSync(join(w.path, SESSIONS_FILE));
  }

  it('a completed run clears it', async () => {
    assert.equal(await runEnding({ kind: 'continue' }), false);
  });

  it('a run that discards the task clears it', async () => {
    assert.equal(await runEnding({ kind: 'stop', reason: 'not wanted', status: 'discarded' }), false);
  });

  it('a stopped or aborted run keeps it', async () => {
    assert.equal(await runEnding({ kind: 'stop', reason: 'later' }), true);
    assert.equal(await runEnding({ kind: 'abort', reason: 'broken' }), true);
  });
});
