import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runPipeline, SUSPEND_AFTER_PREPARE, SUSPEND_LIMIT_STEP } from '../../src/pipeline/runner.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { RunContext, Step, StepResult } from '../../src/types.js';
import { createWorkDir, readSuspended, writeSuspended } from '../../src/work/workdir.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

interface TimelineRow {
  step: string;
  result: StepResult;
  startedAt: string;
  ms: number;
}

let root: string;
let counter = 0;

before(async () => {
  root = await makeTmpDir('runner');
});

after(async () => {
  await removeTmpDir(root);
});

/** A context whose run directory is real and whose other collaborators are never touched by the runner. */
async function makeCtx(rewindLimit = 2): Promise<RunContext> {
  counter += 1;
  const run = await openRunDir(join(root, `run-${counter}`));
  return {
    factory: {
      home: root,
      taskPrefix: 'FAC',
      slack: { channels: {}, triggers: [] },
      models: { extract: 'm', judge: 'm', implement: 'm', review: 'm' },
      dryRun: true,
    },
    project: {
      name: 'fake',
      repo: 'owner/fake',
      base: 'main',
      stack: '',
      commands: {},
      tests: [],
      protected: [],
      limits: { files: 10, lines: 400, rewinds: rewindLimit, stepTimeoutMinutes: 1 },
    },
    channel: {} as RunContext['channel'],
    thread: { channel: 'C1', threadTs: '1.0' },
    tasks: {} as RunContext['tasks'],
    agents: {} as RunContext['agents'],
    run,
    rewinds: 0,
  };
}

/** A step that records its call in `calls` and returns the given result. */
function step(name: string, calls: string[], result: StepResult = { kind: 'continue' }): Step {
  return {
    name,
    async run() {
      calls.push(name);
      return result;
    },
  };
}

async function readTimeline(ctx: RunContext): Promise<TimelineRow[]> {
  const parsed: unknown = JSON.parse(await readFile(join(ctx.run.path, 'run.json'), 'utf8'));
  assert.ok(Array.isArray(parsed), 'run.json holds the timeline as an array');
  return parsed as TimelineRow[];
}

describe('runPipeline — step results and endings (spec §4.1)', () => {
  it('continue on every step runs all steps in order and ends completed', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline([step('a', calls), step('b', calls), step('c', calls)], ctx);
    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['a', 'b', 'c']);
    assert.equal(ctx.rewinds, 0);
  });

  it('stop ends the run as stopped with the step and reason; later steps do not run', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('a', calls), step('b', calls, { kind: 'stop', reason: 'nothing to act on' }), step('c', calls)],
      ctx,
    );
    assert.equal(ending.kind, 'stopped');
    assert.equal(ending.step, 'b');
    assert.equal(ending.reason, 'nothing to act on');
    assert.deepEqual(calls, ['a', 'b']);
  });

  it('abort ends the run as aborted with the step, reason and detail; later steps do not run', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [
        step('a', calls),
        step('b', calls, { kind: 'abort', reason: 'baseline failed: npm test', detail: 'exit 1' }),
        step('c', calls),
      ],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'b');
    assert.equal(ending.reason, 'baseline failed: npm test');
    assert.equal(ending.detail, 'exit 1');
    assert.deepEqual(calls, ['a', 'b']);
  });

  it('abort without detail ends aborted with the reason', async () => {
    const ctx = await makeCtx();
    const ending = await runPipeline([step('a', [], { kind: 'abort', reason: 'gave up' })], ctx);
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'a');
    assert.equal(ending.reason, 'gave up');
    assert.equal(ending.detail, undefined);
  });

  it('suspend ends the run as suspended at that step, stating what it waits for; later steps do not run', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('a', calls), step('b', calls, { kind: 'suspend', waitingFor: 'a pick among the options' }), step('c', calls)],
      ctx,
    );
    assert.equal(ending.kind, 'suspended');
    assert.equal(ending.step, 'b');
    assert.equal(ending.reason, 'a pick among the options');
    assert.deepEqual(calls, ['a', 'b']);
  });
});

