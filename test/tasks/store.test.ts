import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createTaskStore,
  parseCriterion,
  parseTask,
  renderCriterion,
  renderTask,
} from '../../src/tasks/store.js';
import type { NewTask } from '../../src/tasks/store.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const SOURCE = 'slack:C0123ABCD/1734251000.001200/1734251033.004500';

const SECTIONS = ['## Description', '## Acceptance', '## Evidence', '## Log'];

/** The task file of spec §5, verbatim. */
const SPEC_SAMPLE = `---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: triaged
auto: yes
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
What was asked, in the requester's terms, with the relevant quotes.

## Acceptance
1. [test] Visiting /projects with no projects shows a "Create project" button.
2. [human] The button matches the primary button style used elsewhere.

## Evidence
https://github.com/owner/repo/pull/34 — runs/FAC-12/1/report.md

## Log
- 2026-12-15T10:02:11Z filed by extract
- 2026-12-15T10:02:40Z judge: auto yes
`;

function newTask(overrides: Partial<NewTask> = {}): NewTask {
  return {
    title: 'Empty state on the projects page has no call to action',
    type: 'tweak',
    project: 'spark',
    source: SOURCE,
    description: 'What was asked, in the requester\'s terms, with the relevant quotes.',
    ...overrides,
  };
}

const sectionHeadings = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.startsWith('## '));

const linesOf = (text: string): string[] => text.split(/\r?\n/);

/** The lines of one `## ` section, without the heading and surrounding blank lines. */
function sectionBody(text: string, heading: string): string {
  const lines = linesOf(text);
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `section ${heading} is present`);
  let end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  if (end === -1) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

let home: string;

beforeEach(async () => {
  home = await makeTmpDir('tasks');
});

afterEach(async () => {
  await removeTmpDir(home);
});

const taskFile = (id: string): Promise<string> => readFile(join(home, 'tasks', `${id}.md`), 'utf8');

describe('task store — create, read, update (spec §5, §6)', () => {
  it('create writes tasks/<ID>.md with status new and no auto, and read returns the same task', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());

    assert.equal(created.id, 'FAC-1');
    assert.equal(created.title, 'Empty state on the projects page has no call to action');
    assert.equal(created.type, 'tweak');
    assert.equal(created.status, 'new');
    assert.equal(created.auto, undefined);
    assert.equal(created.project, 'spark');
    assert.equal(created.source, SOURCE);
    assert.equal(created.description, 'What was asked, in the requester\'s terms, with the relevant quotes.');
    assert.deepEqual(created.acceptance, []);
    assert.equal(created.evidence, '');

    const text = await taskFile('FAC-1');
    assert.ok(text.startsWith('---\n') || text.startsWith('---\r\n'), 'the file opens with frontmatter');
    assert.match(text, /^id: FAC-1$/m);
    assert.match(text, /^type: tweak$/m);
    assert.match(text, /^status: new$/m);
    assert.match(text, /^project: spark$/m);
    assert.doesNotMatch(text, /^auto:/m, 'auto is absent until judge has run');

    assert.deepEqual(await store.read('FAC-1'), created);
  });

  it('a multi-line description round-trips', async () => {
    const store = createTaskStore(home, 'FAC');
    const description = 'First paragraph.\n\n> "the page looks dead" — requester\n\nSecond paragraph: with a colon.';
    const created = await store.create(newTask({ description }));
    const read = await store.read(created.id);
    assert.equal(read.description, description);
    assert.deepEqual(sectionHeadings(await taskFile(created.id)), SECTIONS);
  });

  it('a title with YAML-significant characters round-trips', async () => {
    const store = createTaskStore(home, 'FAC');
    const title = 'Fix: "Save" button #3 does nothing [urgent]';
    const created = await store.create(newTask({ title }));
    assert.equal((await store.read(created.id)).title, title);
  });

  it('update changes the given fields, persists them and leaves the rest', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());

    const updated = await store.update(created.id, { status: 'triaged', auto: true });
    assert.equal(updated.status, 'triaged');
    assert.equal(updated.auto, true);
    assert.equal(updated.title, created.title);
    assert.equal(updated.source, created.source);
    assert.equal(updated.description, created.description);

    const text = await taskFile(created.id);
    assert.match(text, /^status: triaged$/m);
    assert.match(text, /^auto: yes$/m);
    assert.deepEqual(await store.read(created.id), updated);
  });

  it('auto false is written as `auto: no` and read back as false', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.update(created.id, { auto: false });
    assert.match(await taskFile(created.id), /^auto: no$/m);
    assert.equal((await store.read(created.id)).auto, false);
  });

  it('unsupervised is written as `unsupervised: yes` and read back as true; absent stays undefined', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    assert.equal((await store.read(created.id)).unsupervised, undefined);
    assert.doesNotMatch(await taskFile(created.id), /unsupervised/);
    await store.update(created.id, { unsupervised: true });
    assert.match(await taskFile(created.id), /^unsupervised: yes$/m);
    assert.equal((await store.read(created.id)).unsupervised, true);
  });

  it('every status of the closed set round-trips', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    for (const status of ['new', 'triaged', 'in-progress', 'validation', 'done', 'blocked', 'discarded'] as const) {
      await store.update(created.id, { status });
      assert.equal((await store.read(created.id)).status, status);
    }
  });

  it('read of an id that has no file rejects', async () => {
    const store = createTaskStore(home, 'FAC');
    await assert.rejects(store.read('FAC-99'));
  });
});

