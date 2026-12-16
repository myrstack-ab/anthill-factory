import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createThreadPipeline } from '../../src/pipeline/thread.js';
import type { ThreadRunResult } from '../../src/pipeline/thread.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { ExistingTask } from '../../src/steps/extract.js';
import { specHeading } from '../../src/steps/references.js';
import { approvedSketchCriterion, parseSignoffSlot, parseSpecSlot } from '../../src/work/slots.js';
import { createWorkDir, readSuspended } from '../../src/work/workdir.js';
import type { Suspended } from '../../src/work/workdir.js';
import {
  appendThread,
  dataBlocks,
  defaultThread,
  extracted,
  GOOD_CHANGE,
  implementing,
  judgedRoute,
  logTexts,
  makeFixture,
  normPath,
  okResult,
  PASSING_REVIEW,
  pipelineDeps,
  planned,
  recordingChannel,
  request,
  reviewed,
  ROUTE_REASON,
  scriptedAgents,
  SPEC_SUMMARY,
  THREAD,
  TS1,
  tsPlus,
  writeThread,
} from '../fixture.js';
import type { AnyAgentRequest, AnyAgentResult, Fixture, RecordingChannel, ScriptedAgents } from '../fixture.js';

// FACTORY_SPEC §4.5, §3, §4.1: one significant UI task through the whole route with fake agents.
// The first mention files it; judge decides `sketch: options`; plan writes the spec and decides
// `signoff: yes`; plan-sign-off posts the plan and suspends. A second mention answers "go":
// extract files nothing new, the task resumes at plan-sign-off, which approves; sketch makes two
// md options; sketch-sign-off posts them and suspends. A third mention answers "option 2": extract
// files nothing new, sketch-sign-off approves, and the build runs to the (dry-run) pull request.

const SIGNOFF_YES_REASON = 'A new greeting concept users will see. SIGNOFF-YES-MARKER-6d0b';
/** The date a Plan entry starts with (FACTORY_SPEC §4.5: `<YYYY-MM-DD> <text>`). */
const DATED = /^\d{4}-\d{2}-\d{2} /;

let fx: Fixture;
let agents: ScriptedAgents;
let channel: RecordingChannel;
let first: ThreadRunResult;
let second: ThreadRunResult;
let third: ThreadRunResult;
let planPostedAt: string;
let sketchPostedAt: string;
let goTs: string;
let optionTs: string;
let suspendedAfterFirst: Suspended | undefined;
let suspendedAfterSecond: Suspended | undefined;
/** How many messages the factory sent by the end of the first and the second thread run. */
let sentAfterFirst: number;
let sentAfterSecond: number;

/** The fake sketch agent: two md options in its round directory. */
async function sketchTwo(req: AnyAgentRequest): Promise<AnyAgentResult> {
  const cwd = req.cwd ?? '';
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, '1.md'), '```\nHello, world!\n```\n', 'utf8');
  await writeFile(join(cwd, '2.md'), '```\nHello, whole world!\n```\n', 'utf8');
  return okResult({
    options: [
      { n: 1, file: '1.md', title: 'Short greeting', summary: 'Says hello to the world.' },
      { n: 2, file: '2.md', title: 'Long greeting', summary: 'Says hello to the whole world.' },
    ],
  });
}

const work = (): ReturnType<typeof createWorkDir> => createWorkDir(fx.home, 'FAC-1');