describe('runPipeline — rewind (spec §4.1)', () => {
  it('re-enters at the named earlier step with ctx.findings set and ctx.rewinds incremented', async () => {
    const ctx = await makeCtx(2);
    const calls: string[] = [];
    const seenByTarget: { findings: RunContext['findings']; rewinds: number }[] = [];
    let reviewRuns = 0;
    const steps: Step[] = [
      step('prepare', calls),
      {
        name: 'implement',
        async run(c) {
          calls.push('implement');
          seenByTarget.push({ findings: c.findings ? { ...c.findings } : undefined, rewinds: c.rewinds });
          return { kind: 'continue' };
        },
      },
      {
        name: 'review',
        async run() {
          calls.push('review');
          reviewRuns += 1;
          return reviewRuns === 1
            ? { kind: 'rewind', to: 'implement', findings: 'criterion 1 not met' }
            : { kind: 'continue' };
        },
      },
      step('report', calls),
    ];

    const ending = await runPipeline(steps, ctx);

    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['prepare', 'implement', 'review', 'implement', 'review', 'report']);
    assert.equal(seenByTarget.length, 2);
    assert.equal(seenByTarget[0]!.findings, undefined);
    assert.equal(seenByTarget[0]!.rewinds, 0);
    assert.deepEqual(seenByTarget[1]!.findings, { from: 'review', text: 'criterion 1 not met' });
    assert.equal(seenByTarget[1]!.rewinds, 1);
    assert.equal(ctx.rewinds, 1);
  });

  it('each rewind within the budget increments ctx.rewinds and delivers its own findings', async () => {
    const ctx = await makeCtx(2);
    const seen: (string | undefined)[] = [];
    let gateRuns = 0;
    const steps: Step[] = [
      {
        name: 'implement',
        async run(c) {
          seen.push(c.findings?.text);
          return { kind: 'continue' };
        },
      },
      {
        name: 'gates',
        async run() {
          gateRuns += 1;
          return gateRuns <= 2
            ? { kind: 'rewind', to: 'implement', findings: `finding ${gateRuns}` }
            : { kind: 'continue' };
        },
      },
    ];

    const ending = await runPipeline(steps, ctx);

    assert.equal(ending.kind, 'completed');
    assert.deepEqual(seen, [undefined, 'finding 1', 'finding 2']);
    assert.equal(ctx.rewinds, 2);
  });

  it('a rewind with the budget spent becomes an abort carrying the findings', async () => {
    const ctx = await makeCtx(2);
    const calls: string[] = [];
    const steps: Step[] = [
      step('implement', calls),
      step('gates', calls, { kind: 'rewind', to: 'implement', findings: 'gate size: 14 files changed' }),
      step('review', calls),
    ];

    const ending = await runPipeline(steps, ctx);

    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'gates');
    assert.ok(
      `${ending.reason}\n${ending.detail ?? ''}`.includes('gate size: 14 files changed'),
      'the abort carries the findings',
    );
    // Two rewinds are allowed; the third is the abort.
    assert.deepEqual(calls, ['implement', 'gates', 'implement', 'gates', 'implement', 'gates']);
    assert.equal(ctx.rewinds, 2);
  });

  it('a config-check that always rewinds to configure aborts at limits.rewinds', async () => {
    const ctx = await makeCtx(2);
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('configure', calls), step('config-check', calls, { kind: 'rewind', to: 'configure', findings: 'models.judge: unknown model' }), step('gates', calls)],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'config-check');
    assert.ok(`${ending.reason}\n${ending.detail ?? ''}`.includes('models.judge'));
    assert.deepEqual(calls, ['configure', 'config-check', 'configure', 'config-check', 'configure', 'config-check']);
  });

  it('with limits.rewinds 0 the first rewind is an abort carrying the findings', async () => {
    const ctx = await makeCtx(0);
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('implement', calls), step('gates', calls, { kind: 'rewind', to: 'implement', findings: 'lint failed' })],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'gates');
    assert.ok(`${ending.reason}\n${ending.detail ?? ''}`.includes('lint failed'));
    assert.deepEqual(calls, ['implement', 'gates']);
    assert.equal(ctx.rewinds, 0);
  });

  it('a rewind with budget: false runs with limits.rewinds 0 and leaves ctx.rewinds unchanged', async () => {
    const ctx = await makeCtx(0);
    const calls: string[] = [];
    let signOffRuns = 0;
    const signOff: Step = {
      name: 'sign-off',
      async run(c) {
        calls.push('sign-off');
        signOffRuns += 1;
        if (signOffRuns === 1) return { kind: 'rewind', to: 'sketch', findings: 'bigger button', budget: false };
        assert.equal(c.findings, undefined);
        return { kind: 'continue' };
      },
    };
    const sketch: Step = {
      name: 'sketch',
      async run(c) {
        calls.push(`sketch:${c.findings?.text ?? ''}`);
        return { kind: 'continue' };
      },
    };
    const ending = await runPipeline([sketch, signOff], ctx);
    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['sketch:', 'sign-off', 'sketch:bigger button', 'sign-off']);
    assert.equal(ctx.rewinds, 0);
  });

  it('an unknown rewind target aborts the run', async () => {
    const ctx = await makeCtx(2);
    const calls: string[] = [];
    const ending = await runPipeline(
      [
        step('implement', calls),
        step('gates', calls, { kind: 'rewind', to: 'no-such-step', findings: 'x' }),
        step('review', calls),
      ],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'gates');
    assert.deepEqual(calls, ['implement', 'gates']);
  });
});