describe('task store — id allocation from tasks/sequence (spec §5, §6)', () => {
  it('allocates sequential ids and keeps the highest number in tasks/sequence', async () => {
    const store = createTaskStore(home, 'FAC');
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push((await store.create(newTask({ source: `slack:C1/1.0/${i}.0` }))).id);
    }
    assert.deepEqual(ids, ['FAC-1', 'FAC-2', 'FAC-3']);
    assert.equal((await readFile(join(home, 'tasks', 'sequence'), 'utf8')).trim(), '3');
  });

  it('takes the id prefix from the configured task prefix', async () => {
    const store = createTaskStore(home, 'XY');
    const created = await store.create(newTask());
    assert.equal(created.id, 'XY-1');
    assert.match(await readFile(join(home, 'tasks', 'XY-1.md'), 'utf8'), /^id: XY-1$/m);
  });

  it('continues from an existing tasks/sequence', async () => {
    await mkdir(join(home, 'tasks'), { recursive: true });
    await writeFile(join(home, 'tasks', 'sequence'), '41\n', 'utf8');
    const store = createTaskStore(home, 'FAC');
    assert.equal((await store.create(newTask())).id, 'FAC-42');
    assert.equal((await readFile(join(home, 'tasks', 'sequence'), 'utf8')).trim(), '42');
  });

  it('a second store over the same home continues the sequence', async () => {
    await createTaskStore(home, 'FAC').create(newTask());
    const second = await createTaskStore(home, 'FAC').create(newTask({ source: 'slack:C1/1.0/2.0' }));
    assert.equal(second.id, 'FAC-2');
  });

  it('never reuses the number of a removed task', async () => {
    const store = createTaskStore(home, 'FAC');
    await store.create(newTask());
    const second = await store.create(newTask({ source: 'slack:C1/1.0/2.0' }));
    await rm(join(home, 'tasks', `${second.id}.md`));
    assert.equal((await store.create(newTask({ source: 'slack:C1/1.0/3.0' }))).id, 'FAC-3');
  });
});

describe('task store — find by source (spec §3, §5)', () => {
  it('returns the task filed for a source, and undefined when none has it', async () => {
    const store = createTaskStore(home, 'FAC');
    await store.create(newTask({ source: 'slack:C1/100.1/100.1' }));
    const wanted = await store.create(newTask({ source: 'slack:C1/100.1/200.2', title: 'Second request' }));
    await store.create(newTask({ source: 'slack:C1/100.1/300.3' }));

    const found = await store.findBySource('slack:C1/100.1/200.2');
    assert.ok(found);
    assert.equal(found.id, wanted.id);
    assert.equal(found.title, 'Second request');

    assert.equal(await store.findBySource('slack:C1/100.1/999.9'), undefined);
  });

  it('returns undefined in an empty home', async () => {
    const store = createTaskStore(home, 'FAC');
    assert.equal(await store.findBySource(SOURCE), undefined);
  });
});