before(async () => {
  fx = await makeFixture('route-e2e');
  await writeThread(fx, defaultThread());
  agents = scriptedAgents()
    .queue('extract', extracted(request(TS1)))
    .queue('judge', judgedRoute({ sketch: 'options' }))
    .queue('plan', planned({ needed: true, reason: SIGNOFF_YES_REASON }));
  channel = recordingChannel(fx.channel);
  const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents), channel });

  // ---- mention 1: filed, judged, planned; the plan is posted ----
  first = await pipeline.run(THREAD);
  suspendedAfterFirst = await readSuspended(work());
  sentAfterFirst = channel.sent.length;
  const planSubject = channel.sent.find((s) => s.text.includes('plan for'));
  assert.ok(planSubject, 'the plan was posted');
  planPostedAt = planSubject.ts;

  // ---- mention 2: "go" ----
  // 1 µs after the plan message: the console channel's ts come from the clock, so every later
  // post (the sketches) is after this answer, and sketch-sign-off does not see it.
  goTs = tsPlus(planPostedAt, 0.000001);
  await appendThread(fx, { ts: goTs, user: 'U1', text: '<@U0FACTORY> go' });
  agents
    .queue('extract', extracted())
    .queue('sign-off', okResult({ decision: 'approve', by: 'U1', quote: 'go' }))
    .queue('sketch', sketchTwo);
  second = await pipeline.run(THREAD, { runTs: goTs });
  suspendedAfterSecond = await readSuspended(work());
  sentAfterSecond = channel.sent.length;
  const sketchSubject = channel.sent.slice(sentAfterFirst).find((s) => s.text.includes('sketches for'));
  assert.ok(sketchSubject, 'the sketches were posted');
  sketchPostedAt = sketchSubject.ts;

  // ---- mention 3: "option 2" ----
  optionTs = tsPlus(sketchPostedAt, 0.000001);
  await appendThread(fx, { ts: optionTs, user: 'U1', text: '<@U0FACTORY> option 2' });
  agents
    .queue('extract', extracted())
    .queue('sign-off', okResult({ decision: 'approve', option: 2, by: 'U1', quote: 'option 2' }))
    .queue('implement', implementing(GOOD_CHANGE))
    .queue('review', reviewed({ criteria: [...PASSING_REVIEW.criteria, { n: 3, verdict: 'cannot-tell', evidence: '', manualSteps: 'Compare with option 2.' }] }));
  third = await pipeline.run(THREAD, { runTs: optionTs });
});

after(async () => {
  await fx.cleanup();
});

async function timeline(runDir: string | undefined): Promise<string[]> {
  return (await (await openRunDir(runDir ?? '')).timeline()).map((e) => `${e.step}:${e.result.kind}`);
}

describe('route end to end — mention 1: filed, judged, planned, waiting for the plan sign-off', () => {
  it('files FAC-1; its run ends suspended at plan-sign-off and the task is waiting', () => {
    assert.deepEqual(first.filed, ['FAC-1']);
    const run = first.tasks[0]!;
    assert.deepEqual(run.ending, { kind: 'suspended', step: 'plan-sign-off', reason: 'sign-off of plan round 1' });
    assert.equal(run.status, 'waiting');
    assert.equal(run.harnessError, false);
  });

  it('the timeline is judge, plan, plan-sign-off', async () => {
    assert.deepEqual(await timeline(first.tasks[0]!.runDir), ['judge:continue', 'plan:continue', 'plan-sign-off:suspend']);
  });

  it('judge wrote sketch: options; plan wrote signoff: yes; each with its Plan entry', async () => {
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.sketch, 'options');
    assert.equal(task.signoff, true);
    for (const entry of task.plan ?? []) assert.match(entry, DATED);
    assert.deepEqual(
      (task.plan ?? []).map((entry) => entry.replace(DATED, '')),
      [`sketch: options — ${ROUTE_REASON}`, `signoff: yes — ${SIGNOFF_YES_REASON}`],
    );
  });

  it('plan wrote the spec slot, round 1', async () => {
    const spec = parseSpecSlot((await work().read('spec')) ?? '');
    assert.equal(spec.round, 1);
    assert.equal(spec.sections.get('Summary'), SPEC_SUMMARY);
  });

  it('suspended.json names plan-sign-off, the round and the subject message ts', () => {
    assert.deepEqual(suspendedAfterFirst, { step: 'plan-sign-off', waitingFor: 'sign-off of plan round 1', postedAt: planPostedAt, round: 1 });
  });

  it('the thread got the filed note and the plan pinging the requester, with the spec attached', () => {
    const sent = channel.sent.slice(0, sentAfterFirst);
    assert.equal(sent.length, 2, sent.map((s) => s.text).join('\n---\n'));
    assert.match(sent[0]!.text, /^Filed 1 task:/);
    assert.match(sent[1]!.text, /^<@U1> FAC-1: plan for "Greet the whole world" — round 1\. I start once you sign off\./);
    assert.ok(sent[1]!.text.includes(SPEC_SUMMARY));
    assert.ok(sent[1]!.text.endsWith('Mention me with *go*, *no-go*, or what to change.'));
    assert.deepEqual(sent[1]!.options, { mentions: ['U1'] });
    assert.deepEqual((sent[1]!.files ?? []).map((f) => ({ path: normPath(f.path), title: f.title })), [
      { path: normPath(join(work().path, 'spec', 'FAC-1-spec-round-1.md')), title: 'FAC-1 spec, round 1' },
    ]);
  });
});

