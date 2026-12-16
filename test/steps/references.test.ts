import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { implementStep } from '../../src/steps/implement.js';
import { buildReferences, NO_REFERENCES, specHeading } from '../../src/steps/references.js';
import { reviewStep } from '../../src/steps/review.js';
import { renderSignoffSlot, renderSpecSlot, slotFile } from '../../src/work/slots.js';
import type { SignoffRecord, SpecDocument } from '../../src/work/slots.js';
import { createWorkDir } from '../../src/work/workdir.js';
import {
  addWorkspace,
  dataBlocks,
  factoryConfig,
  hasPlaceholder,
  makeFixture,
  newRun,
  normPath,
  okResult,
  reviewed,
  scriptedAgents,
  withoutDataBlocks,
} from '../fixture.js';
import type { Fixture, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "References for the build": implement and review receive the filled context,
// spec, signoff-plan and signoff-sketches slots, and the approved option's files, with the work
// directory as a read root. The spec's heading says whether a person signed the plan off.

let fx: Fixture;

before(async () => {
  fx = await makeFixture('references');
});

after(async () => {
  await fx.cleanup();
});

const SKETCH_SIGNOFF: SignoffRecord = {
  subject: 'sketches',
  round: 2,
  option: 1,
  title: 'Card',
  source: 'sketches/round-2/1.html',
  picture: 'sketches/round-2/1.png',
  by: 'U2',
  when: '2026-12-16T10:02:11Z',
  link: 'https://slack.com/archives/C0123ABCD/p1',
  quote: 'SIGNOFF-QUOTE-MARKER option 1',
};

const PLAN_SIGNOFF: SignoffRecord = {
  subject: 'plan',
  round: 1,
  by: 'U3',
  when: '2026-12-16T09:00:00Z',
  link: 'https://slack.com/archives/C0123ABCD/p2',
  quote: 'PLAN-SIGNOFF-QUOTE-MARKER go',
};

function spec(id: string): SpecDocument {
  return {
    id,
    round: 1,
    summary: 'SPEC-REF-SUMMARY-MARKER',
    design: 'Change the literal.',
    changes: [{ path: 'src/greet.js', intent: 'new greeting' }],
    implications: 'none',
    risks: 'none',
    alternatives: 'none',
    testing: 'tests/world.test.js',
  };
}

interface Slots {
  context?: string;
  spec?: boolean;
  plan?: SignoffRecord;
  sketches?: SignoffRecord;
}

async function runWith(slots: Slots): Promise<TaskRunContext> {
  const ctx = await newRun(fx);
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  if (slots.context !== undefined) await ctx.work.write('context', slots.context);
  if (slots.spec === true) await ctx.work.write('spec', renderSpecSlot(spec(ctx.task.id)));
  if (slots.plan !== undefined) await ctx.work.write('signoff-plan', renderSignoffSlot(slots.plan));
  if (slots.sketches !== undefined) await ctx.work.write('signoff-sketches', renderSignoffSlot(slots.sketches));
  return ctx;
}

describe('buildReferences (FACTORY_SPEC §4.5)', () => {
  it('no work directory, or nothing filled: None., no read roots', async () => {
    const bare = await newRun(fx);
    assert.deepEqual(await buildReferences(bare), { text: NO_REFERENCES, readRoots: [] });
    assert.deepEqual(await buildReferences(await runWith({})), { text: NO_REFERENCES, readRoots: [] });
  });

  it('a filled context: a context data block; the work directory is a read root', async () => {
    const ctx = await runWith({ context: 'CONTEXT-MARKER-1a' });
    const refs = await buildReferences(ctx);
    assert.deepEqual(dataBlocks(refs.text, 'context'), ['CONTEXT-MARKER-1a']);
    assert.deepEqual(refs.readRoots.map(normPath), [normPath(ctx.work!.path)]);
    assert.doesNotMatch(refs.text, /sign-off/i);
  });

  it('specHeading names whether a person signed the plan off', () => {
    assert.equal(specHeading(true), '### Spec (signed off by a person — see "Plan sign-off")');
    assert.equal(specHeading(false), '### Spec (not signed off by a person)');
  });

  it('a spec without a plan sign-off: the spec block under the "not signed off" heading', async () => {
    const ctx = await runWith({ spec: true });
    const refs = await buildReferences(ctx);
    const blocks = dataBlocks(refs.text, 'spec');
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0]!.includes('SPEC-REF-SUMMARY-MARKER'), blocks[0]);
    assert.ok(blocks[0]!.startsWith(`# Spec — ${ctx.task.id}`), blocks[0]);
    assert.ok(refs.text.includes(specHeading(false)), refs.text);
    assert.ok(!refs.text.includes(specHeading(true)));
    assert.doesNotMatch(refs.text, /### Plan sign-off/);
    assert.deepEqual(refs.readRoots.map(normPath), [normPath(ctx.work!.path)]);
  });

  it('a spec with a plan sign-off: the "signed off" heading and the signoff-plan block', async () => {
    const ctx = await runWith({ spec: true, plan: PLAN_SIGNOFF });
    const refs = await buildReferences(ctx);
    assert.ok(refs.text.includes(specHeading(true)), refs.text);
    assert.ok(refs.text.includes('### Plan sign-off'), refs.text);
    const blocks = dataBlocks(refs.text, 'signoff-plan');
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0]!.includes('PLAN-SIGNOFF-QUOTE-MARKER'));
    assert.match(blocks[0]!, /^- Subject: plan$/m);
    assert.doesNotMatch(refs.text, /Approved sketch/);
  });

  it('an approved sketch: the signoff-sketches block, and the option\'s absolute source and picture', async () => {
    const ctx = await runWith({ context: 'C', sketches: SKETCH_SIGNOFF });
    const refs = await buildReferences(ctx);
    assert.equal(dataBlocks(refs.text, 'signoff-sketches').length, 1);
    assert.ok((dataBlocks(refs.text, 'signoff-sketches')[0] ?? '').includes('SIGNOFF-QUOTE-MARKER'));
    assert.ok(refs.text.includes('### Sketch sign-off'), refs.text);
    assert.ok(refs.text.includes('### Approved sketch: option 1 of round 2'), refs.text);
    assert.ok(refs.text.includes(`- Source: ${slotFile(ctx.work!, 'sketches/round-2/1.html')}`), refs.text);
    assert.ok(refs.text.includes(`- Picture: ${slotFile(ctx.work!, 'sketches/round-2/1.png')}`), refs.text);
    assert.match(refs.text, /design to build/);
  });

  it('everything filled: context, spec, plan sign-off, sketch sign-off, approved sketch, in that order', async () => {
    const ctx = await runWith({ context: 'C', spec: true, plan: PLAN_SIGNOFF, sketches: SKETCH_SIGNOFF });
    const refs = await buildReferences(ctx);
    const headings = refs.text.split('\n').filter((line) => line.startsWith('### '));
    assert.deepEqual(headings, [
      '### Context',
      specHeading(true),
      '### Plan sign-off',
      '### Sketch sign-off',
      '### Approved sketch: option 1 of round 2',
    ]);
  });
});