describe('task store — listByThread (FACTORY_SPEC §3, §4.2 extract)', () => {
  it('returns the tasks filed from one thread of one channel, in id-number order', async () => {
    const store = createTaskStore(home, 'FAC');
    const ids: string[] = [];
    for (let i = 1; i <= 11; i += 1) {
      // Tasks 2, 5 and 8 come from other threads or channels.
      const source = i === 2 ? 'slack:C1/999.9/999.9' : i === 5 ? 'slack:C2/100.1/500.5' : i === 8 ? 'slack:C1/100.10/800.8' : `slack:C1/100.1/${i}00.${i}`;
      const task = await store.create(newTask({ source }));
      if (![2, 5, 8].includes(i)) ids.push(task.id);
    }
    const found = await store.listByThread({ channel: 'C1', threadTs: '100.1' });
    assert.deepEqual(found.map((t) => t.id), ids);
    assert.deepEqual(ids.slice(-2), ['FAC-10', 'FAC-11']);
  });

  it('an unknown thread has no tasks', async () => {
    const store = createTaskStore(home, 'FAC');
    await store.create(newTask({ source: 'slack:C1/100.1/100.1' }));
    assert.deepEqual(await store.listByThread({ channel: 'C1', threadTs: '1.0' }), []);
  });
});

describe('task store — acceptance lines `<n>. [<method>] <text>` (spec §5, §7.1)', () => {
  it('renders a criterion in the spec form', () => {
    assert.equal(
      renderCriterion({ n: 1, method: 'test', text: 'Visiting /projects with no projects shows a "Create project" button.' }),
      '1. [test] Visiting /projects with no projects shows a "Create project" button.',
    );
    assert.equal(renderCriterion({ n: 12, method: 'inspect', text: 'The label reads Save.' }), '12. [inspect] The label reads Save.');
  });

  it('parses a criterion line of each method', () => {
    assert.deepEqual(parseCriterion('1. [test] Shows a "Create project" button.'), {
      n: 1,
      method: 'test',
      text: 'Shows a "Create project" button.',
    });
    assert.deepEqual(parseCriterion('2. [inspect] The label reads Save.'), {
      n: 2,
      method: 'inspect',
      text: 'The label reads Save.',
    });
    assert.deepEqual(parseCriterion('3. [human] The button matches the primary button style used elsewhere.'), {
      n: 3,
      method: 'human',
      text: 'The button matches the primary button style used elsewhere.',
    });
  });

  it('render and parse are inverse', () => {
    const criterion = { n: 7, method: 'inspect' as const, text: 'Text with [brackets] and 3. numbers: fine.' };
    assert.deepEqual(parseCriterion(renderCriterion(criterion)), criterion);
  });

  it('does not parse a line of another form or with a method outside the closed set', () => {
    assert.equal(parseCriterion('Visiting /projects shows a button.'), undefined);
    assert.equal(parseCriterion('1. Visiting /projects shows a button.'), undefined);
    assert.equal(parseCriterion('- [test] Visiting /projects shows a button.'), undefined);
    assert.equal(parseCriterion('1. [guess] Visiting /projects shows a button.'), undefined);
  });

  it('setAcceptance writes numbered lines under Acceptance and read returns the criteria', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.setAcceptance(created.id, [
      { method: 'test', text: 'Visiting /projects with no projects shows a "Create project" button.' },
      { method: 'human', text: 'The button matches the primary button style used elsewhere.' },
    ]);

    const text = await taskFile(created.id);
    assert.equal(
      sectionBody(text, '## Acceptance'),
      [
        '1. [test] Visiting /projects with no projects shows a "Create project" button.',
        '2. [human] The button matches the primary button style used elsewhere.',
      ].join('\n'),
    );

    assert.deepEqual((await store.read(created.id)).acceptance, [
      { n: 1, method: 'test', text: 'Visiting /projects with no projects shows a "Create project" button.' },
      { n: 2, method: 'human', text: 'The button matches the primary button style used elsewhere.' },
    ]);
  });

  it('setAcceptance replaces the previous criteria', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.setAcceptance(created.id, [
      { method: 'test', text: 'one' },
      { method: 'test', text: 'two' },
    ]);
    await store.setAcceptance(created.id, [{ method: 'inspect', text: 'only' }]);
    assert.deepEqual((await store.read(created.id)).acceptance, [{ n: 1, method: 'inspect', text: 'only' }]);
  });
});