describe('route end to end — mention 2 ("go"): nothing new filed, plan approved, sketched, waiting for the sketch sign-off', () => {
  it('extract saw FAC-1 waiting for the plan sign-off since the plan message and filed nothing', () => {
    const req = agents.callsTo('extract')[1]!;
    const tasks = JSON.parse(dataBlocks(req.prompt, 'tasks')[0] ?? '[]') as ExistingTask[];
    assert.deepEqual(tasks, [
      { id: 'FAC-1', title: 'Greet the whole world', status: 'waiting', sourceTs: TS1, auto: true, waitingFor: 'sign-off of plan round 1', waitingSince: planPostedAt },
    ]);
    assert.deepEqual(second.filed, []);
    assert.deepEqual(second.retried, ['FAC-1']);
  });

  it('run 2 starts at plan-sign-off and ends suspended at sketch-sign-off', async () => {
    const run = second.tasks[0]!;
    assert.equal(normPath(run.runDir ?? ''), normPath(join(fx.home, 'runs', 'FAC-1', '2')));
    assert.deepEqual(run.ending, { kind: 'suspended', step: 'sketch-sign-off', reason: 'sign-off of sketch round 1' });
    assert.equal(run.status, 'waiting');
    assert.deepEqual(await timeline(run.runDir), ['plan-sign-off:continue', 'sketch:continue', 'sketch-sign-off:suspend']);
    assert.equal(agents.callsTo('judge').length, 1, 'judge did not run again');
    assert.equal(agents.callsTo('plan').length, 1, 'plan did not run again');
  });

  it('the plan sign-off agent classified only the "go"', () => {
    const req = agents.callsTo('sign-off')[0]!;
    const messages = JSON.parse(dataBlocks(req.prompt, 'messages')[0] ?? '[]') as { ts: string }[];
    assert.deepEqual(messages.map((m) => m.ts), [goTs]);
  });

  it('signoff-plan records the plan round 1 by U1 and the log line is on the task', async () => {
    const record = parseSignoffSlot((await work().read('signoff-plan')) ?? '');
    assert.equal(record?.subject, 'plan');
    assert.equal(record?.round, 1);
    assert.equal(record?.by, 'U1');
    assert.equal(record?.quote, 'go');
    assert.ok(logTexts(await fx.tasks.read('FAC-1')).includes('plan-sign-off: plan round 1 approved by U1'));
  });

  it('sketch got the spec slot', async () => {
    const req = agents.callsTo('sketch')[0]!;
    assert.deepEqual(dataBlocks(req.prompt, 'spec'), [((await work().read('spec')) ?? '').trim()]);
  });

  it('suspended.json names sketch-sign-off and the sketches message', () => {
    assert.deepEqual(suspendedAfterSecond, { step: 'sketch-sign-off', waitingFor: 'sign-off of sketch round 1', postedAt: sketchPostedAt, round: 1 });
  });

  it('the thread got the retry note and the sketches pinging the requester, no reminder', () => {
    const texts = channel.sent.slice(sentAfterFirst, sentAfterSecond).map((s) => s.text);
    assert.equal(texts.length, 2, texts.join('\n---\n'));
    assert.match(texts[0]!, /^Retrying 1 task:/);
    assert.match(texts[1]!, /^<@U1> FAC-1: sketches for "Greet the whole world" — round 1, 2 options\./);
    assert.ok(texts[1]!.includes('2. *Long greeting* — Says hello to the whole world.'));
  });
});

