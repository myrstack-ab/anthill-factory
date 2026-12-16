import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ThreadMessage } from '../../src/channel/channel.js';
import { createSlackChannel } from '../../src/channel/slack.js';
import type { SlackWebApi } from '../../src/channel/slack.js';
import type { ProjectConfig } from '../../src/config.js';
import { slackMessageLink } from '../../src/report.js';
import {
  decidingMessage,
  effectiveDecision,
  MAX_INLINE_MD_CHARS,
  numbersText,
  reminderMessage,
  requesterOf,
  signOffStep,
  tsAfter,
  tsToIso,
  wantsSignOff,
} from '../../src/steps/sign-off.js';
import type { SignOffArtifact, SignOffSubject } from '../../src/steps/sign-off.js';
import type { SketchPlan, StepResult } from '../../src/types.js';
import { approvedSketchCriterion, parseSignoffSlot, renderSignoffSlot, renderSketchesSlot } from '../../src/work/slots.js';
import type { SketchesSlot } from '../../src/work/slots.js';
import { createWorkDir, readSuspended, writeSuspended } from '../../src/work/workdir.js';
import {
  appendThread,
  dataBlocks,
  DEFAULT_CRITERIA,
  factoryConfig,
  fakeProject,
  hasPlaceholder,
  logTexts,
  makeFixture,
  newRun,
  okResult,
  recordingChannel,
  scriptedAgents,
  TS1,
  TS2,
  tsPlus,
  writeThread,
} from '../fixture.js';
import type { AgentScript, Fixture, RecordingChannel, ScriptedAgents, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "sign-off". The fixture's task source is `slack:C0123ABCD/<TS1>/<TS2>`, so
// the requester is the author of the TS2 message.

const REQUESTER = 'U0REQ1';
const BASE_THREAD: ThreadMessage[] = [
  { ts: TS1, user: 'U1', text: 'The greeting is dull.' },
  { ts: TS2, user: REQUESTER, text: 'Make it address the whole world.' },
];

let fx: Fixture;

before(async () => {
  fx = await makeFixture('sign-off');
});

after(async () => {
  await fx.cleanup();
});

/** Three options: 1 html with a picture, 2 md (posted inline), 3 svg with a picture. */
const THREE: SketchesSlot = {
  round: 1,
  plan: 'options',
  options: [
    { n: 1, title: 'Card', summary: 'A card.', source: 'sketches/round-1/1.html', picture: 'sketches/round-1/1.png' },
    { n: 2, title: 'Text', summary: 'Text only.', source: 'sketches/round-1/2.md' },
    { n: 3, title: 'Banner', summary: 'A banner.', source: 'sketches/round-1/3.svg', picture: 'sketches/round-1/3.png' },
  ],
};
const MD_TEXT = '# Text option\nMD-INLINE-MARKER uses ```x```\n';

const SINGLE: SketchesSlot = {
  round: 1,
  plan: 'single',
  options: [{ n: 1, title: 'The design', summary: 'As asked.', source: 'sketches/round-1/1.md' }],
};

interface RigOptions {
  sketch?: SketchPlan;
  signoff?: boolean;
  /** The sketches slot to write, with its files. */
  slot?: SketchesSlot;
  files?: Record<string, string>;
  /** A Plan entry to append (without the date). */
  planEntry?: string;
  thread?: ThreadMessage[];
  project?: ProjectConfig;
}

interface Rig {
  ctx: TaskRunContext;
  channel: RecordingChannel;
  agents: ScriptedAgents;
  taskId: string;
  project: ProjectConfig;
}

async function rig(options: RigOptions): Promise<Rig> {
  await writeThread(fx, options.thread ?? BASE_THREAD);
  const project = options.project ?? fakeProject();
  const ctx = await newRun(fx, { project });
  await fx.tasks.update(ctx.task.id, {
    ...(options.sketch !== undefined ? { sketch: options.sketch } : {}),
    ...(options.signoff !== undefined ? { signoff: options.signoff } : {}),
  });
  if (options.planEntry !== undefined) await fx.tasks.appendPlan(ctx.task.id, options.planEntry);
  ctx.task = await fx.tasks.read(ctx.task.id);
  const work = createWorkDir(fx.home, ctx.task.id);
  ctx.work = work;
  ctx.factory = factoryConfig(fx);
  const channel = recordingChannel(fx.channel);
  ctx.channel = channel;
  const agents = scriptedAgents();
  ctx.agents = agents;
  if (options.slot !== undefined) await work.write('sketches', renderSketchesSlot(options.slot));
  for (const [name, content] of Object.entries(options.files ?? {})) {
    const target = join(work.path, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  return { ctx, channel, agents, taskId: ctx.task.id, project };
}

const THREE_FILES = {
  'sketches/round-1/1.html': '<p>card</p>',
  'sketches/round-1/1.png': 'not really a png',
  'sketches/round-1/2.md': MD_TEXT,
  'sketches/round-1/3.svg': '<svg/>',
  'sketches/round-1/3.png': 'not really a png',
};

/** The first entry of sign-off; writes `suspended.json` as the runner does for an accepted suspend. */
async function firstEntry(r: Rig): Promise<{ result: StepResult; postedAt: string }> {
  const result = await signOffStep.run(r.ctx);
  assert.equal(result.kind, 'suspend', JSON.stringify(result));
  assert.ok(result.kind === 'suspend' && result.postedAt !== undefined);
  await writeSuspended(r.ctx.work!, {
    step: 'sign-off',
    waitingFor: result.waitingFor,
    postedAt: result.postedAt,
    ...(result.round !== undefined ? { round: result.round } : {}),
  });
  return { result, postedAt: result.postedAt };
}

interface Resumed {
  ctx: TaskRunContext;
  agents: ScriptedAgents;
  channel: RecordingChannel;
  result: StepResult;
}

/** A new run of the rig's task that starts at sign-off after `answers` were added to the thread. */
async function resume(r: Rig, answers: ThreadMessage[], script?: AgentScript): Promise<Resumed> {
  if (answers.length > 0) await appendThread(fx, ...answers);
  const ctx = await newRun(fx, { taskId: r.taskId, project: r.project });
  ctx.work = createWorkDir(fx.home, r.taskId);
  ctx.factory = factoryConfig(fx);
  const channel = recordingChannel(fx.channel);
  ctx.channel = channel;
  const agents = scriptedAgents();
  if (script !== undefined) agents.queue('sign-off', script);
  ctx.agents = agents;
  const result = await signOffStep.run(ctx);
  return { ctx, agents, channel, result };
}

/** A sketches rig with THREE posted; returns the rig and postedAt. */
async function postedThree(): Promise<{ r: Rig; postedAt: string }> {
  const r = await rig({ sketch: 'options', signoff: true, slot: THREE, files: THREE_FILES });
  const { postedAt } = await firstEntry(r);
  return { r, postedAt };
}

function decision(output: Record<string, unknown>): AgentScript {
  return okResult(output);
}

// ---- pure helpers ----

describe('sign-off helpers', () => {
  it('tsAfter compares Slack ts exactly', () => {
    assert.equal(tsAfter('1734251000.000002', '1734251000.000001'), true);
    assert.equal(tsAfter('1734251000.000001', '1734251000.000001'), false);
    assert.equal(tsAfter('1734251001.000000', '1734251000.999999'), true);
    assert.equal(tsAfter('1734250999.999999', '1734251000.000000'), false);
  });

  it('tsToIso gives the second as ISO 8601 UTC', () => {
    assert.equal(tsToIso('1734251000.001200'), '2024-12-15T08:23:20Z');
  });

  it('requesterOf: the author of the task\'s source message, or undefined', () => {
    const source = `slack:C0123ABCD/${TS1}/${TS2}`;
    assert.equal(requesterOf(BASE_THREAD, source), REQUESTER);
    assert.equal(requesterOf([BASE_THREAD[0]!], source), undefined);
    assert.equal(requesterOf(BASE_THREAD, 'console'), undefined);
  });

  it('numbersText: 1 / 1 or 2 / 1, 2 or 3', () => {
    assert.equal(numbersText([1]), '1');
    assert.equal(numbersText([1, 2]), '1 or 2');
    assert.equal(numbersText([1, 2, 3]), '1, 2 or 3');
  });

  it('wantsSignOff: signoff yes, or a sketch other than none', () => {
    assert.equal(wantsSignOff({ signoff: true }), true);
    assert.equal(wantsSignOff({ sketch: 'single' }), true);
    assert.equal(wantsSignOff({ sketch: 'options', signoff: false }), true);
    assert.equal(wantsSignOff({ sketch: 'none', signoff: false }), false);
    assert.equal(wantsSignOff({}), false);
  });

  const options: SignOffSubject = { kind: 'sketches', sketches: THREE };
  const single: SignOffSubject = { kind: 'sketches', sketches: SINGLE };
  const plan: SignOffSubject = { kind: 'plan' };

  it('effectiveDecision: an approve of options needs a valid number', () => {
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 2 }, options), { decision: 'approve', option: 2 });
    assert.deepEqual(effectiveDecision({ decision: 'approve' }, options), { decision: 'none' });
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 7 }, options), { decision: 'none', invalidOption: 7 });
  });

  it('effectiveDecision: an approve of single chooses option 1; of the plan, no option', () => {
    assert.deepEqual(effectiveDecision({ decision: 'approve' }, single), { decision: 'approve', option: 1 });
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 3 }, plan), { decision: 'approve' });
  });

  it('effectiveDecision: a revise without feedback or quote is none; reject and none pass', () => {
    assert.deepEqual(effectiveDecision({ decision: 'revise', feedback: '  ' }, options), { decision: 'none' });
    assert.deepEqual(effectiveDecision({ decision: 'revise', feedback: 'bigger' }, options), { decision: 'revise' });
    assert.deepEqual(effectiveDecision({ decision: 'reject' }, plan), { decision: 'reject' });
    assert.deepEqual(effectiveDecision({ decision: 'none' }, plan), { decision: 'none' });
  });

  it('reminderMessage: options name the numbers; an invalid number is named; single and plan ask for go', () => {
    assert.equal(
      reminderMessage('FAC-12', options),
      'FAC-12: still waiting for sign-off — mention me with the option number (1, 2 or 3), *no-go*, or what to change.',
    );
    assert.equal(
      reminderMessage('FAC-12', options, 7),
      'FAC-12: there is no option 7 — mention me with the option number (1, 2 or 3), *no-go*, or what to change.',
    );
    for (const subject of [single, plan]) {
      assert.equal(reminderMessage('FAC-12', subject), 'FAC-12: still waiting for sign-off — mention me with *go*, *no-go*, or what to change.');
    }
  });

  it('decidingMessage: by\'s message holding the quote, else by\'s last, else the last', () => {
    const messages: ThreadMessage[] = [
      { ts: '1.000001', user: 'U2', text: 'option 2' },
      { ts: '1.000002', user: 'U3', text: 'hmm' },
      { ts: '1.000003', user: 'U2', text: 'or not' },
    ];
    assert.equal(decidingMessage(messages, 'U2', 'option 2')?.ts, '1.000001');
    assert.equal(decidingMessage(messages, 'U2', undefined)?.ts, '1.000003');
    assert.equal(decidingMessage(messages, undefined, undefined)?.ts, '1.000003');
    assert.equal(decidingMessage([], 'U2', 'x'), undefined);
  });
});