describe('task store — Evidence (spec §5)', () => {
  it('setEvidence writes the Evidence section and read returns it', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    const evidence = 'https://github.com/owner/repo/pull/34 — runs/FAC-1/1/report.md';
    await store.setEvidence(created.id, evidence);

    assert.equal(sectionBody(await taskFile(created.id), '## Evidence'), evidence);
    assert.equal((await store.read(created.id)).evidence, evidence);
  });
});

describe('task store — log lines (spec §5)', () => {
  it('appendLog adds `- <UTC timestamp> <text>` lines to the Log section in order', async () => {
    let clock = new Date('2026-12-15T10:00:00Z');
    const store = createTaskStore(home, 'FAC', () => clock);
    const created = await store.create(newTask());
    // Only the lines appended here are checked, whatever the store logged on create.
    const before = (await store.read(created.id)).log.length;

    clock = new Date('2026-12-15T10:02:11Z');
    await store.appendLog(created.id, 'filed by extract');
    clock = new Date('2026-12-15T10:02:40Z');
    await store.appendLog(created.id, 'judge: auto yes');

    const logLines = sectionBody(await taskFile(created.id), '## Log').split('\n');
    assert.deepEqual(logLines.slice(before), [
      '- 2026-12-15T10:02:11Z filed by extract',
      '- 2026-12-15T10:02:40Z judge: auto yes',
    ]);

    const log = (await store.read(created.id)).log;
    assert.equal(log.length, before + 2);
    assert.match(log[before]!, /filed by extract$/);
    assert.match(log[before + 1]!, /judge: auto yes$/);
  });

  it('a fixed clock yields the spec example line', async () => {
    const store = createTaskStore(home, 'FAC', () => new Date('2026-12-15T10:02:11Z'));
    const created = await store.create(newTask());
    await store.appendLog(created.id, 'filed by extract');
    assert.ok(linesOf(await taskFile(created.id)).includes('- 2026-12-15T10:02:11Z filed by extract'));
  });

  it('log lines survive later updates to other parts of the task', async () => {
    const store = createTaskStore(home, 'FAC', () => new Date('2026-12-15T10:02:11Z'));
    const created = await store.create(newTask());
    await store.appendLog(created.id, 'run aborted at gates: size');
    await store.update(created.id, { status: 'blocked' });
    await store.setEvidence(created.id, 'none');
    const read = await store.read(created.id);
    assert.equal(read.status, 'blocked');
    assert.ok(read.log.some((entry) => entry.endsWith('run aborted at gates: size')));
  });
});

describe('task file — exactly four sections in order (spec §5)', () => {
  it('a new task file has Description, Acceptance, Evidence, Log and no other section', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    assert.deepEqual(sectionHeadings(await taskFile(created.id)), SECTIONS);
  });

  it('a fully populated task file has the same four sections in the same order', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.update(created.id, { status: 'validation', auto: true });
    await store.setAcceptance(created.id, [
      { method: 'test', text: 'a' },
      { method: 'human', text: 'b' },
    ]);
    await store.setEvidence(created.id, 'https://github.com/owner/repo/pull/34');
    await store.appendLog(created.id, 'filed by extract');
    await store.appendLog(created.id, 'judge: auto yes');

    const text = await taskFile(created.id);
    assert.deepEqual(sectionHeadings(text), SECTIONS);
    assert.equal(sectionBody(text, '## Description'), created.description);
  });

  it('parses the spec sample file', () => {
    const task = parseTask(SPEC_SAMPLE);
    assert.equal(task.id, 'FAC-12');
    assert.equal(task.title, 'Empty state on the projects page has no call to action');
    assert.equal(task.type, 'tweak');
    assert.equal(task.status, 'triaged');
    assert.equal(task.auto, true);
    assert.equal(task.project, 'spark');
    assert.equal(task.source, SOURCE);
    assert.equal(task.description, 'What was asked, in the requester\'s terms, with the relevant quotes.');
    assert.deepEqual(task.acceptance, [
      { n: 1, method: 'test', text: 'Visiting /projects with no projects shows a "Create project" button.' },
      { n: 2, method: 'human', text: 'The button matches the primary button style used elsewhere.' },
    ]);
    assert.equal(task.evidence, 'https://github.com/owner/repo/pull/34 — runs/FAC-12/1/report.md');
    assert.equal(task.log.length, 2);
    assert.match(task.log[0]!, /2026-12-15T10:02:11Z filed by extract$/);
    assert.match(task.log[1]!, /2026-12-15T10:02:40Z judge: auto yes$/);
  });

  it('rendering the parsed spec sample keeps its content and its four sections', () => {
    const task = parseTask(SPEC_SAMPLE);
    const rendered = renderTask(task);
    assert.deepEqual(sectionHeadings(rendered), SECTIONS);
    assert.deepEqual(parseTask(rendered), task);
    for (const line of [
      'id: FAC-12',
      'auto: yes',
      '1. [test] Visiting /projects with no projects shows a "Create project" button.',
      '2. [human] The button matches the primary button style used elsewhere.',
      '- 2026-12-15T10:02:11Z filed by extract',
      '- 2026-12-15T10:02:40Z judge: auto yes',
    ]) {
      assert.ok(linesOf(rendered).includes(line), `rendered file has the line: ${line}`);
    }
  });

  it('rejects a file with a type or status outside the closed sets', () => {
    assert.throws(() => parseTask(SPEC_SAMPLE.replace('type: tweak', 'type: chore')));
    assert.throws(() => parseTask(SPEC_SAMPLE.replace('status: triaged', 'status: wontfix')));
  });
});

