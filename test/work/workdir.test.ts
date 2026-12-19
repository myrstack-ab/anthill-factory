import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  ATTACHABLE_SLOTS,
  SLOT_NAMES,
  SUSPENDED_FILE,
  clearSuspended,
  createWorkDir,
  isSlotName,
  readSuspended,
  workDirPath,
  writeSuspended,
} from '../../src/work/workdir.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

// The work directory `<home>/work/<ID>/`, its slots and attachments (ROUTE_SPEC §3) and the
// `suspended.json` helpers (ROUTE_SPEC §7).

let home: string;

beforeEach(async () => {
  home = await makeTmpDir('workdir');
});

afterEach(async () => {
  await removeTmpDir(home);
});

const workPath = (): string => join(home, 'work', 'FAC-1');

/** Writes a document outside the work directory; returns its absolute path. */
async function document(relative: string, text: string): Promise<string> {
  const file = join(home, relative);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, text, 'utf8');
  return file;
}

describe('work directory — path and slot names (ROUTE_SPEC §3)', () => {
  it('the work directory of a task is <home>/work/<ID>', () => {
    assert.equal(workDirPath(home, 'FAC-1'), workPath());
    assert.equal(createWorkDir(home, 'FAC-1').path, workPath());
  });

  it('the slots are context, spec, sketches, signoff-plan and signoff-sketches; context and spec are attachable', () => {
    assert.deepEqual([...SLOT_NAMES], ['context', 'brief', 'spec', 'sketches', 'signoff-plan', 'signoff-sketches', 'intent', 'signoff-intent']);
    assert.deepEqual([...ATTACHABLE_SLOTS], ['context', 'spec']);
    for (const name of SLOT_NAMES) assert.equal(isSlotName(name), true, name);
    for (const name of ['', 'Context', 'sketch', 'suspended', 'context.md']) assert.equal(isSlotName(name), false, name);
  });

  it('nothing is created until the first write; an empty slot is not filled and reads undefined', async () => {
    const work = createWorkDir(home, 'FAC-1');
    for (const slot of SLOT_NAMES) {
      assert.equal(await work.filled(slot), false, slot);
      assert.equal(await work.read(slot), undefined, slot);
      assert.equal(await work.location(slot), undefined, slot);
    }
    assert.equal(existsSync(workPath()), false);
  });
});

describe('work directory — a slot filled by its file (ROUTE_SPEC §3)', () => {
  it('write creates the directory and <slot>.md; the slot is filled and reads the text', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await work.write('sketches', '1. A button\n2. A link\n');
    assert.equal(await readFile(join(workPath(), 'sketches.md'), 'utf8'), '1. A button\n2. A link\n');
    assert.equal(await work.filled('sketches'), true);
    assert.equal(await work.read('sketches'), '1. A button\n2. A link\n');
    assert.equal(await work.location('sketches'), join(workPath(), 'sketches.md'));
    assert.equal(await work.filled('signoff-sketches'), false, 'the other slots stay empty');
  });

  it('a later write replaces the text', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await work.write('signoff-sketches', 'first');
    await work.write('signoff-sketches', 'second');
    assert.equal(await work.read('signoff-sketches'), 'second');
  });

  it('an empty or whitespace-only slot file does not fill the slot', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await work.write('context', '');
    assert.equal(await work.filled('context'), false);
    assert.equal(await work.read('context'), undefined);
    assert.equal(await work.location('context'), undefined);
    await work.write('context', '  \n\t\n');
    assert.equal(await work.filled('context'), false);
  });

  it('a second WorkDir over the same home reads what the first wrote: the directory persists across runs', async () => {
    await createWorkDir(home, 'FAC-1').write('signoff-sketches', 'approved');
    assert.equal(await createWorkDir(home, 'FAC-1').read('signoff-sketches'), 'approved');
    assert.equal(await createWorkDir(home, 'FAC-2').filled('signoff-sketches'), false, 'another task has its own directory');
  });
});