// ---- when it runs ----

describe('sign-off — when it runs (FACTORY_SPEC §4.5)', () => {
  it('no sign-off on the route (signoff no / undecided, sketch none): continues, posts nothing, needs no work directory', async () => {
    for (const fields of [{ signoff: false, sketch: 'none' as const }, {}]) {
      const r = await rig(fields);
      delete r.ctx.work;
      assert.deepEqual(await signOffStep.run(r.ctx), { kind: 'continue' });
      assert.equal(r.channel.sent.length, 0);
    }
  });

  it('a filled signoff slot: continues, posts nothing', async () => {
    const r = await rig({ signoff: true });
    await r.ctx.work!.write('signoff', renderSignoffSlot({ subject: 'plan', by: 'U2', when: '2026-12-16T10:00:00Z', link: '', quote: 'go' }));
    assert.deepEqual(await signOffStep.run(r.ctx), { kind: 'continue' });
    assert.equal(r.channel.sent.length, 0);
  });
});

// ---- first entry ----

describe('sign-off — first entry posts the sketches and suspends (FACTORY_SPEC §4.5)', () => {
  let r: Rig;
  let result: StepResult;

  before(async () => {
    r = await rig({ sketch: 'options', signoff: true, slot: THREE, files: THREE_FILES });
    result = await signOffStep.run(r.ctx);
  });

  it('posts one message with the pictures attached, each titled "<n>. <title>"', () => {
    assert.equal(r.channel.sent.length, 1);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'postFiles');
    assert.deepEqual(
      (sent.files ?? []).map((f) => ({ path: f.path.replace(/\\/g, '/'), title: f.title })),
      [
        { path: join(r.ctx.work!.path, 'sketches/round-1/1.png').replace(/\\/g, '/'), title: '1. Card' },
        { path: join(r.ctx.work!.path, 'sketches/round-1/3.png').replace(/\\/g, '/'), title: '3. Banner' },
      ],
    );
  });

  it('the text pings the requester, lists the options, shows the md option inline and ends with how to answer', () => {
    const id = r.taskId;
    assert.equal(
      r.channel.sent[0]!.text,
      [
        `<@${REQUESTER}> ${id}: sketches for "Greet the whole world" — round 1, 3 options. I build it once you sign off.`,
        '',
        '1. *Card* — A card.',
        '2. *Text* — Text only.',
        '```',
        "# Text option\nMD-INLINE-MARKER uses '''x'''",
        '```',
        '3. *Banner* — A banner.',
        '',
        'Mention me with the option number, *no-go*, or what to change.',
      ].join('\n'),
    );
  });

  it('the requester\'s mention stays live: it is passed as a mention', () => {
    assert.deepEqual(r.channel.sent[0]!.options, { mentions: [REQUESTER] });
  });

  it('suspends with what it waits for, postedAt (the posted message\'s ts) and the round', () => {
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of sketch round 1', postedAt: r.channel.sent[0]!.ts, round: 1 });
  });

  it('writes the artifact phase posted', async () => {
    const artifact = await r.ctx.run.read<SignOffArtifact>('sign-off');
    assert.deepEqual(artifact, { phase: 'posted', subject: 'sketches', round: 1, postedAt: r.channel.sent[0]!.ts, requester: REQUESTER });
  });
});

