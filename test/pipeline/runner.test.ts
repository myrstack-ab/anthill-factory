import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runPipeline } from '../../src/pipeline/runner.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { RunContext, Step, StepResult } from '../../src/types.js';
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
      slack: { channels: {} },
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