describe('route end to end — mention 3 ("option 2"): nothing new filed, sketch approved, built', () => {
  it('extract saw FAC-1 waiting for the sketch sign-off and filed nothing', () => {
    const req = agents.callsTo('extract')[2]!;
    const tasks = JSON.parse(dataBlocks(req.prompt, 'tasks')[0] ?? '[]') as ExistingTask[];
    assert.deepEqual(tasks, [
      { id: 'FAC-1', title: 'Greet the whole world', status: 'waiting', sourceTs: TS1, auto: true, waitingFor: 'sign-off of sketch round 1', waitingSince: sketchPostedAt },
    ]);
    assert.deepEqual(third.filed, []);
    assert.deepEqual(third.retried, ['FAC-1']);
  });

  it('run 3 starts at sketch-sign-off and completes the dry run', async () => {
    const run = third.tasks[0]!;
    assert.equal(normPath(run.runDir ?? ''), normPath(join(fx.home, 'runs', 'FAC-1', '3')));
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(run.harnessError, false);
    const steps = (await timeline(run.runDir)).map((e) => e.split(':')[0]);
    assert.deepEqual(steps, ['sketch-sign-off', 'prepare', 'implement', 'gates', 'prove', 'review', 'open-pr', 'report']);
    assert.equal(agents.callsTo('sketch').length, 1, 'sketch did not run again');
    assert.equal(agents.callsTo('sign-off').length, 2);
    assert.equal(await readSuspended(work()), undefined);
    assert.notEqual((await fx.tasks.read('FAC-1')).status, 'waiting');
  });

  it('the sketch sign-off agent classified only the "option 2"', () => {
    const req = agents.callsTo('sign-off')[1]!;
    const messages = JSON.parse(dataBlocks(req.prompt, 'messages')[0] ?? '[]') as { ts: string }[];
    assert.deepEqual(messages.map((m) => m.ts), [optionTs]);
  });

  it('signoff-sketches records option 2 of round 1 by U1; the criterion and the log line are on the task', async () => {
    const record = parseSignoffSlot((await work().read('signoff-sketches')) ?? '');
    assert.equal(record?.subject, 'sketches');
    assert.equal(record?.option, 2);
    assert.equal(record?.round, 1);
    assert.equal(record?.by, 'U1');
    assert.equal(record?.source, 'sketches/round-1/2.md');
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.acceptance[2]?.text, approvedSketchCriterion(2, 1));
    assert.equal(task.acceptance[2]?.method, 'human');
    assert.ok(logTexts(task).includes('sketch-sign-off: option 2 (round 1) approved by U1'));
  });

  it('implement got the signed-off spec, both sign-offs and the approved sketch, with the work directory as a read root', async () => {
    const req = agents.callsTo('implement')[0]!;
    assert.ok(req.prompt.includes(specHeading(true)), req.prompt);
    assert.deepEqual(dataBlocks(req.prompt, 'spec'), [((await work().read('spec')) ?? '').trim()]);
    assert.equal(dataBlocks(req.prompt, 'signoff-plan').length, 1);
    assert.equal(dataBlocks(req.prompt, 'signoff-sketches').length, 1);
    assert.ok(req.prompt.includes('### Approved sketch: option 2 of round 1'));
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(work().path)]);
  });

  it('review got the signed-off spec and both sign-offs', () => {
    const req = agents.callsTo('review')[0]!;
    assert.ok(req.prompt.includes(specHeading(true)), req.prompt);
    assert.equal(dataBlocks(req.prompt, 'spec').length, 1);
    assert.equal(dataBlocks(req.prompt, 'signoff-plan').length, 1);
    assert.equal(dataBlocks(req.prompt, 'signoff-sketches').length, 1);
  });

  it('the report holds the spec summary and both sign-offs, the plan first', async () => {
    const report = await readFile(join(fx.home, 'runs', 'FAC-1', '3', 'report.md'), 'utf8');
    assert.match(report, /## Spec\r?\n\r?\nReturn the whole-world greeting from greet\(\)\. SPEC-SUMMARY-MARKER-3e8d/);
    assert.ok(report.includes('## Sign-off'), report);
    const planAt = report.indexOf('the plan (round 1)');
    const sketchAt = report.indexOf('option 2 "Long greeting" of sketch round 1');
    assert.ok(planAt > 0, report);
    assert.ok(sketchAt > planAt, report);
    assert.ok(report.indexOf('## Spec') < report.indexOf('## Sign-off'));
  });

  it('the thread got the retry note and the dry-run outcome, no reminder', () => {
    const later = channel.sent.slice(sentAfterSecond).map((s) => s.text);
    assert.match(later[0] ?? '', /^Retrying 1 task:/);
    assert.ok(!later.some((t) => t.includes('still waiting for sign-off')), later.join('\n---\n'));
    assert.ok(!channel.sent.some((s) => s.text.includes('still waiting for sign-off')));
  });
});