describe('sign-off — first entry, other subjects (FACTORY_SPEC §4.5)', () => {
  it('md-only options go as one plain post; single asks for go', async () => {
    const r = await rig({ sketch: 'single', signoff: true, slot: SINGLE, files: { 'sketches/round-1/1.md': 'THE-DESIGN' } });
    await signOffStep.run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'post');
    assert.ok(sent.text.includes(`${r.taskId}: a sketch for "Greet the whole world" — round 1, 1 option.`), sent.text);
    assert.ok(sent.text.includes('THE-DESIGN'));
    assert.ok(sent.text.endsWith('Mention me with *go*, *no-go*, or what to change.'), sent.text);
  });

  it('a long md option is cut', async () => {
    const long = 'x'.repeat(MAX_INLINE_MD_CHARS + 500);
    const r = await rig({ sketch: 'single', signoff: true, slot: SINGLE, files: { 'sketches/round-1/1.md': long } });
    await signOffStep.run(r.ctx);
    const text = r.channel.sent[0]!.text;
    assert.ok(text.includes('… (cut)'), text.slice(-200));
    assert.ok(!text.includes('x'.repeat(MAX_INLINE_MD_CHARS + 1)));
  });

  it('plan subject (signoff yes, sketch none): description, newest Plan entry, numbered criteria, how to answer; suspends without a round', async () => {
    const r = await rig({ sketch: 'none', signoff: true, planEntry: 'sketch: none, signoff: yes — PLAN-REASON-MARKER' });
    const result = await signOffStep.run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'post');
    assert.equal(
      sent.text,
      [
        `<@${REQUESTER}> ${r.taskId}: sign-off needed before I build "Greet the whole world".`,
        '',
        'The greeting should address the whole world.',
        '',
        'Plan: sketch: none, signoff: yes — PLAN-REASON-MARKER',
        '',
        'Acceptance criteria:',
        '1. [test] greet() returns the new greeting.',
        '2. [human] The greeting reads naturally.',
        '',
        'Mention me with *go*, *no-go*, or what to change.',
      ].join('\n'),
    );
    assert.deepEqual(sent.options, { mentions: [REQUESTER] });
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of the plan', postedAt: sent.ts });
  });

  it('a sketch task whose sketches slot is empty signs off the plan', async () => {
    const r = await rig({ sketch: 'options', signoff: true });
    const result = await signOffStep.run(r.ctx);
    assert.ok(result.kind === 'suspend' && result.waitingFor === 'sign-off of the plan');
  });

  it('an unknown requester: no ping, no mentions', async () => {
    const r = await rig({ signoff: true, thread: [BASE_THREAD[0]!] });
    await signOffStep.run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.ok(sent.text.startsWith(`${r.taskId}: sign-off needed`), sent.text);
    assert.deepEqual(sent.options, {});
  });

  it('a suspended.json of another step, or without postedAt, is a first entry', async () => {
    const r = await rig({ signoff: true });
    await writeSuspended(r.ctx.work!, { step: 'sign-off', waitingFor: 'x' });
    const result = await signOffStep.run(r.ctx);
    assert.equal(result.kind, 'suspend');
    assert.equal(r.channel.sent.length, 1);
    assert.equal(r.agents.calls.length, 0);
  });
});