describe('implement and review carry the references (FACTORY_SPEC §4.5)', () => {
  it('implement: the prompt has the context, the spec and both sign-offs; the work directory is a read root', async () => {
    const ctx = await runWith({ context: 'CTX-IMPL-MARKER', spec: true, plan: PLAN_SIGNOFF, sketches: SKETCH_SIGNOFF });
    await addWorkspace(fx, ctx);
    const agents = scriptedAgents().queue('implement', okResult({ summary: 'done' }));
    ctx.agents = agents;
    assert.deepEqual(await implementStep.run(ctx), { kind: 'continue' });
    const req = agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.deepEqual(dataBlocks(req.prompt, 'context'), ['CTX-IMPL-MARKER']);
    assert.equal(dataBlocks(req.prompt, 'spec').length, 1);
    assert.ok(dataBlocks(req.prompt, 'spec')[0]!.includes('SPEC-REF-SUMMARY-MARKER'));
    assert.equal(dataBlocks(req.prompt, 'signoff-plan').length, 1);
    assert.equal(dataBlocks(req.prompt, 'signoff-sketches').length, 1);
    assert.ok(req.prompt.includes('### Approved sketch: option 1 of round 2'));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(ctx.work!.path)]);
    assert.equal(normPath(req.cwd ?? ''), normPath(ctx.workspace!.path));
  });

  it('the implement prompt says to build according to the spec and name every departure in the summary', async () => {
    const ctx = await runWith({ spec: true });
    await addWorkspace(fx, ctx);
    const agents = scriptedAgents().queue('implement', okResult({ summary: 'done' }));
    ctx.agents = agents;
    await implementStep.run(ctx);
    const text = withoutDataBlocks(agents.calls[0]!.prompt);
    assert.match(text, /implement according to it/);
    assert.match(text, /only where the code proves it wrong/);
    assert.match(text, /every departure from the spec/);
  });

  it('implement without references: None. and no read roots', async () => {
    const ctx = await runWith({});
    await addWorkspace(fx, ctx);
    const agents = scriptedAgents().queue('implement', okResult({ summary: 'done' }));
    ctx.agents = agents;
    await implementStep.run(ctx);
    const req = agents.calls[0]!;
    assert.equal(req.readRoots, undefined);
    assert.equal(dataBlocks(req.prompt, 'spec').length, 0);
    assert.equal(dataBlocks(req.prompt, 'signoff-plan').length, 0);
    assert.equal(dataBlocks(req.prompt, 'signoff-sketches').length, 0);
  });

  async function reviewWith(slots: Slots): Promise<{ ctx: TaskRunContext; prompt: string; readRoots: string[] | undefined }> {
    const ctx = await runWith(slots);
    await addWorkspace(fx, ctx);
    await ctx.run.write('gates', []);
    await ctx.run.write('prove', { ran: false });
    const agents = scriptedAgents().queue('review', reviewed());
    ctx.agents = agents;
    await reviewStep.run(ctx);
    const req = agents.calls[0]!;
    return { ctx, prompt: req.prompt, readRoots: req.readRoots };
  }

  it('review: the prompt has the spec, both sign-offs and the approved option; the work directory is a read root', async () => {
    const { ctx, prompt, readRoots } = await reviewWith({ spec: true, plan: PLAN_SIGNOFF, sketches: SKETCH_SIGNOFF });
    assert.equal(hasPlaceholder(prompt), false);
    assert.equal(dataBlocks(prompt, 'spec').length, 1);
    assert.ok(prompt.includes(specHeading(true)), 'the spec is headed as signed off');
    assert.equal(dataBlocks(prompt, 'signoff-plan').length, 1);
    assert.equal(dataBlocks(prompt, 'signoff-sketches').length, 1);
    assert.ok(prompt.includes(`- Source: ${slotFile(ctx.work!, 'sketches/round-2/1.html')}`));
    assert.deepEqual((readRoots ?? []).map(normPath), [normPath(ctx.work!.path)]);
  });

  it('the review prompt makes a departure from a signed-off spec blocking and from an unsigned spec non-blocking', async () => {
    const { prompt } = await reviewWith({ spec: true });
    assert.ok(prompt.includes(specHeading(false)), 'the spec is headed as not signed off');
    const text = withoutDataBlocks(prompt);
    assert.match(text, /Spec signed off by a person[^\n]*departure[^\n]*is a blocking scope finding/);
    assert.match(text, /Spec not signed off[^\n]*non-blocking scope finding/);
  });
});