describe('runPipeline — thrown step (spec §4.1)', () => {
  it('a step that throws is an abort with reason `harness error in <step>`', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const steps: Step[] = [
      step('a', calls),
      {
        name: 'boom',
        async run() {
          calls.push('boom');
          throw new Error('disk on fire');
        },
      },
      step('c', calls),
    ];

    const ending = await runPipeline(steps, ctx);

    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'boom');
    assert.equal(ending.reason, 'harness error in boom');
    assert.deepEqual(calls, ['a', 'boom']);
  });

  it('a step that throws synchronously, or a non-Error value, is the same abort', async () => {
    const ctx = await makeCtx();
    const steps: Step[] = [
      {
        name: 'sync-boom',
        run() {
          throw 'a bare string';
        },
      },
    ];
    const ending = await runPipeline(steps, ctx);
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'sync-boom');
    assert.equal(ending.reason, 'harness error in sync-boom');
  });
});

describe('runPipeline — run.json timeline (spec §4.1, §6)', () => {
  it('writes one { step, result, startedAt, ms } entry per executed step, in order', async () => {
    const ctx = await makeCtx();
    const startedBefore = Date.now();
    const ending = await runPipeline(
      [step('a', []), step('b', [], { kind: 'stop', reason: 'no new requests' }), step('c', [])],
      ctx,
    );
    const finishedAfter = Date.now();
    assert.equal(ending.kind, 'stopped');

    const timeline = await readTimeline(ctx);
    assert.deepEqual(
      timeline.map((entry) => entry.step),
      ['a', 'b'],
    );
    assert.deepEqual(timeline[0]!.result, { kind: 'continue' });
    assert.deepEqual(timeline[1]!.result, { kind: 'stop', reason: 'no new requests' });
    for (const entry of timeline) {
      assert.equal(typeof entry.startedAt, 'string');
      const started = Date.parse(entry.startedAt);
      assert.ok(!Number.isNaN(started), `startedAt is a timestamp: ${entry.startedAt}`);
      assert.ok(started >= startedBefore - 1000 && started <= finishedAfter + 1000);
      assert.equal(typeof entry.ms, 'number');
      assert.ok(entry.ms >= 0);
    }
  });

  it('ms reflects the time the step took', async () => {
    const ctx = await makeCtx();
    const slow: Step = {
      name: 'slow',
      async run() {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { kind: 'continue' };
      },
    };
    await runPipeline([slow], ctx);
    const timeline = await readTimeline(ctx);
    assert.equal(timeline.length, 1);
    assert.ok(timeline[0]!.ms >= 50, `ms ${timeline[0]!.ms} covers the step's 80 ms`);
  });

  it('records a rewound run as every step execution, the rewind result included', async () => {
    const ctx = await makeCtx(2);
    let gateRuns = 0;
    const steps: Step[] = [
      step('implement', []),
      {
        name: 'gates',
        async run() {
          gateRuns += 1;
          return gateRuns === 1 ? { kind: 'rewind', to: 'implement', findings: 'test failed' } : { kind: 'continue' };
        },
      },
    ];
    await runPipeline(steps, ctx);

    const timeline = await readTimeline(ctx);
    assert.deepEqual(
      timeline.map((entry) => entry.step),
      ['implement', 'gates', 'implement', 'gates'],
    );
    assert.deepEqual(timeline[1]!.result, { kind: 'rewind', to: 'implement', findings: 'test failed' });
    assert.deepEqual(timeline[3]!.result, { kind: 'continue' });
  });

  it('records a thrown step as an abort entry', async () => {
    const ctx = await makeCtx();
    const steps: Step[] = [
      step('a', []),
      {
        name: 'boom',
        async run() {
          throw new Error('nope');
        },
      },
    ];
    await runPipeline(steps, ctx);

    const timeline = await readTimeline(ctx);
    assert.deepEqual(
      timeline.map((entry) => entry.step),
      ['a', 'boom'],
    );
    assert.equal(timeline[1]!.result.kind, 'abort');
    assert.equal((timeline[1]!.result as { reason: string }).reason, 'harness error in boom');
  });

  it('records the suspend and abort results as returned', async () => {
    const suspended = await makeCtx();
    await runPipeline([step('wait', [], { kind: 'suspend', waitingFor: 'approval' })], suspended);
    assert.deepEqual((await readTimeline(suspended))[0]!.result, { kind: 'suspend', waitingFor: 'approval' });

    const aborted = await makeCtx();
    await runPipeline([step('fail', [], { kind: 'abort', reason: 'r', detail: 'd' })], aborted);
    assert.deepEqual((await readTimeline(aborted))[0]!.result, { kind: 'abort', reason: 'r', detail: 'd' });
  });
});