// ---- resume ----

describe('sign-off — resume: approve an option (FACTORY_SPEC §4.5)', () => {
  let r: Rig;
  let postedAt: string;
  let resumed: Resumed;
  let answerTs: string;

  before(async () => {
    ({ r, postedAt } = await postedThree());
    answerTs = tsPlus(postedAt, 2);
    resumed = await resume(
      r,
      [
        // Same ts as the subject message: not after it.
        { ts: postedAt, user: 'U9', text: 'AT-POSTED-MARKER' },
        { ts: tsPlus(postedAt, 1), user: 'U3', text: 'nice' },
        { ts: answerTs, user: 'U2', text: '<@UBOT> option 2 please' },
      ],
      decision({ decision: 'approve', option: 2, by: 'U2', quote: 'option 2 please' }),
    );
  });

  it('continues', () => {
    assert.deepEqual(resumed.result, { kind: 'continue' });
  });

  it('asks the sign-off agent without tools, with the default model, about the messages after postedAt only', () => {
    assert.equal(resumed.agents.calls.length, 1);
    const req = resumed.agents.calls[0]!;
    assert.equal(req.step, 'sign-off');
    assert.equal(req.access, 'none');
    assert.equal(req.model, 'haiku');
    assert.equal(hasPlaceholder(req.prompt), false);
    const messages = JSON.parse(dataBlocks(req.prompt, 'messages')[0] ?? '[]') as ThreadMessage[];
    assert.deepEqual(messages.map((m) => m.text), ['nice', '<@UBOT> option 2 please']);
    assert.ok(!req.prompt.includes('AT-POSTED-MARKER'));
    assert.ok(!req.prompt.includes(BASE_THREAD[1]!.text), 'messages before the subject are not classified');
    assert.equal(dataBlocks(req.prompt, 'subject').length, 1);
  });

  it('writes the signoff slot: subject, round, option, title, source, by, when, link and quote', async () => {
    const record = parseSignoffSlot((await r.ctx.work!.read('signoff')) ?? '');
    assert.deepEqual(record, {
      subject: 'sketches',
      round: 1,
      option: 2,
      title: 'Text',
      source: 'sketches/round-1/2.md',
      by: 'U2',
      when: tsToIso(answerTs),
      link: slackMessageLink('C0123ABCD', answerTs, TS1),
      quote: 'option 2 please',
    });
  });

  it('a picture option\'s slot names the picture', async () => {
    const other = await postedThree();
    const ts = tsPlus(other.postedAt, 1);
    await resume(other.r, [{ ts, user: 'U2', text: '3' }], decision({ decision: 'approve', option: 3, by: 'U2', quote: '3' }));
    const record = parseSignoffSlot((await other.r.ctx.work!.read('signoff')) ?? '');
    assert.equal(record?.picture, 'sketches/round-1/3.png');
    assert.equal(record?.source, 'sketches/round-1/3.svg');
  });

  it('appends the [human] criterion of the approved sketch after the existing ones', async () => {
    const task = await fx.tasks.read(r.taskId);
    assert.deepEqual(
      task.acceptance.map(({ method, text }) => ({ method, text })),
      [...DEFAULT_CRITERIA, { method: 'human', text: approvedSketchCriterion(2, 1) }],
    );
  });

  it('logs "sign-off: option 2 (round 1) approved by U2"', async () => {
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('sign-off: option 2 (round 1) approved by U2'));
  });

  it('writes the artifact phase resumed with the decision', async () => {
    const artifact = await resumed.ctx.run.read<SignOffArtifact>('sign-off');
    assert.ok(artifact.phase === 'resumed');
    assert.equal(artifact.decision, 'approve');
    assert.equal(artifact.option, 2);
    assert.equal(artifact.messages, 2);
    assert.equal(artifact.postedAt, postedAt);
  });

  it('posts nothing', () => {
    assert.equal(resumed.channel.sent.length, 0);
  });
});