describe('work directory — a slot filled by an attachment (ROUTE_SPEC §3)', () => {
  it('attach with an absolute path writes <slot>.attach holding the path; the slot reads the document through it', async () => {
    const doc = await document('docs/brief.md', 'The brief. BRIEF-MARKER');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('context', doc);
    assert.equal(await readFile(join(workPath(), 'context.attach'), 'utf8'), `${doc}\n`);
    assert.equal(existsSync(join(workPath(), 'context.md')), false);
    assert.equal(await work.filled('context'), true);
    assert.equal(await work.read('context'), 'The brief. BRIEF-MARKER');
    assert.equal(await work.location('context'), doc);
  });

  it('a relative path is resolved against the factory home and stored as given', async () => {
    const doc = await document('docs/brief.md', 'Relative brief.');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('context', 'docs/brief.md');
    assert.equal(await readFile(join(workPath(), 'context.attach'), 'utf8'), 'docs/brief.md\n');
    assert.equal(await work.location('context'), resolve(home, 'docs/brief.md'));
    assert.equal(await work.location('context'), doc);
    assert.equal(await work.read('context'), 'Relative brief.');
  });

  it('an attachment whose document is gone leaves the slot empty', async () => {
    const doc = await document('docs/brief.md', 'Soon gone.');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('context', doc);
    await rm(doc);
    assert.equal(await work.filled('context'), false);
    assert.equal(await work.read('context'), undefined);
    assert.equal(await work.location('context'), undefined);
  });

  it('a second attach replaces the first', async () => {
    const first = await document('docs/one.md', 'one');
    const second = await document('docs/two.md', 'two');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('context', first);
    await work.attach('context', second);
    assert.equal(await readFile(join(workPath(), 'context.attach'), 'utf8'), `${second}\n`);
    assert.equal(await work.read('context'), 'two');
  });

  it('write refuses a slot that has an attachment and leaves it as it was', async () => {
    const doc = await document('docs/brief.md', 'Attached.');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('context', doc);
    await assert.rejects(work.write('context', 'own text'), {
      message: 'work FAC-1: slot context has an attachment; it cannot be written',
    });
    assert.equal(existsSync(join(workPath(), 'context.md')), false);
    assert.equal(await work.read('context'), 'Attached.');
  });

  it('attach refuses a slot that has its own file, also an empty one', async () => {
    const doc = await document('docs/brief.md', 'Attached.');
    for (const text of ['own context', '']) {
      const work = createWorkDir(home, 'FAC-1');
      await work.write('context', text);
      await assert.rejects(work.attach('context', doc), {
        message: `work FAC-1: slot context has its own file ${join(workPath(), 'context.md')}; it cannot also have an attachment`,
      });
      assert.equal(existsSync(join(workPath(), 'context.attach')), false, JSON.stringify(text));
      await rm(join(workPath(), 'context.md'));
    }
  });

  it('the spec slot is attachable: it reads the attached document', async () => {
    const doc = await document('docs/design.md', '# Our design\n\n## Summary\nATTACHED-SPEC-MARKER');
    const work = createWorkDir(home, 'FAC-1');
    await work.attach('spec', doc);
    assert.equal(await readFile(join(workPath(), 'spec.attach'), 'utf8'), `${doc}\n`);
    assert.equal(await work.filled('spec'), true);
    assert.equal(await work.read('spec'), '# Our design\n\n## Summary\nATTACHED-SPEC-MARKER');
    assert.equal(await work.location('spec'), doc);
  });

  for (const slot of ['brief', 'sketches', 'signoff-plan', 'signoff-sketches'] as const) {
    it(`attach refuses the slot ${slot}: it is not attachable`, async () => {
      const doc = await document('docs/brief.md', 'Attached.');
      const work = createWorkDir(home, 'FAC-1');
      await assert.rejects(work.attach(slot, doc), { message: `slot ${slot} is not attachable (attachable: context, spec)` });
      assert.equal(existsSync(join(workPath(), `${slot}.attach`)), false);
      assert.equal(await work.filled(slot), false);
    });
  }

  it('attach refuses a document that does not exist, naming the resolved path', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await assert.rejects(work.attach('context', 'docs/missing.md'), {
      message: `attachment not found: ${resolve(home, 'docs/missing.md')}`,
    });
    assert.equal(existsSync(join(workPath(), 'context.attach')), false);
  });

  it('a slot with both <slot>.md and <slot>.attach is an error when read', async () => {
    const doc = await document('docs/brief.md', 'Attached.');
    await mkdir(workPath(), { recursive: true });
    await writeFile(join(workPath(), 'context.md'), 'own', 'utf8');
    await writeFile(join(workPath(), 'context.attach'), `${doc}\n`, 'utf8');
    const work = createWorkDir(home, 'FAC-1');
    await assert.rejects(work.location('context'), /slot context has both context\.md and context\.attach/);
    await assert.rejects(work.read('context'));
    await assert.rejects(work.filled('context'));
  });
});