/** A context as `makeCtx` builds it, with a work directory `<root>/work/<ID>` of its own (ROUTE_SPEC §3). */
async function makeWorkCtx(): Promise<RunContext & { work: NonNullable<RunContext['work']> }> {
  const ctx = await makeCtx();
  const work = createWorkDir(root, `FAC-${counter}`);
  return Object.assign(ctx, { work });
}

const suspendedPath = (ctx: { work: NonNullable<RunContext['work']> }): string => join(ctx.work.path, 'suspended.json');

describe('runPipeline — startAt (ROUTE_SPEC §7)', () => {
  it('starts at the named step: the steps before it do not run and are not in the timeline', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline([step('a', calls), step('b', calls), step('c', calls)], ctx, { startAt: 'b' });
    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['b', 'c']);
    assert.deepEqual(
      (await readTimeline(ctx)).map((row) => row.step),
      ['b', 'c'],
    );
  });

  it('startAt the first step, or no options, runs every step', async () => {
    for (const options of [{ startAt: 'a' }, {}, undefined]) {
      const ctx = await makeCtx();
      const calls: string[] = [];
      await runPipeline([step('a', calls), step('b', calls)], ctx, options);
      assert.deepEqual(calls, ['a', 'b'], JSON.stringify(options));
    }
  });

  it('startAt the last step runs only that step', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline([step('a', calls), step('b', calls), step('c', calls)], ctx, { startAt: 'c' });
    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['c']);
  });

  it('an unknown start step aborts the run at that name, no step run', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline([step('a', calls), step('b', calls)], ctx, { startAt: 'sign-off' });
    assert.deepEqual(ending, { kind: 'aborted', step: 'sign-off', reason: 'unknown start step: sign-off' });
    assert.deepEqual(calls, []);
  });

  it('a rewind after a late start can still go back to a step before the start', async () => {
    const ctx = await makeCtx(1);
    const calls: string[] = [];
    let reviews = 0;
    const steps: Step[] = [
      step('implement', calls),
      {
        name: 'review',
        async run() {
          calls.push('review');
          reviews += 1;
          return reviews === 1 ? { kind: 'rewind', to: 'implement', findings: 'f' } : { kind: 'continue' };
        },
      },
    ];
    const ending = await runPipeline(steps, ctx, { startAt: 'review' });
    assert.equal(ending.kind, 'completed');
    assert.deepEqual(calls, ['review', 'implement', 'review']);
  });
});