describe('sign-off — resume: the other decisions (FACTORY_SPEC §4.5)', () => {
  it('approve of single without a number chooses option 1', async () => {
    const r = await rig({ sketch: 'single', signoff: true, slot: SINGLE, files: { 'sketches/round-1/1.md': 'd' } });
    const { postedAt } = await firstEntry(r);
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'go' }], decision({ decision: 'approve', by: 'U2', quote: 'go' }));
    assert.deepEqual(res.result, { kind: 'continue' });
    assert.equal(parseSignoffSlot((await r.ctx.work!.read('signoff')) ?? '')?.option, 1);
  });

  it('approve of the plan: slot subject plan, no sketch lines, no criterion added, logged', async () => {
    const r = await rig({ signoff: true });
    const { postedAt } = await firstEntry(r);
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'go ahead' }], decision({ decision: 'approve', by: 'U2', quote: 'go ahead' }));
    assert.deepEqual(res.result, { kind: 'continue' });
    const text = (await r.ctx.work!.read('signoff')) ?? '';
    assert.match(text, /^- Subject: plan$/m);
    assert.doesNotMatch(text, /^- (Round|Option|Title|Source|Picture):/m);
    const task = await fx.tasks.read(r.taskId);
    assert.equal(task.acceptance.length, DEFAULT_CRITERIA.length);
    assert.ok(logTexts(task).includes('sign-off: plan approved by U2'));
  });

  it('revise of sketches: logs the feedback and rewinds to sketch with it as findings', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(
      r,
      [{ ts: tsPlus(postedAt, 1), user: 'U2', text: '1 but bigger' }],
      decision({ decision: 'revise', feedback: 'Option 1 with a bigger button.', by: 'U2', quote: '1 but bigger' }),
    );
    assert.deepEqual(res.result, { kind: 'rewind', to: 'sketch', findings: 'Option 1 with a bigger button.' });
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('sign-off: round 1 to revise — Option 1 with a bigger button.'));
    assert.equal(await r.ctx.work!.filled('signoff'), false);
  });

  it('revise of sketches at round limits.sketch-rounds aborts "no sign-off after <n> sketch rounds"', async () => {
    const project = fakeProject({ limits: { ...fakeProject().limits, sketchRounds: 1 } });
    const r = await rig({ sketch: 'options', signoff: true, slot: THREE, files: THREE_FILES, project });
    const { postedAt } = await firstEntry(r);
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'again' }], decision({ decision: 'revise', feedback: 'Again, smaller.', by: 'U2', quote: 'again' }));
    assert.deepEqual(res.result, { kind: 'abort', reason: 'no sign-off after 1 sketch rounds', detail: 'Again, smaller.' });
  });

  it('revise of the plan: sets auto no and stops with the feedback', async () => {
    const r = await rig({ signoff: true });
    const { postedAt } = await firstEntry(r);
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'only the README' }], decision({ decision: 'revise', feedback: 'Change only the README.', by: 'U2', quote: 'only the README' }));
    assert.deepEqual(res.result, { kind: 'stop', reason: 'Change only the README.' });
    assert.equal((await fx.tasks.read(r.taskId)).auto, false);
  });

  it('reject: stops with the quote and status discarded', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'no-go, drop it' }], decision({ decision: 'reject', by: 'U2', quote: 'no-go, drop it' }));
    assert.deepEqual(res.result, { kind: 'stop', reason: 'no-go, drop it', status: 'discarded' });
  });

  it('none: posts the reminder and suspends again with the same postedAt and round', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'what is option 3?' }], decision({ decision: 'none' }));
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of sketch round 1', postedAt, round: 1 });
    assert.deepEqual(res.channel.sent.map((s) => s.text), [reminderMessage(r.taskId, { kind: 'sketches', sketches: THREE })]);
    assert.equal(await r.ctx.work!.filled('signoff'), false);
  });

  it('approve with an option no sketch has: the reminder names the number', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'option 7' }], decision({ decision: 'approve', option: 7, by: 'U2', quote: 'option 7' }));
    assert.equal(res.result.kind, 'suspend');
    assert.deepEqual(res.channel.sent.map((s) => s.text), [
      `${r.taskId}: there is no option 7 — mention me with the option number (1, 2 or 3), *no-go*, or what to change.`,
    ]);
    const artifact = await res.ctx.run.read<SignOffArtifact>('sign-off');
    assert.ok(artifact.phase === 'resumed' && artifact.decision === 'none', JSON.stringify(artifact));
  });

  it('approve of options without a number is none', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'looks good' }], decision({ decision: 'approve', by: 'U2', quote: 'looks good' }));
    assert.equal(res.result.kind, 'suspend');
    assert.match(res.channel.sent[0]?.text ?? '', /still waiting for sign-off/);
  });

  it('revise with no feedback and no quote is none', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'hmm' }], decision({ decision: 'revise' }));
    assert.equal(res.result.kind, 'suspend');
  });

  it('no message after postedAt: none without an agent call', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, []);
    assert.equal(res.agents.calls.length, 0);
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of sketch round 1', postedAt, round: 1 });
    assert.equal(res.channel.sent.length, 1);
    const artifact = await res.ctx.run.read<SignOffArtifact>('sign-off');
    assert.ok(artifact.phase === 'resumed' && artifact.messages === 0 && artifact.agent === undefined);
  });

  it('an agent abort is an abort', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'x' }], { kind: 'abort', reason: 'unreadable' });
    assert.ok(res.result.kind === 'abort' && res.result.reason.includes('unreadable'));
  });
});

