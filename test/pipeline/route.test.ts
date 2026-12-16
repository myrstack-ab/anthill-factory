import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createThreadPipeline } from '../../src/pipeline/thread.js';
import type { ThreadRunResult } from '../../src/pipeline/thread.js';
import { openRunDir } from '../../src/runs/rundir.js';
import type { ExistingTask } from '../../src/steps/extract.js';
import { approvedSketchCriterion, parseSignoffSlot, readSketchesSlot } from '../../src/work/slots.js';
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
  postTexts,
  recordingChannel,
  request,
  reviewed,
  scriptedAgents,
  THREAD,
  TS1,
  tsPlus,
  writeThread,
} from '../fixture.js';
import type { AnyAgentRequest, AnyAgentResult, Fixture, RecordingChannel, ScriptedAgents } from '../fixture.js';

// FACTORY_SPEC §4.5, §3, §4.1: one task through the whole route with fake agents. The first
// mention files it, judge decides `sketch: options`, sketch makes two md options, sign-off posts
// them and suspends. A second mention answers "option 2": extract files nothing new, the waiting
// task resumes at sign-off, which approves, and the build runs to the (dry-run) pull request.

let fx: Fixture;
let agents: ScriptedAgents;
let channel: RecordingChannel;
let first: ThreadRunResult;
let second: ThreadRunResult;
let postedAt: string;
let answerTs: string;
let suspendedAfterFirst: Suspended | undefined;
/** How many messages the factory sent during the first thread run. */
let firstSent: number;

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

before(async () => {
  fx = await makeFixture('route-e2e');
  await writeThread(fx, defaultThread());
  agents = scriptedAgents()
    .queue('extract', extracted(request(TS1)))
    .queue('judge', judgedRoute({ sketch: 'options', signoff: false }))
    .queue('sketch', sketchTwo);
  channel = recordingChannel(fx.channel);
  const pipeline = createThreadPipeline({ ...pipelineDeps(fx, agents), channel });

  first = await pipeline.run(THREAD);
  suspendedAfterFirst = await readSuspended(createWorkDir(fx.home, 'FAC-1'));
  firstSent = channel.sent.length;
  const subject = channel.sent.find((s) => s.text.includes('sketches for'));
  assert.ok(subject, 'the sketches were posted');
  postedAt = subject.ts;

  // The requester answers in the thread and mentions the factory again.
  answerTs = tsPlus(postedAt, 30);
  await appendThread(fx, { ts: answerTs, user: 'U1', text: '<@U0FACTORY> option 2' });
  agents
    .queue('extract', extracted())
    .queue('sign-off', okResult({ decision: 'approve', option: 2, by: 'U1', quote: 'option 2' }))
    .queue('implement', implementing(GOOD_CHANGE))
    .queue('review', reviewed({ criteria: [...PASSING_REVIEW.criteria, { n: 3, verdict: 'cannot-tell', evidence: '', manualSteps: 'Compare with option 2.' }] }));
  second = await pipeline.run(THREAD, { runTs: answerTs });
});

after(async () => {
  await fx.cleanup();
});

describe('route end to end — first mention: filed, judged, sketched, waiting for sign-off', () => {
  it('files FAC-1; its run ends suspended at sign-off and the task is waiting', async () => {
    assert.deepEqual(first.filed, ['FAC-1']);
    const run = first.tasks[0]!;
    assert.deepEqual(run.ending, { kind: 'suspended', step: 'sign-off', reason: 'sign-off of sketch round 1' });
    assert.equal(run.status, 'waiting');
    assert.equal(run.harnessError, false);
  });

  it('the timeline is judge, sketch, sign-off', async () => {
    const timeline = await (await openRunDir(first.tasks[0]!.runDir ?? '')).timeline();
    assert.deepEqual(timeline.map((e) => `${e.step}:${e.result.kind}`), ['judge:continue', 'sketch:continue', 'sign-off:suspend']);
  });

  it('judge wrote sketch: options and, by the rule, signoff: yes', async () => {
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.sketch, 'options');
    assert.equal(task.signoff, true);
    assert.match(task.plan?.[0] ?? '', /sketch: options, signoff: yes — .*mock-ups are always signed off$/);
  });

  it('suspended.json names sign-off, the round and the subject message ts', () => {
    assert.deepEqual(suspendedAfterFirst, { step: 'sign-off', waitingFor: 'sign-off of sketch round 1', postedAt, round: 1 });
  });

  it('the thread got the filed note and the sketches pinging the requester, nothing about the suspension', () => {
    const texts = channel.sent.slice(0, firstSent).map((s) => s.text);
    assert.equal(texts.length, 2, texts.join('\n---\n'));
    assert.match(texts[0]!, /^Filed 1 task:/);
    assert.match(texts[1]!, /^<@U1> FAC-1: sketches for "Greet the whole world" — round 1, 2 options\./);
    assert.ok(texts[1]!.includes('2. *Long greeting* — Says hello to the whole world.'));
    assert.deepEqual(channel.sent[1]!.options, { mentions: ['U1'] });
  });
});