describe('runPipeline — suspend only before prepare (ROUTE_SPEC §7)', () => {
  it('the limit step is prepare; the abort reason is "suspend after prepare"', () => {
    assert.equal(SUSPEND_LIMIT_STEP, 'prepare');
    assert.equal(SUSPEND_AFTER_PREPARE, 'suspend after prepare');
  });

  it('a suspend before prepare ends the run as suspended', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('judge', calls), step('sign-off', calls, { kind: 'suspend', waitingFor: 'approval' }), step('prepare', calls)],
      ctx,
    );
    assert.equal(ending.kind, 'suspended');
    assert.equal(ending.step, 'sign-off');
    assert.deepEqual(calls, ['judge', 'sign-off']);
  });

  it('a suspend from prepare itself is an abort "suspend after prepare" carrying what it waited for', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('judge', calls), step('prepare', calls, { kind: 'suspend', waitingFor: 'WAIT-MARKER' }), step('implement', calls)],
      ctx,
    );
    assert.deepEqual(ending, { kind: 'aborted', step: 'prepare', reason: 'suspend after prepare', detail: 'waiting for: WAIT-MARKER' });
    assert.deepEqual(calls, ['judge', 'prepare']);
  });

  it('a suspend from a step after prepare is an abort; the timeline records the abort, not the suspend', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    const ending = await runPipeline(
      [step('prepare', calls), step('implement', calls, { kind: 'suspend', waitingFor: 'WAIT-MARKER' }), step('report', calls)],
      ctx,
    );
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'implement');
    assert.equal(ending.reason, 'suspend after prepare');
    assert.equal(ending.detail, 'waiting for: WAIT-MARKER');
    assert.deepEqual(calls, ['prepare', 'implement']);
    const timeline = await readTimeline(ctx);
    assert.deepEqual(timeline[1]!.result, { kind: 'abort', reason: 'suspend after prepare', detail: 'waiting for: WAIT-MARKER' });
  });

  it('a suspend after prepare writes no suspended.json', async () => {
    const ctx = await makeWorkCtx();
    await runPipeline([step('prepare', []), step('implement', [], { kind: 'suspend', waitingFor: 'x' })], ctx);
    assert.equal(existsSync(suspendedPath(ctx)), false);
  });

  it('a pipeline without a step named prepare may suspend at any step', async () => {
    const ctx = await makeCtx();
    const ending = await runPipeline([step('a', []), step('b', []), step('c', [], { kind: 'suspend', waitingFor: 'x' })], ctx);
    assert.equal(ending.kind, 'suspended');
    assert.equal(ending.step, 'c');
  });
});

describe('runPipeline — suspended.json (ROUTE_SPEC §7)', () => {
  it('a suspend writes <work>/suspended.json with the step, what it waits for, postedAt and round', async () => {
    const ctx = await makeWorkCtx();
    await runPipeline(
      [step('judge', []), step('sign-off', [], { kind: 'suspend', waitingFor: 'a pick', postedAt: '1734251100.000100', round: 2 }), step('prepare', [])],
      ctx,
    );
    assert.deepEqual(JSON.parse(await readFile(suspendedPath(ctx), 'utf8')), {
      step: 'sign-off',
      waitingFor: 'a pick',
      postedAt: '1734251100.000100',
      round: 2,
    });
  });

  it('without postedAt and round the file has only the step and what it waits for', async () => {
    const ctx = await makeWorkCtx();
    await runPipeline([step('sign-off', [], { kind: 'suspend', waitingFor: 'approval' })], ctx);
    assert.deepEqual(await readSuspended(ctx.work), { step: 'sign-off', waitingFor: 'approval' });
  });

  it('a run without a work directory suspends without writing one', async () => {
    const ctx = await makeCtx();
    const ending = await runPipeline([step('sign-off', [], { kind: 'suspend', waitingFor: 'approval' })], ctx);
    assert.equal(ending.kind, 'suspended');
    assert.equal(existsSync(join(root, 'work', `FAC-${counter}`)), false);
  });

  const others: StepResult[] = [
    { kind: 'continue' },
    { kind: 'stop', reason: 'rejected' },
    { kind: 'abort', reason: 'gave up' },
  ];
  for (const result of others) {
    it(`a later ${result.kind} of the suspended step deletes suspended.json`, async () => {
      const ctx = await makeWorkCtx();
      await writeSuspended(ctx.work, { step: 'sign-off', waitingFor: 'approval', postedAt: '1.0' });
      const calls: string[] = [];
      await runPipeline([step('judge', calls), step('sign-off', calls, result), step('prepare', calls)], ctx, { startAt: 'sign-off' });
      assert.equal(calls[0], 'sign-off');
      assert.equal(existsSync(suspendedPath(ctx)), false);
    });
  }

  it('a later suspend of the same step replaces suspended.json', async () => {
    const ctx = await makeWorkCtx();
    await writeSuspended(ctx.work, { step: 'sign-off', waitingFor: 'round 1', round: 1 });
    await runPipeline([step('sign-off', [], { kind: 'suspend', waitingFor: 'round 2', round: 2 })], ctx, { startAt: 'sign-off' });
    assert.deepEqual(await readSuspended(ctx.work), { step: 'sign-off', waitingFor: 'round 2', round: 2 });
  });

  it('a result of another step leaves suspended.json alone', async () => {
    const ctx = await makeWorkCtx();
    await writeSuspended(ctx.work, { step: 'sign-off', waitingFor: 'approval' });
    await runPipeline([step('judge', [], { kind: 'stop', reason: 'no' }), step('sign-off', [])], ctx);
    assert.deepEqual(await readSuspended(ctx.work), { step: 'sign-off', waitingFor: 'approval' });
  });

  it('a suspended.json that cannot be written is a harness error in the suspending step', async () => {
    const ctx = await makeWorkCtx();
    // The work directory's path is taken by a file: neither the directory nor suspended.json can be created.
    await mkdir(join(ctx.work.path, '..'), { recursive: true });
    await writeFile(ctx.work.path, 'not a directory', 'utf8');
    const ending = await runPipeline([step('sign-off', [], { kind: 'suspend', waitingFor: 'approval' })], ctx);
    assert.equal(ending.kind, 'aborted');
    assert.equal(ending.step, 'sign-off');
    assert.equal(ending.reason, 'harness error in sign-off');
    assert.equal((await readTimeline(ctx))[0]!.result.kind, 'abort');
  });
});