describe('task status waiting (ROUTE_SPEC §7)', () => {
  it('waiting is a status of the closed set and round-trips', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.update(created.id, { status: 'waiting' });
    assert.match(await taskFile(created.id), /^status: waiting$/m);
    assert.equal((await store.read(created.id)).status, 'waiting');
  });
});

describe('task plan fields sketch and signoff (ROUTE_SPEC §2)', () => {
  it('are absent on a new task and in its file: undecided until judge has run', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    assert.equal(created.sketch, undefined);
    assert.equal(created.signoff, undefined);
    assert.equal(created.plan, undefined);
    const text = await taskFile(created.id);
    assert.doesNotMatch(text, /^sketch:/m);
    assert.doesNotMatch(text, /^signoff:/m);
  });

  it('update writes `sketch: <plan>` and `signoff: yes|no` after auto and before project; read returns them', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    const updated = await store.update(created.id, { auto: true, sketch: 'options', signoff: true });
    assert.equal(updated.sketch, 'options');
    assert.equal(updated.signoff, true);
    const keys = linesOf(await taskFile(created.id))
      .map((line) => /^([a-z-]+):/.exec(line)?.[1])
      .filter((key): key is string => key !== undefined);
    assert.deepEqual(keys, ['id', 'title', 'type', 'status', 'auto', 'sketch', 'signoff', 'project', 'source']);
    const text = await taskFile(created.id);
    assert.match(text, /^sketch: options$/m);
    assert.match(text, /^signoff: yes$/m);
    assert.deepEqual(await store.read(created.id), updated);
  });

  it('signoff false is written as `signoff: no` and read back as false', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.update(created.id, { signoff: false });
    assert.match(await taskFile(created.id), /^signoff: no$/m);
    assert.equal((await store.read(created.id)).signoff, false);
  });

  it('every sketch value round-trips', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    for (const sketch of ['none', 'single', 'options'] as const) {
      await store.update(created.id, { sketch });
      assert.match(await taskFile(created.id), new RegExp(`^sketch: ${sketch}$`, 'm'));
      assert.equal((await store.read(created.id)).sketch, sketch);
    }
  });

  it('an update that leaves the plan fields out keeps them', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    await store.update(created.id, { sketch: 'single', signoff: true });
    await store.update(created.id, { status: 'waiting' });
    const read = await store.read(created.id);
    assert.equal(read.sketch, 'single');
    assert.equal(read.signoff, true);
  });

  it('rejects a file with a sketch or signoff value outside the closed sets', () => {
    const withPlan = SPEC_SAMPLE.replace('auto: yes\n', 'auto: yes\nsketch: options\nsignoff: yes\n');
    assert.equal(parseTask(withPlan).sketch, 'options');
    assert.throws(() => parseTask(withPlan.replace('sketch: options', 'sketch: many')));
    assert.throws(() => parseTask(withPlan.replace('signoff: yes', 'signoff: maybe')));
  });
});