describe('route end to end — second mention: nothing new filed, resumed, approved, built', () => {
  it('extract saw FAC-1 waiting for sign-off since the subject message and filed nothing', () => {
    const req = agents.callsTo('extract')[1]!;
    const tasks = JSON.parse(dataBlocks(req.prompt, 'tasks')[0] ?? '[]') as ExistingTask[];
    assert.deepEqual(tasks, [
      { id: 'FAC-1', title: 'Greet the whole world', status: 'waiting', sourceTs: TS1, auto: true, waitingFor: 'sign-off of sketch round 1', waitingSince: postedAt },
    ]);
    assert.deepEqual(second.filed, []);
    assert.deepEqual(second.retried, ['FAC-1']);
  });

  it('run 2 starts at sign-off and completes the dry run', async () => {
    const run = second.tasks[0]!;
    assert.equal(normPath(run.runDir ?? ''), normPath(join(fx.home, 'runs', 'FAC-1', '2')));
    assert.equal(run.ending.kind, 'completed', JSON.stringify(run.ending));
    assert.equal(run.harnessError, false);
    const timeline = await (await openRunDir(run.runDir ?? '')).timeline();
    assert.deepEqual(
      timeline.map((e) => e.step),
      ['sign-off', 'prepare', 'implement', 'gates', 'prove', 'review', 'open-pr', 'report'],
    );
    assert.equal(agents.callsTo('judge').length, 1, 'judge did not run again');
    assert.equal(agents.callsTo('sketch').length, 1, 'sketch did not run again');
    assert.equal(await readSuspended(createWorkDir(fx.home, 'FAC-1')), undefined);
    assert.notEqual((await fx.tasks.read('FAC-1')).status, 'waiting');
  });

  it('the sign-off agent classified only the answer', () => {
    const req = agents.callsTo('sign-off')[0]!;
    const messages = JSON.parse(dataBlocks(req.prompt, 'messages')[0] ?? '[]') as { ts: string }[];
    assert.deepEqual(messages.map((m) => m.ts), [answerTs]);
  });

  it('the signoff slot records option 2 of round 1 by U1; the criterion and the log line are on the task', async () => {
    const record = parseSignoffSlot((await createWorkDir(fx.home, 'FAC-1').read('signoff-sketches')) ?? '');
    assert.equal(record?.option, 2);
    assert.equal(record?.round, 1);
    assert.equal(record?.by, 'U1');
    assert.equal(record?.source, 'sketches/round-1/2.md');
    const task = await fx.tasks.read('FAC-1');
    assert.equal(task.acceptance[2]?.text, approvedSketchCriterion(2, 1));
    assert.equal(task.acceptance[2]?.method, 'human');
    assert.ok(logTexts(task).includes('sign-off: option 2 (round 1) approved by U1'));
    assert.equal((await readSketchesSlot(createWorkDir(fx.home, 'FAC-1')))?.round, 1);
  });

  it('implement got the approved sketch as a reference, with the work directory as a read root', () => {
    const req = agents.callsTo('implement')[0]!;
    assert.ok(req.prompt.includes('### Approved sketch: option 2 of round 1'), req.prompt);
    assert.deepEqual((req.readRoots ?? []).map(normPath), [normPath(createWorkDir(fx.home, 'FAC-1').path)]);
  });

  it('the report carries the sign-off', async () => {
    const report = await readFile(join(fx.home, 'runs', 'FAC-1', '2', 'report.md'), 'utf8');
    assert.ok(report.includes('## Sign-off'), report);
    assert.ok(report.includes('Approved by Slack user U1'), report);
    assert.ok(report.includes('option 2 "Long greeting" of sketch round 1'), report);
    assert.ok(existsSync(join(fx.home, 'runs', 'FAC-1', '2', 'report.md')));
  });

  it('the thread got the retry note and the dry-run outcome, no reminder', () => {
    const later = postTexts(fx).slice(2);
    assert.match(later[0] ?? '', /^Retrying 1 task:/);
    assert.ok(!later.some((t) => t.includes('still waiting for sign-off')), later.join('\n---\n'));
  });
});