describe('sign-off — the bot\'s own messages are not answers (FACTORY_SPEC §4.5, §3)', () => {
  it('with the Slack channel, only the bot\'s messages after postedAt: no agent call, a reminder, suspended again', async () => {
    const OWN_USER = 'U0FACTORY';
    const OWN_BOT = 'B0FACTORY';
    const postedAt = '1734252000.000100';
    const posted: { text?: string }[] = [];
    const page = [
      { ts: TS1, user: 'U1', text: 'The greeting is dull.' },
      { ts: TS2, user: REQUESTER, text: 'Make it address the whole world.' },
      { ts: postedAt, user: OWN_USER, bot_id: OWN_BOT, text: 'sign-off needed' },
      { ts: '1734252100.000000', bot_id: OWN_BOT, text: 'still waiting for sign-off — mention me with *go*' },
      { ts: '1734252200.000000', user: OWN_USER, text: 'Retrying 1 task: go' },
    ];
    const client = {
      auth: { test: async () => ({ ok: true, user_id: OWN_USER, bot_id: OWN_BOT }) },
      conversations: { replies: async () => ({ ok: true, messages: page, has_more: false, response_metadata: { next_cursor: '' } }) },
      chat: {
        postMessage: async (args: { text?: string }) => {
          posted.push(args);
          return { ok: true, ts: '1734252300.000000' };
        },
      },
      reactions: { add: async () => ({ ok: true }) },
      files: { uploadV2: async () => ({ ok: true, files: [] }) },
    } as unknown as SlackWebApi;

    const r = await rig({ signoff: true });
    await writeSuspended(r.ctx.work!, { step: 'sign-off', waitingFor: 'sign-off of the plan', postedAt });
    r.ctx.channel = createSlackChannel(client);
    const result = await signOffStep.run(r.ctx);
    assert.equal(r.agents.calls.length, 0);
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of the plan', postedAt });
    assert.equal(posted.length, 1);
    assert.match(posted[0]?.text ?? '', /still waiting for sign-off/);
    assert.deepEqual(await readSuspended(r.ctx.work!), { step: 'sign-off', waitingFor: 'sign-off of the plan', postedAt });
  });
});