describe('task file — the optional ## Plan section (ROUTE_SPEC §2)', () => {
  /** A task file with plan fields and a Plan section, in the form the store writes it. */
  const PLAN_SAMPLE = `---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: waiting
auto: yes
sketch: options
signoff: yes
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
What was asked, in the requester's terms, with the relevant quotes.

## Plan
- 2026-12-16 sketch: options, signoff: yes — visible UI change; the request does not say how the empty state should look.
- 2026-12-17 sketch: single — a person settled the design in the thread.

## Acceptance
1. [test] Visiting /projects with no projects shows a "Create project" button.
2. [human] The button matches the primary button style used elsewhere.

## Evidence

## Log
- 2026-12-16T10:02:11Z filed by extract
`;

  it('parses the plan fields and the Plan entries without their leading "- "', () => {
    const task = parseTask(PLAN_SAMPLE);
    assert.equal(task.status, 'waiting');
    assert.equal(task.sketch, 'options');
    assert.equal(task.signoff, true);
    assert.deepEqual(task.plan, [
      '2026-12-16 sketch: options, signoff: yes — visible UI change; the request does not say how the empty state should look.',
      '2026-12-17 sketch: single — a person settled the design in the thread.',
    ]);
    assert.equal(task.description, 'What was asked, in the requester\'s terms, with the relevant quotes.');
    assert.equal(task.acceptance.length, 2, 'the Plan section does not run into Acceptance');
    assert.equal(task.log.length, 1);
  });

  it('round-trips: rendering the parsed file gives the file back, Plan between Description and Acceptance', () => {
    const rendered = renderTask(parseTask(PLAN_SAMPLE));
    assert.equal(rendered, PLAN_SAMPLE);
    assert.deepEqual(sectionHeadings(rendered), ['## Description', '## Plan', '## Acceptance', '## Evidence', '## Log']);
  });

  it('a file without a Plan section parses with no plan, and renders without the section', () => {
    const task = parseTask(SPEC_SAMPLE);
    assert.equal(task.plan, undefined);
    assert.equal(task.sketch, undefined);
    assert.equal(task.signoff, undefined);
    assert.deepEqual(sectionHeadings(renderTask(task)), SECTIONS);
  });

  it('an empty Plan section parses as no plan and is not rendered', () => {
    const empty = SPEC_SAMPLE.replace('## Acceptance', '## Plan\n\n## Acceptance');
    const task = parseTask(empty);
    assert.equal(task.plan, undefined);
    assert.deepEqual(sectionHeadings(renderTask(task)), SECTIONS);
  });
});