describe('runPipeline — stop with a status (ROUTE_SPEC §7)', () => {
  it('a stop carrying status discarded ends stopped with that status', async () => {
    const ctx = await makeCtx();
    const ending = await runPipeline([step('sign-off', [], { kind: 'stop', reason: 'the requester rejected it', status: 'discarded' })], ctx);
    assert.deepEqual(ending, { kind: 'stopped', step: 'sign-off', reason: 'the requester rejected it', status: 'discarded' });
  });

  it('a stop without status ends stopped with no status', async () => {
    const ctx = await makeCtx();
    const ending = await runPipeline([step('judge', [], { kind: 'stop', reason: 'too vague' })], ctx);
    assert.deepEqual(ending, { kind: 'stopped', step: 'judge', reason: 'too vague' });
    assert.equal('status' in ending, false);
  });
});

describe('runPipeline — stopRequested (FAC-28)', () => {
  it('a stop requested before a step ends the run as stopped/blocked; the step has no timeline entry', async () => {
    const ctx = await makeCtx();
    const calls: string[] = [];
    let asks = 0;
    const ending = await runPipeline([step('a', calls), step('b', calls)], ctx, {
      stopRequested: async () => (++asks > 2 ? 'stopped by U1' : undefined),
    });
    assert.deepEqual(ending, { kind: 'stopped', step: 'b', reason: 'stopped by U1', status: 'blocked' });
    assert.deepEqual(calls, ['a']);
    assert.deepEqual((await ctx.run.timeline()).map((e) => e.step), ['a']);
  });

  it('a stop requested during a step turns its continue or abort into stopped/blocked', async () => {
    for (const result of [{ kind: 'continue' }, { kind: 'abort', reason: 'agent error' }] as StepResult[]) {
      const ctx = await makeCtx();
      const calls: string[] = [];
      let on = false;
      const first: Step = { name: 'a', async run() { on = true; return result; } };
      const ending = await runPipeline([first, step('b', calls)], ctx, { stopRequested: async () => (on ? 'stopped by U1' : undefined) });
      assert.deepEqual(ending, { kind: 'stopped', step: 'a', reason: 'stopped by U1', status: 'blocked' });
      assert.deepEqual(calls, []);
    }
  });

  it('a last-step continue and a stop to discarded still stand', async () => {
    const ctx = await makeCtx();
    const last: Step = { name: 'a', async run() { return { kind: 'continue' }; } };
    assert.equal((await runPipeline([last], ctx, { stopRequested: async () => 'x' })).kind, 'stopped', 'checked before the step');
    let on = false;
    const done: Step = { name: 'a', async run() { on = true; return { kind: 'continue' }; } };
    assert.equal((await runPipeline([done], await makeCtx(), { stopRequested: async () => (on ? 'x' : undefined) })).kind, 'completed');
    const discard: Step = { name: 'a', async run() { on = true; return { kind: 'stop', reason: 'no go', status: 'discarded' }; } };
    on = false;
    const ending = await runPipeline([discard, step('b', [])], await makeCtx(), { stopRequested: async () => (on ? 'x' : undefined) });
    assert.equal(ending.status, 'discarded');
  });

  it('a suspend replaced by the stop clears suspended.json', async () => {
    const ctx = await makeCtx();
    ctx.work = createWorkDir(root, `W-${counter}`);
    await writeSuspended(ctx.work, { step: 'a', waitingFor: 'x' });
    let on = false;
    const wait: Step = { name: 'a', async run() { on = true; return { kind: 'suspend', waitingFor: 'an answer' }; } };
    const ending = await runPipeline([wait], ctx, { stopRequested: async () => (on ? 'x' : undefined) });
    assert.equal(ending.status, 'blocked');
    assert.equal(await readSuspended(ctx.work), undefined);
  });
});