describe('work directory — discard', () => {
  it('renames <slot>.md to <slot>.previous.md and empties the slot', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await work.write('spec', 'the spec');
    assert.equal(await work.discard('spec'), true);
    assert.equal(await work.filled('spec'), false);
    assert.equal(existsSync(join(workPath(), 'spec.md')), false);
    assert.equal(await readFile(join(workPath(), 'spec.previous.md'), 'utf8'), 'the spec');
  });

  it('keeps one generation: a second discard replaces the previous file', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await work.write('spec', 'one');
    await work.discard('spec');
    await work.write('spec', 'two');
    await work.discard('spec');
    assert.equal(await readFile(join(workPath(), 'spec.previous.md'), 'utf8'), 'two');
  });

  it('an empty slot: nothing to set aside', async () => {
    const work = createWorkDir(home, 'FAC-1');
    assert.equal(await work.discard('spec'), false);
    assert.equal(existsSync(join(workPath(), 'spec.previous.md')), false);
  });

  it('an attachment stays', async () => {
    const work = createWorkDir(home, 'FAC-1');
    const doc = await document('docs/spec.md', 'attached');
    await work.attach('spec', doc);
    assert.equal(await work.discard('spec'), false);
    assert.equal(await work.read('spec'), 'attached');
  });
});

describe('work directory — suspended.json (ROUTE_SPEC §7)', () => {
  it('readSuspended is undefined while there is none', async () => {
    assert.equal(SUSPENDED_FILE, 'suspended.json');
    assert.equal(await readSuspended(createWorkDir(home, 'FAC-1')), undefined);
  });

  it('writeSuspended creates the directory and writes JSON that readSuspended reads back', async () => {
    const work = createWorkDir(home, 'FAC-1');
    const suspended = { step: 'sign-off', waitingFor: 'a pick among the options', postedAt: '1734251100.000100', round: 2 };
    await writeSuspended(work, suspended);
    assert.deepEqual(JSON.parse(await readFile(join(workPath(), 'suspended.json'), 'utf8')), suspended);
    assert.deepEqual(await readSuspended(work), suspended);
  });

  it('postedAt and round are optional', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await writeSuspended(work, { step: 'sketch', waitingFor: 'approval' });
    assert.deepEqual(await readSuspended(work), { step: 'sketch', waitingFor: 'approval' });
  });

  it('clearSuspended deletes it, and does nothing when there is none', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await clearSuspended(work);
    await writeSuspended(work, { step: 'sign-off', waitingFor: 'approval' });
    await clearSuspended(work);
    assert.equal(existsSync(join(workPath(), 'suspended.json')), false);
    assert.equal(await readSuspended(work), undefined);
  });

  it('suspended.json is not a slot: it neither fills nor empties one', async () => {
    const work = createWorkDir(home, 'FAC-1');
    await writeSuspended(work, { step: 'sign-off', waitingFor: 'approval' });
    for (const slot of SLOT_NAMES) assert.equal(await work.filled(slot), false, slot);
  });
});