describe('task store — appendPlan (ROUTE_SPEC §2)', () => {
  it('appends `- <UTC date> <text>` to the Plan section, creating it between Description and Acceptance', async () => {
    const store = createTaskStore(home, 'FAC', () => new Date('2026-12-16T23:30:00Z'));
    const created = await store.create(newTask());
    const updated = await store.appendPlan(created.id, 'sketch: options, signoff: yes — visible UI change.');

    const text = await taskFile(created.id);
    assert.deepEqual(sectionHeadings(text), ['## Description', '## Plan', '## Acceptance', '## Evidence', '## Log']);
    assert.equal(sectionBody(text, '## Plan'), '- 2026-12-16 sketch: options, signoff: yes — visible UI change.');
    assert.deepEqual(updated.plan, ['2026-12-16 sketch: options, signoff: yes — visible UI change.']);
    assert.deepEqual(await store.read(created.id), updated);
  });

  it('the date is the UTC date of the clock', async () => {
    // 00:30 in UTC+2 on the 17th is still the 16th in UTC.
    const store = createTaskStore(home, 'FAC', () => new Date('2026-12-17T00:30:00+02:00'));
    const created = await store.create(newTask());
    assert.deepEqual((await store.appendPlan(created.id, 'sketch: none')).plan, ['2026-12-16 sketch: none']);
  });

  it('entries keep their order; a multi-line text becomes one line', async () => {
    let clock = new Date('2026-12-16T10:00:00Z');
    const store = createTaskStore(home, 'FAC', () => clock);
    const created = await store.create(newTask());
    await store.appendPlan(created.id, 'sketch: options, signoff: yes —\nthe request leaves\n  the design open.');
    clock = new Date('2026-12-18T10:00:00Z');
    await store.appendPlan(created.id, 'sketch: none, signoff: no — routine.');

    const plan = (await store.read(created.id)).plan ?? [];
    assert.equal(plan.length, 2);
    assert.equal(plan[1], '2026-12-18 sketch: none, signoff: no — routine.');
    assert.ok(plan[0]!.startsWith('2026-12-16 sketch: options, signoff: yes —'), plan[0]);
    assert.ok(!plan[0]!.includes('\n'), plan[0]);
    assert.match(plan[0]!, /the request leaves\s+the design open\.$/);
    assert.equal(sectionBody(await taskFile(created.id), '## Plan').split('\n').length, 2);
  });

  it('the Plan survives later changes to the rest of the task', async () => {
    const store = createTaskStore(home, 'FAC', () => new Date('2026-12-16T10:00:00Z'));
    const created = await store.create(newTask());
    await store.appendPlan(created.id, 'sketch: single, signoff: yes — design settled.');
    await store.update(created.id, { status: 'waiting', sketch: 'single', signoff: true });
    await store.setAcceptance(created.id, [{ method: 'test', text: 'a' }]);
    await store.setEvidence(created.id, 'none');
    await store.appendLog(created.id, 'judge: auto yes');
    const read = await store.read(created.id);
    assert.deepEqual(read.plan, ['2026-12-16 sketch: single, signoff: yes — design settled.']);
    assert.equal(read.acceptance.length, 1);
    assert.equal(renderTask(parseTask(await taskFile(created.id))), await taskFile(created.id), 'the store-written file round-trips');
  });

  it('appendPlan of an id that has no file rejects', async () => {
    const store = createTaskStore(home, 'FAC');
    await assert.rejects(store.appendPlan('FAC-99', 'sketch: none'));
  });
});

describe('task store — after (FAC-30)', () => {
  it('after round-trips; a file without it loads unchanged', async () => {
    const store = createTaskStore(home, 'FAC');
    const first = await store.create(newTask());
    assert.equal(first.after, undefined);
    assert.ok(!(await taskFile('FAC-1')).includes('after:'));
    const second = await store.create({ ...newTask(), after: ['FAC-1'] });
    assert.ok((await taskFile('FAC-2')).includes('after:\n  - FAC-1'));
    assert.deepEqual((await store.read(second.id)).after, ['FAC-1']);
    assert.deepEqual((await store.update(second.id, { status: 'blocked' })).after, ['FAC-1']);
  });
});

describe('issue (FAC-35)', () => {
  it('round-trips through create and read, and a file without it parses', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask({ issue: 'owner/repo#7' }));
    assert.equal(created.issue, 'owner/repo#7');
    assert.match(await taskFile('FAC-1'), /^issue: owner\/repo#7$/m);
    assert.equal((await store.read('FAC-1')).issue, 'owner/repo#7');
    assert.equal((await store.update('FAC-1', { status: 'blocked' })).issue, 'owner/repo#7');

    const plain = await store.create(newTask());
    assert.equal(plain.issue, undefined);
    assert.doesNotMatch(await taskFile('FAC-2'), /^issue:/m);
    assert.equal(parseTask(SPEC_SAMPLE).issue, undefined);
  });
});

describe('task plan field ideation (FAC-39)', () => {
  it('is absent until decided; yes and no round-trip after signoff', async () => {
    const store = createTaskStore(home, 'FAC');
    const created = await store.create(newTask());
    assert.equal(created.ideation, undefined);
    assert.doesNotMatch(await taskFile(created.id), /^ideation:/m);
    const yes = await store.update(created.id, { auto: true, signoff: true, ideation: true });
    assert.match(await taskFile(created.id), /^signoff: yes\nideation: yes$/m);
    assert.equal((await store.read(created.id)).ideation, true);
    assert.deepEqual(await store.read(created.id), yes);
    await store.update(created.id, { ideation: false });
    assert.match(await taskFile(created.id), /^ideation: no$/m);
    assert.equal((await store.read(created.id)).ideation, false);
  });
});
