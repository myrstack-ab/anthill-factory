import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { implementStep } from '../../src/steps/implement.js';
import { buildReferences, NO_REFERENCES } from '../../src/steps/references.js';
import { reviewStep } from '../../src/steps/review.js';
import { renderSignoffSlot, slotFile } from '../../src/work/slots.js';
import type { SignoffRecord } from '../../src/work/slots.js';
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
} from '../fixture.js';
import type { Fixture, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "References for the build": implement and review receive the filled context
// and signoff slots, and the approved option's files, with the work directory as a read root.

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

async function runWith(slots: { context?: string; signoff?: SignoffRecord }): Promise<TaskRunContext> {
  const ctx = await newRun(fx);
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  if (slots.context !== undefined) await ctx.work.write('context', slots.context);
  if (slots.signoff !== undefined) await ctx.work.write('signoff-sketches', renderSignoffSlot(slots.signoff));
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
    assert.doesNotMatch(refs.text, /### Sign-off/);
  });

  it('an approved sketch: the signoff slot as a data block, and the option\'s absolute source and picture', async () => {
    const ctx = await runWith({ context: 'C', signoff: SKETCH_SIGNOFF });
    const refs = await buildReferences(ctx);
    assert.equal(dataBlocks(refs.text, 'signoff').length, 1);
    assert.ok((dataBlocks(refs.text, 'signoff')[0] ?? '').includes('SIGNOFF-QUOTE-MARKER'));
    assert.ok(refs.text.includes('### Approved sketch: option 1 of round 2'), refs.text);
    assert.ok(refs.text.includes(`- Source: ${slotFile(ctx.work!, 'sketches/round-2/1.html')}`), refs.text);
    assert.ok(refs.text.includes(`- Picture: ${slotFile(ctx.work!, 'sketches/round-2/1.png')}`), refs.text);
    assert.match(refs.text, /design to build/);
  });

  it('a plan sign-off: the signoff block, no approved sketch section', async () => {
    const ctx = await runWith({ signoff: { subject: 'plan', by: 'U2', when: '2026-12-16T10:02:11Z', link: '', quote: 'go' } });
    const refs = await buildReferences(ctx);
    assert.equal(dataBlocks(refs.text, 'signoff').length, 1);
    assert.doesNotMatch(refs.text, /Approved sketch/);
  });
});

describe('implement and review carry the references (FACTORY_SPEC §4.5)', () => {
  it('implement: the prompt has the references and the work directory is a read root', async () => {
    const ctx = await runWith({ context: 'CTX-IMPL-MARKER', signoff: SKETCH_SIGNOFF });
    await addWorkspace(fx, ctx);
    const agents = scriptedAgents().queue('implement', okResult({ summary: 'done' }));
    ctx.agents = agents;
    assert.deepEqual(await implementStep.run(ctx), { kind: 'continue' });
    const req = agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.deepEqual(dataBlocks(req.prompt, 'context'), ['CTX-IMPL-MARKER']);
    assert.equal(dataBlocks(req.prompt, 'signoff').length, 1);
    assert.ok(req.prompt.includes('### Approved sketch: option 1 of round 2'));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(ctx.work!.path)]);
    assert.equal(normPath(req.cwd ?? ''), normPath(ctx.workspace!.path));
  });

  it('implement without references: None. and no read roots', async () => {
    const ctx = await runWith({});
    await addWorkspace(fx, ctx);
    const agents = scriptedAgents().queue('implement', okResult({ summary: 'done' }));
    ctx.agents = agents;
    await implementStep.run(ctx);
    const req = agents.calls[0]!;
    assert.equal(req.readRoots, undefined);
    assert.equal(dataBlocks(req.prompt, 'signoff').length, 0);
  });

  it('review: the prompt has the references and the work directory is a read root', async () => {
    const ctx = await runWith({ signoff: SKETCH_SIGNOFF });
    await addWorkspace(fx, ctx);
    await ctx.run.write('gates', []);
    await ctx.run.write('prove', { ran: false });
    const agents = scriptedAgents().queue('review', reviewed());
    ctx.agents = agents;
    await reviewStep.run(ctx);
    const req = agents.calls[0]!;
    assert.equal(hasPlaceholder(req.prompt), false);
    assert.equal(dataBlocks(req.prompt, 'signoff').length, 1);
    assert.ok(req.prompt.includes(`- Source: ${slotFile(ctx.work!, 'sketches/round-2/1.html')}`));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(ctx.work!.path)]);
  });
});
