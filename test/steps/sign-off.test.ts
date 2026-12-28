import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ThreadMessage } from '../../src/channel/channel.js';
import { createSlackChannel } from '../../src/channel/slack.js';
import type { SlackWebApi } from '../../src/channel/slack.js';
import type { ProjectConfig } from '../../src/config.js';
import { slackMessageLink } from '../../src/report.js';
import {
  createSignOffGate,
  intentSignOffGate,
  intentSignOffStep,
  decidingMessage,
  effectiveDecision,
  gateMessage,
  howToAnswer,
  MAX_INLINE_MD_CHARS,
  MAX_SPEC_SECTION_CHARS,
  noSignoffReason,
  numbersText,
  planSignOffGate,
  planSignOffStep,
  planSubjectText,
  reminderMessage,
  requesterOf,
  roundNoun,
  sketchSignOffGate,
  sketchSignOffStep,
  specFileName,
  subjectKindText,
  tsAfter,
  tsToIso,
  waitingForText,
} from '../../src/steps/sign-off.js';
import { readSignOffClick, writeSignOffClick } from '../../src/steps/sign-off.js';
import type { GateApproval, GateInput, SignOffArtifact, SignOffGate } from '../../src/steps/sign-off.js';
import type { SketchPlan, Step, StepResult } from '../../src/types.js';
import {
  approvedSketchCriterion,
  parseSignoffSlot,
  parseSpecSlot,
  renderIntentSlot,
  renderSignoffSlot,
  renderSketchesSlot,
  renderSpecSlot,
} from '../../src/work/slots.js';
import type { SketchesSlot, SpecDocument } from '../../src/work/slots.js';
import { orderSection } from '../../src/agents/prompt.js';
import { readOrder, writeOrder } from '../../src/work/order.js';
import type { RunOrder } from '../../src/work/order.js';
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
  normPath,
  okResult,
  recordingChannel,
  scriptedAgents,
  TS1,
  TS2,
  tsPlus,
  writeThread,
} from '../fixture.js';
import type { AgentScript, Fixture, RecordingChannel, ScriptedAgents, TaskRunContext } from '../fixture.js';

// FACTORY_SPEC §4.5 "Sign-off gates": one step type built by `createSignOffGate` from a gate
// definition; `plan-sign-off` and `sketch-sign-off` are its two instances. The fixture's task
// source is `slack:C0123ABCD/<TS1>/<TS2>`, so the requester is the author of the TS2 message.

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

const THREE_FILES = {
  'sketches/round-1/1.html': '<p>card</p>',
  'sketches/round-1/1.png': 'not really a png',
  'sketches/round-1/2.md': MD_TEXT,
  'sketches/round-1/3.svg': '<svg/>',
  'sketches/round-1/3.png': 'not really a png',
};

const SINGLE: SketchesSlot = {
  round: 1,
  plan: 'single',
  options: [{ n: 1, title: 'The design', summary: 'As asked.', source: 'sketches/round-1/1.md' }],
};

function specDoc(id: string, round = 1, overrides: Partial<SpecDocument> = {}): SpecDocument {
  return {
    id,
    round,
    summary: 'Return the whole-world greeting. SUMMARY-MARKER',
    design: 'Change the literal. DESIGN-MARKER',
    changes: [{ path: 'src/greet.js', intent: 'return the new greeting' }],
    implications: 'Callers see the new text.',
    risks: 'None found.',
    alternatives: 'none',
    testing: 'tests/world.test.js',
    ...overrides,
  };
}

interface RigOptions {
  sketch?: SketchPlan;
  signoff?: boolean;
  /** The sketches slot to write. */
  slot?: SketchesSlot;
  /** The spec slot to write: a document rendered with the task id, or raw text. */
  spec?: ((id: string) => SpecDocument) | string;
  /** Files to plant in the work directory (path relative to it → content). */
  files?: Record<string, string>;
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

async function rig(options: RigOptions = {}): Promise<Rig> {
  await writeThread(fx, options.thread ?? BASE_THREAD);
  const project = options.project ?? fakeProject();
  const ctx = await newRun(fx, { project });
  await fx.tasks.update(ctx.task.id, {
    ...(options.sketch !== undefined ? { sketch: options.sketch } : {}),
    ...(options.signoff !== undefined ? { signoff: options.signoff } : {}),
  });
  ctx.task = await fx.tasks.read(ctx.task.id);
  const work = createWorkDir(fx.home, ctx.task.id);
  ctx.work = work;
  ctx.factory = factoryConfig(fx);
  const channel = recordingChannel(fx.channel);
  ctx.channel = channel;
  const agents = scriptedAgents();
  ctx.agents = agents;
  if (options.slot !== undefined) await work.write('sketches', renderSketchesSlot(options.slot));
  if (options.spec !== undefined) {
    await work.write('spec', typeof options.spec === 'string' ? options.spec : renderSpecSlot(options.spec(ctx.task.id)));
  }
  for (const [name, content] of Object.entries(options.files ?? {})) {
    const target = join(work.path, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  return { ctx, channel, agents, taskId: ctx.task.id, project };
}

/** The first entry of a gate; writes `suspended.json` as the runner does for an accepted suspend. */
async function firstEntry(step: Step, r: Rig): Promise<{ result: StepResult; postedAt: string }> {
  const result = await step.run(r.ctx);
  assert.equal(result.kind, 'suspend', JSON.stringify(result));
  assert.ok(result.kind === 'suspend' && result.postedAt !== undefined);
  await writeSuspended(r.ctx.work!, {
    step: step.name,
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

/** A new run of the rig's task that starts at the gate after `answers` were added to the thread. */
async function resume(step: Step, r: Rig, answers: ThreadMessage[], script?: AgentScript): Promise<Resumed> {
  if (answers.length > 0) await appendThread(fx, ...answers);
  const ctx = await newRun(fx, { taskId: r.taskId, project: r.project });
  ctx.work = createWorkDir(fx.home, r.taskId);
  ctx.factory = factoryConfig(fx);
  const channel = recordingChannel(fx.channel);
  ctx.channel = channel;
  const agents = scriptedAgents();
  if (script !== undefined) agents.queue('sign-off', script);
  ctx.agents = agents;
  const result = await step.run(ctx);
  return { ctx, agents, channel, result };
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

  it('howToAnswer: the option number with options, go otherwise', () => {
    assert.equal(howToAnswer([1, 2]), 'Mention me with the option number, *no-go*, or what to change.');
    assert.equal(howToAnswer([]), 'Mention me with *go*, *no-go*, or what to change.');
  });

  it('gateMessage: the ping, the text, a blank line, how to answer; no ping for an unknown requester', () => {
    assert.equal(gateMessage('FAC-1: body\n\n', 'U9', []), '<@U9> FAC-1: body\n\nMention me with *go*, *no-go*, or what to change.');
    assert.equal(gateMessage('FAC-1: body', undefined, [1, 2]), 'FAC-1: body\n\nMention me with the option number, *no-go*, or what to change.');
  });

  it('effectiveDecision: with options an approve needs a valid number', () => {
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 2 }, [1, 2, 3]), { decision: 'approve', option: 2 });
    assert.deepEqual(effectiveDecision({ decision: 'approve' }, [1, 2, 3]), { decision: 'none' });
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 7 }, [1, 2, 3]), { decision: 'none', invalidOption: 7 });
  });

  it('effectiveDecision: go/no-go: an approve carries no option, whatever number the agent gave', () => {
    assert.deepEqual(effectiveDecision({ decision: 'approve' }, []), { decision: 'approve' });
    assert.deepEqual(effectiveDecision({ decision: 'approve', option: 3 }, []), { decision: 'approve' });
  });

  it('effectiveDecision: a revise without feedback or quote is none; reject and none pass', () => {
    assert.deepEqual(effectiveDecision({ decision: 'revise', feedback: '  ' }, [1, 2]), { decision: 'none' });
    assert.deepEqual(effectiveDecision({ decision: 'revise', feedback: 'bigger' }, [1, 2]), { decision: 'revise' });
    assert.deepEqual(effectiveDecision({ decision: 'revise', quote: 'make it bigger' }, []), { decision: 'revise' });
    assert.deepEqual(effectiveDecision({ decision: 'reject' }, []), { decision: 'reject' });
    assert.deepEqual(effectiveDecision({ decision: 'none' }, []), { decision: 'none' });
  });

  it('reminderMessage: options name the numbers; an invalid number is named; go/no-go asks for go', () => {
    assert.equal(
      reminderMessage('FAC-12', [1, 2, 3]),
      'FAC-12: still waiting for sign-off — mention me with the option number (1, 2 or 3), *no-go*, or what to change.',
    );
    assert.equal(
      reminderMessage('FAC-12', [1, 2, 3], 7),
      'FAC-12: there is no option 7 — mention me with the option number (1, 2 or 3), *no-go*, or what to change.',
    );
    assert.equal(reminderMessage('FAC-12', []), 'FAC-12: still waiting for sign-off — mention me with *go*, *no-go*, or what to change.');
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

  it('roundNoun, noSignoffReason and waitingForText name the subject\'s rounds', () => {
    assert.equal(roundNoun('plan'), 'plan');
    assert.equal(roundNoun('sketches'), 'sketch');
    assert.equal(noSignoffReason(3, 'plan'), 'no sign-off after 3 plan rounds');
    assert.equal(noSignoffReason(2, 'sketch'), 'no sign-off after 2 sketch rounds');
    assert.equal(waitingForText('plan', 2), 'sign-off of plan round 2');
    assert.equal(waitingForText('sketches', 1), 'sign-off of sketch round 1');
  });

  it('subjectKindText: the plan is go/no-go; sketches name their options', () => {
    assert.match(subjectKindText('plan', 2, []), /^The plan \(solution design\) for the task, round 2\. There are no options to pick/);
    assert.match(subjectKindText('sketches', 1, [1, 2]), /^Sketch round 1: options 1 or 2\. The answer picks one by number/);
    assert.match(subjectKindText('sketches', 1, []), /^Sketch round 1: ONE mock-up \(option 1\)\. There are no options to pick/);
  });

  it('specFileName is <ID>-spec-round-<k>.md', () => {
    assert.equal(specFileName('FAC-12', 2), 'FAC-12-spec-round-2.md');
  });
});

describe('planSubjectText (FACTORY_SPEC §4.5 plan-sign-off)', () => {
  const task = { id: 'FAC-12', title: 'Greet the whole world' };

  it('the heading line, then Summary, Implications, Risks and Changes under bold headings', () => {
    const spec = parseSpecSlot(renderSpecSlot(specDoc('FAC-12', 2)));
    assert.equal(
      planSubjectText(task, spec, 2),
      [
        'FAC-12: plan for "Greet the whole world" — round 2. I start once you sign off.',
        '',
        '*Summary*',
        'Return the whole-world greeting. SUMMARY-MARKER',
        '',
        '*Implications*',
        'Callers see the new text.',
        '',
        '*Risks*',
        'None found.',
        '',
        '*Changes*',
        '- `src/greet.js` — return the new greeting',
      ].join('\n'),
    );
  });

  it('a section longer than the limit is cut, pointing at the attached spec', () => {
    const long = 'y'.repeat(MAX_SPEC_SECTION_CHARS + 200);
    const text = planSubjectText(task, parseSpecSlot(renderSpecSlot(specDoc('FAC-12', 1, { risks: long }))), 1);
    assert.ok(text.includes(`${'y'.repeat(MAX_SPEC_SECTION_CHARS)}\n… (cut; the full spec is attached)`), text.slice(-200));
    assert.ok(!text.includes('y'.repeat(MAX_SPEC_SECTION_CHARS + 1)));
    assert.equal(MAX_SPEC_SECTION_CHARS, 1500);
  });

  it('a document without those sections says the spec is attached', () => {
    const text = planSubjectText(task, parseSpecSlot('# Our design\n\n## Notes\nProse.\n'), 1);
    assert.equal(text, 'FAC-12: plan for "Greet the whole world" — round 1. I start once you sign off.\n\nThe spec is attached.');
  });
});

// ---- the gate step, through a test definition ----

const TEST_CRITERION = { method: 'human' as const, text: 'TEST-GATE-CRITERION' };

/** A gate definition for the generic behaviour: go/no-go unless `options` says otherwise. */
function testGate(overrides: Partial<SignOffGate> = {}): SignOffGate {
  return {
    name: 'test-gate',
    slot: 'signoff-plan',
    subject: 'plan',
    revise: 'test-subject',
    applies: (task) => task.signoff === true,
    roundOf: async () => 2,
    options: async () => [],
    post: async ({ task }: GateInput) => ({ text: `${task.id}: TEST-SUBJECT-MARKER`, files: [] }),
    approved: async (_input: GateInput, d: GateApproval) => ({
      slotBody: `APPROVED by ${d.by} option ${d.option ?? '-'} when ${d.when} link ${d.link} quote ${d.quote}`,
      criteria: [TEST_CRITERION, { method: 'test', text: DEFAULT_CRITERIA[0]!.text }],
      log: `test-gate: approved by ${d.by}`,
    }),
    ...overrides,
  };
}

describe('createSignOffGate — when it runs (FACTORY_SPEC §4.5)', () => {
  it('a gate that does not apply: continues, posts nothing, needs no work directory', async () => {
    const gate = createSignOffGate(testGate());
    for (const signoff of [false, undefined]) {
      const r = await rig(signoff === undefined ? {} : { signoff });
      delete r.ctx.work;
      assert.deepEqual(await gate.run(r.ctx), { kind: 'continue' });
      assert.equal(r.channel.sent.length, 0);
    }
  });

  it('a filled slot: continues, posts nothing, calls no agent', async () => {
    const r = await rig({ signoff: true });
    await r.ctx.work!.write('signoff-plan', 'already approved');
    assert.deepEqual(await createSignOffGate(testGate()).run(r.ctx), { kind: 'continue' });
    assert.equal(r.channel.sent.length, 0);
    assert.equal(r.agents.calls.length, 0);
  });

  it('applies and the slot is empty, but no work directory: throws', async () => {
    const r = await rig({ signoff: true });
    delete r.ctx.work;
    await assert.rejects(createSignOffGate(testGate()).run(r.ctx), /test-gate: no work directory/);
  });

  it('the step carries the gate\'s name', () => {
    assert.equal(createSignOffGate(testGate()).name, 'test-gate');
    assert.equal(planSignOffStep.name, 'plan-sign-off');
    assert.equal(sketchSignOffStep.name, 'sketch-sign-off');
  });
});

describe('createSignOffGate — first entry posts and suspends (FACTORY_SPEC §4.5)', () => {
  it('posts the gate\'s text with the requester\'s ping and the go/no-go line, as a live mention', async () => {
    const r = await rig({ signoff: true });
    const result = await createSignOffGate(testGate()).run(r.ctx);
    assert.equal(r.channel.sent.length, 1);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'post');
    assert.equal(sent.text, `<@${REQUESTER}> ${r.taskId}: TEST-SUBJECT-MARKER\n\nMention me with *go*, *no-go*, or what to change.`);
    assert.deepEqual(sent.options, { mentions: [REQUESTER] });
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of plan round 2', postedAt: sent.ts, round: 2 });
    assert.equal(r.agents.calls.length, 0);
  });

  it('writes the artifact <gate name> phase posted', async () => {
    const r = await rig({ signoff: true });
    await createSignOffGate(testGate()).run(r.ctx);
    const artifact = await r.ctx.run.read<SignOffArtifact>('test-gate');
    assert.deepEqual(artifact, { phase: 'posted', subject: 'plan', round: 2, postedAt: r.channel.sent[0]!.ts, requester: REQUESTER });
  });

  it('a gate with options asks for the option number; one with files posts them with postFiles', async () => {
    const r = await rig({ signoff: true });
    const file = join(r.ctx.work!.path, 'a.png');
    const gate = createSignOffGate(
      testGate({ options: async () => [1, 2], post: async () => ({ text: 'BODY', files: [{ path: file, title: 'A' }] }) }),
    );
    await gate.run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'postFiles');
    assert.deepEqual(sent.files, [{ path: file, title: 'A' }]);
    assert.equal(sent.text, `<@${REQUESTER}> BODY\n\nMention me with the option number, *no-go*, or what to change.`);
    assert.deepEqual(sent.options, { mentions: [REQUESTER] });
  });

  it('an unknown requester: no ping, no mentions', async () => {
    const r = await rig({ signoff: true, thread: [BASE_THREAD[0]!] });
    await createSignOffGate(testGate()).run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.ok(sent.text.startsWith(`${r.taskId}: TEST-SUBJECT-MARKER`), sent.text);
    assert.deepEqual(sent.options, {});
  });

  it('a suspended.json of another step, or without postedAt, is a first entry', async () => {
    for (const suspended of [
      { step: 'other-gate', waitingFor: 'x', postedAt: '1734251100.000100' },
      { step: 'test-gate', waitingFor: 'x' },
    ]) {
      const r = await rig({ signoff: true });
      await writeSuspended(r.ctx.work!, suspended);
      const result = await createSignOffGate(testGate()).run(r.ctx);
      assert.equal(result.kind, 'suspend');
      assert.equal(r.channel.sent.length, 1);
      assert.equal(r.agents.calls.length, 0);
    }
  });
});

describe('createSignOffGate — resume (FACTORY_SPEC §4.5)', () => {
  const gate = createSignOffGate(testGate());

  async function posted(project?: ProjectConfig): Promise<{ r: Rig; postedAt: string }> {
    const r = await rig({ signoff: true, ...(project !== undefined ? { project } : {}) });
    const { postedAt } = await firstEntry(gate, r);
    return { r, postedAt };
  }

  describe('approve', () => {
    let r: Rig;
    let postedAt: string;
    let resumed: Resumed;
    let answerTs: string;

    before(async () => {
      ({ r, postedAt } = await posted());
      answerTs = tsPlus(postedAt, 2);
      resumed = await resume(
        gate,
        r,
        [
          // Same ts as the subject message: not after it.
          { ts: postedAt, user: 'U9', text: 'AT-POSTED-MARKER' },
          { ts: tsPlus(postedAt, 1), user: 'U3', text: 'nice' },
          { ts: answerTs, user: 'U2', text: '<@UBOT> go ahead' },
        ],
        decision({ decision: 'approve', by: 'U2', quote: 'go ahead' }),
      );
    });

    it('continues', () => {
      assert.deepEqual(resumed.result, { kind: 'continue' });
    });

    it('asks the sign-off agent without tools and the default model, as the gate: transcript agent-<gate>.jsonl', () => {
      assert.equal(resumed.agents.calls.length, 1);
      const req = resumed.agents.calls[0]!;
      assert.equal(req.step, 'sign-off');
      assert.equal(req.access, 'none');
      assert.equal(req.cwd, undefined);
      assert.equal(req.model, 'haiku');
      assert.equal(normPath(req.transcriptPath), normPath(join(resumed.ctx.run.path, 'agent-test-gate.jsonl')));
      assert.equal(hasPlaceholder(req.prompt), false);
      assert.equal(hasPlaceholder(req.system), false);
    });

    it('classifies only the messages after postedAt; the subject (without the ping) is a data block', () => {
      const req = resumed.agents.calls[0]!;
      const messages = JSON.parse(dataBlocks(req.prompt, 'messages')[0] ?? '[]') as ThreadMessage[];
      assert.deepEqual(messages.map((m) => m.text), ['nice', '<@UBOT> go ahead']);
      assert.ok(!req.prompt.includes('AT-POSTED-MARKER'));
      assert.ok(!req.prompt.includes(BASE_THREAD[1]!.text), 'messages before the subject are not classified');
      assert.deepEqual(dataBlocks(req.prompt, 'subject'), [`${r.taskId}: TEST-SUBJECT-MARKER\n\nMention me with *go*, *no-go*, or what to change.`]);
      assert.ok(req.prompt.includes('The plan (solution design) for the task, round 2.'), 'the subject kind');
    });

    it('writes the gate\'s slot body from the approval: by, when, link and quote of the deciding message', async () => {
      assert.equal(
        await r.ctx.work!.read('signoff-plan'),
        `APPROVED by U2 option - when ${tsToIso(answerTs)} link ${slackMessageLink('C0123ABCD', answerTs, TS1)} quote go ahead`,
      );
    });

    it('appends the gate\'s criteria the task lacks, after the existing ones', async () => {
      const task = await fx.tasks.read(r.taskId);
      assert.deepEqual(task.acceptance.map(({ method, text }) => ({ method, text })), [...DEFAULT_CRITERIA, TEST_CRITERION]);
    });

    it('logs the gate\'s line', async () => {
      assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('test-gate: approved by U2'));
    });

    it('writes the artifact phase resumed with the decision; posts nothing', async () => {
      const artifact = await resumed.ctx.run.read<SignOffArtifact>('test-gate');
      assert.ok(artifact.phase === 'resumed');
      assert.equal(artifact.decision, 'approve');
      assert.equal(artifact.option, undefined);
      assert.equal(artifact.messages, 2);
      assert.equal(artifact.postedAt, postedAt);
      assert.equal(artifact.round, 2);
      assert.equal(resumed.channel.sent.length, 0);
    });
  });

  it('revise: logs "<gate>: round <k> to revise — <feedback>", rewinds to the gate\'s revise step with budget false', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(
      gate,
      r,
      [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'only the README' }],
      decision({ decision: 'revise', feedback: 'Change only the README.', by: 'U2', quote: 'only the README' }),
    );
    assert.deepEqual(res.result, { kind: 'rewind', to: 'test-subject', findings: 'Change only the README.', budget: false });
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('test-gate: round 2 to revise — Change only the README.'));
    assert.equal(await r.ctx.work!.filled('signoff-plan'), false);
  });

  it('revise without feedback: the quote is the findings', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'smaller please' }], decision({ decision: 'revise', by: 'U2', quote: 'smaller please' }));
    assert.deepEqual(res.result, { kind: 'rewind', to: 'test-subject', findings: 'smaller please', budget: false });
  });

  it('revise at round limits.revision-rounds aborts "no sign-off after <n> plan rounds" with the feedback as detail', async () => {
    const { r, postedAt } = await posted(fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 2 } }));
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'again' }], decision({ decision: 'revise', feedback: 'Again, smaller.', by: 'U2', quote: 'again' }));
    assert.deepEqual(res.result, { kind: 'abort', reason: 'no sign-off after 2 plan rounds', detail: 'Again, smaller.' });
  });

  it('revise below the limit (round 2 of 3) rewinds', async () => {
    const { r, postedAt } = await posted(fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 3 } }));
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'again' }], decision({ decision: 'revise', feedback: 'Again.', by: 'U2', quote: 'again' }));
    assert.equal(res.result.kind, 'rewind');
  });

  it('reject: stops with the quote and status discarded', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'no-go, drop it' }], decision({ decision: 'reject', by: 'U2', quote: 'no-go, drop it' }));
    assert.deepEqual(res.result, { kind: 'stop', reason: 'no-go, drop it', status: 'discarded' });
  });

  it('none: posts the reminder and suspends again with the same postedAt and round', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'what does it change?' }], decision({ decision: 'none' }));
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of plan round 2', postedAt, round: 2 });
    assert.deepEqual(res.channel.sent.map((s) => s.text), [reminderMessage(r.taskId, [])]);
    assert.equal(await r.ctx.work!.filled('signoff-plan'), false);
  });

  it('a message naming another task is not an answer (FAC-30)', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: `<@UBOT> go ${r.taskId === 'FAC-2' ? 'FAC-9' : 'FAC-2'}` }]);
    assert.equal(res.agents.calls.length, 0);
    assert.equal(res.result.kind, 'suspend');
    assert.equal(res.channel.sent.length, 1);
  });

  it('a message naming this task is an answer (FAC-30)', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: `<@UBOT> go ${r.taskId}` }], decision({ decision: 'approve', by: 'U2', quote: 'go' }));
    assert.equal(res.agents.calls.length, 1);
  });

  it('no message after postedAt: none without an agent call', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, []);
    assert.equal(res.agents.calls.length, 0);
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of plan round 2', postedAt, round: 2 });
    assert.equal(res.channel.sent.length, 1);
    const artifact = await res.ctx.run.read<SignOffArtifact>('test-gate');
    assert.ok(artifact.phase === 'resumed' && artifact.messages === 0 && artifact.agent === undefined && artifact.decision === 'none');
  });

  it('an agent abort is an abort', async () => {
    const { r, postedAt } = await posted();
    const res = await resume(gate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'x' }], { kind: 'abort', reason: 'unreadable' });
    assert.ok(res.result.kind === 'abort' && res.result.reason.includes('unreadable'));
  });

  it('with options: an approve with a number no option has is none, and the reminder names it', async () => {
    const optionsGate = createSignOffGate(testGate({ options: async () => [1, 2, 3] }));
    const r = await rig({ signoff: true });
    const { postedAt } = await firstEntry(optionsGate, r);
    const res = await resume(optionsGate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'option 7' }], decision({ decision: 'approve', option: 7, by: 'U2', quote: 'option 7' }));
    assert.equal(res.result.kind, 'suspend');
    assert.deepEqual(res.channel.sent.map((s) => s.text), [
      `${r.taskId}: there is no option 7 — mention me with the option number (1, 2 or 3), *no-go*, or what to change.`,
    ]);
    const artifact = await res.ctx.run.read<SignOffArtifact>('test-gate');
    assert.ok(artifact.phase === 'resumed' && artifact.decision === 'none', JSON.stringify(artifact));
  });

  it('with options: the approval carries the picked option', async () => {
    const optionsGate = createSignOffGate(testGate({ options: async () => [1, 2] }));
    const r = await rig({ signoff: true });
    const { postedAt } = await firstEntry(optionsGate, r);
    await resume(optionsGate, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: '2' }], decision({ decision: 'approve', option: 2, by: 'U2', quote: '2' }));
    assert.match((await r.ctx.work!.read('signoff-plan')) ?? '', /^APPROVED by U2 option 2 /);
  });
});

describe('createSignOffGate — the bot\'s own messages are not answers (FACTORY_SPEC §4.5, §3)', () => {
  it('with the Slack channel, only the bot\'s messages after postedAt: no agent call, a reminder, suspended again', async () => {
    const OWN_USER = 'U0FACTORY';
    const OWN_BOT = 'B0FACTORY';
    const postedAt = '1734252000.000100';
    const posted: { text?: string }[] = [];
    const page = [
      { ts: TS1, user: 'U1', text: 'The greeting is dull.' },
      { ts: TS2, user: REQUESTER, text: 'Make it address the whole world.' },
      { ts: postedAt, user: OWN_USER, bot_id: OWN_BOT, text: 'plan for' },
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
      reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
      files: { uploadV2: async () => ({ ok: true, files: [] }) },
    } as unknown as SlackWebApi;

    const r = await rig({ signoff: true, spec: (id) => specDoc(id) });
    const suspended = { step: 'plan-sign-off', waitingFor: 'sign-off of plan round 1', postedAt, round: 1 };
    await writeSuspended(r.ctx.work!, suspended);
    r.ctx.channel = createSlackChannel(client);
    const result = await planSignOffStep.run(r.ctx);
    assert.equal(r.agents.calls.length, 0);
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of plan round 1', postedAt, round: 1 });
    assert.equal(posted.length, 1);
    assert.match(posted[0]?.text ?? '', /still waiting for sign-off/);
    assert.deepEqual(await readSuspended(r.ctx.work!), suspended);
  });
});

// ---- plan-sign-off ----

describe('plan-sign-off — when it runs (FACTORY_SPEC §4.5)', () => {
  it('the definition: slot signoff-plan, subject plan, revises plan, go/no-go', async () => {
    assert.equal(planSignOffGate.name, 'plan-sign-off');
    assert.equal(planSignOffGate.slot, 'signoff-plan');
    assert.equal(planSignOffGate.subject, 'plan');
    assert.equal(planSignOffGate.revise, 'plan');
    const r = await rig({ signoff: true, spec: (id) => specDoc(id) });
    assert.deepEqual(await planSignOffGate.options({ ctx: r.ctx, task: r.ctx.task, work: r.ctx.work! }), []);
  });

  it('applies only on signoff: yes — not for no, undecided, or a sketch', async () => {
    for (const fields of [{ signoff: false }, {}, { sketch: 'options' as const }, { sketch: 'single' as const, signoff: false }]) {
      const r = await rig({ ...fields, spec: (id) => specDoc(id) });
      assert.deepEqual(await planSignOffStep.run(r.ctx), { kind: 'continue' }, JSON.stringify(fields));
      assert.equal(r.channel.sent.length, 0);
    }
  });

  it('a filled signoff-plan: continues; a filled signoff-sketches does not count', async () => {
    const r = await rig({ signoff: true, spec: (id) => specDoc(id) });
    await r.ctx.work!.write('signoff-sketches', renderSignoffSlot({ subject: 'sketches', round: 1, option: 1, by: 'U2', when: '2026-12-16T10:00:00Z', link: '', quote: '1' }));
    assert.equal((await planSignOffStep.run(r.ctx)).kind, 'suspend');
    const s = await rig({ signoff: true, spec: (id) => specDoc(id) });
    await s.ctx.work!.write('signoff-plan', renderSignoffSlot({ subject: 'plan', round: 1, by: 'U2', when: '2026-12-16T10:00:00Z', link: '', quote: 'go' }));
    assert.deepEqual(await planSignOffStep.run(s.ctx), { kind: 'continue' });
    assert.equal(s.channel.sent.length, 0);
  });

  it('signoff yes with an empty spec slot: throws', async () => {
    const r = await rig({ signoff: true });
    await assert.rejects(planSignOffStep.run(r.ctx), /plan-sign-off: the spec slot is empty/);
  });
});

describe('plan-sign-off — first entry posts the plan with the spec attached (FACTORY_SPEC §4.5)', () => {
  let r: Rig;
  let result: StepResult;

  before(async () => {
    r = await rig({ signoff: true, spec: (id) => specDoc(id, 2) });
    result = await planSignOffStep.run(r.ctx);
  });

  it('posts the plan message (ping, heading line, Summary, Implications, Risks, Changes, go/no-go line), then the Go/Abandon button message', () => {
    assert.equal(r.channel.sent.length, 2);
    const buttons = r.channel.sent[1]!;
    assert.equal(buttons.kind, 'post');
    assert.deepEqual((buttons.options?.buttons ?? []).map((b) => b.label), ['Go', 'Abandon']);
    const ids = (buttons.options?.buttons ?? []).map((b) => b.actionId);
    assert.deepEqual(ids, ['factory.plan.go', 'factory.plan.abandon']);
    assert.deepEqual(JSON.parse(buttons.options?.buttons?.[0]?.value ?? '{}'), { task: r.taskId, postedAt: r.channel.sent[0]!.ts });
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'postFiles');
    assert.equal(
      sent.text,
      [
        `<@${REQUESTER}> ${r.taskId}: plan for "Greet the whole world" — round 2. I start once you sign off.`,
        '',
        '*Summary*',
        'Return the whole-world greeting. SUMMARY-MARKER',
        '',
        '*Implications*',
        'Callers see the new text.',
        '',
        '*Risks*',
        'None found.',
        '',
        '*Changes*',
        '- `src/greet.js` — return the new greeting',
        '',
        'Mention me with *go*, *no-go*, or what to change.',
      ].join('\n'),
    );
    assert.ok(!sent.text.includes('DESIGN-MARKER'), 'the design is in the attached spec only');
    assert.deepEqual(sent.options, { mentions: [REQUESTER] });
  });

  it('attaches a copy of the spec slot as <work>/spec/<ID>-spec-round-<k>.md titled "<ID> spec, round <k>"', async () => {
    const files = r.channel.sent[0]!.files ?? [];
    const expected = join(r.ctx.work!.path, 'spec', `${r.taskId}-spec-round-2.md`);
    assert.deepEqual(files.map((f) => ({ path: normPath(f.path), title: f.title })), [{ path: normPath(expected), title: `${r.taskId} spec, round 2` }]);
    assert.equal(await readFile(expected, 'utf8'), renderSpecSlot(specDoc(r.taskId, 2)));
  });

  it('suspends waiting for "sign-off of plan round 2" with postedAt and the round', () => {
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of plan round 2', postedAt: r.channel.sent[0]!.ts, round: 2 });
  });

  it('writes the artifact plan-sign-off phase posted', async () => {
    assert.deepEqual(await r.ctx.run.read<SignOffArtifact>('plan-sign-off'), {
      phase: 'posted',
      subject: 'plan',
      round: 2,
      postedAt: r.channel.sent[0]!.ts,
      requester: REQUESTER,
    });
  });
});

describe('plan-sign-off — an attached spec (FACTORY_SPEC §4.5, §6)', () => {
  it('round 1; the posted copy is the attached document; the text says the spec is attached', async () => {
    const r = await rig({ signoff: true });
    const doc = join(fx.root, `design-${r.taskId}.md`);
    const content = '# Our design\n\nATTACHED-DESIGN-MARKER\n';
    await writeFile(doc, content, 'utf8');
    await r.ctx.work!.attach('spec', doc);
    const result = await planSignOffStep.run(r.ctx);
    assert.ok(result.kind === 'suspend' && result.round === 1 && result.waitingFor === 'sign-off of plan round 1', JSON.stringify(result));
    const sent = r.channel.sent[0]!;
    assert.equal(
      sent.text,
      `<@${REQUESTER}> ${r.taskId}: plan for "Greet the whole world" — round 1. I start once you sign off.\n\nThe spec is attached.\n\nMention me with *go*, *no-go*, or what to change.`,
    );
    const copy = join(r.ctx.work!.path, 'spec', `${r.taskId}-spec-round-1.md`);
    assert.deepEqual((sent.files ?? []).map((f) => normPath(f.path)), [normPath(copy)]);
    assert.equal(await readFile(copy, 'utf8'), content);
  });
});

describe('plan-sign-off — resume (FACTORY_SPEC §4.5)', () => {
  async function postedPlan(project?: ProjectConfig, round = 1): Promise<{ r: Rig; postedAt: string }> {
    const r = await rig({ signoff: true, spec: (id) => specDoc(id, round), ...(project !== undefined ? { project } : {}) });
    const { postedAt } = await firstEntry(planSignOffStep, r);
    return { r, postedAt };
  }

  it('the agent sees the plan subject (without the ping) and a go/no-go subject kind', async () => {
    const { r, postedAt } = await postedPlan();
    const res = await resume(planSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'go' }], decision({ decision: 'approve', by: 'U2', quote: 'go' }));
    const req = res.agents.calls[0]!;
    assert.equal(req.step, 'sign-off');
    assert.equal(normPath(req.transcriptPath), normPath(join(res.ctx.run.path, 'agent-plan-sign-off.jsonl')));
    const subject = dataBlocks(req.prompt, 'subject')[0] ?? '';
    assert.ok(subject.startsWith(`${r.taskId}: plan for "Greet the whole world" — round 1.`), subject);
    assert.ok(subject.includes('SUMMARY-MARKER'));
    assert.ok(req.prompt.includes('There are no options to pick: the answer is go or no-go, or what to change.'));
  });

  it('approve ("go"): fills signoff-plan with subject plan and the plan round, adds no criterion, logs the gate line', async () => {
    const { r, postedAt } = await postedPlan(undefined, 2);
    const answerTs = tsPlus(postedAt, 3);
    const res = await resume(planSignOffStep, r, [{ ts: answerTs, user: 'U2', text: '<@UBOT> go' }], decision({ decision: 'approve', by: 'U2', quote: 'go' }));
    assert.deepEqual(res.result, { kind: 'continue' });
    assert.deepEqual(parseSignoffSlot((await r.ctx.work!.read('signoff-plan')) ?? ''), {
      subject: 'plan',
      round: 2,
      by: 'U2',
      when: tsToIso(answerTs),
      link: slackMessageLink('C0123ABCD', answerTs, TS1),
      quote: 'go',
    });
    assert.equal(await r.ctx.work!.filled('signoff-sketches'), false);
    const task = await fx.tasks.read(r.taskId);
    assert.equal(task.acceptance.length, DEFAULT_CRITERIA.length);
    assert.ok(logTexts(task).includes('plan-sign-off: plan round 2 approved by U2'), logTexts(task).join('\n'));
    const artifact = await res.ctx.run.read<SignOffArtifact>('plan-sign-off');
    assert.ok(artifact.phase === 'resumed' && artifact.decision === 'approve' && artifact.round === 2);
  });

  it('revise: rewinds to plan with the feedback and budget false; logged', async () => {
    const { r, postedAt } = await postedPlan();
    const res = await resume(
      planSignOffStep,
      r,
      [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'keep the old greeting as a fallback' }],
      decision({ decision: 'revise', feedback: 'Keep the old greeting as a fallback.', by: 'U2', quote: 'keep the old greeting as a fallback' }),
    );
    assert.deepEqual(res.result, { kind: 'rewind', to: 'plan', findings: 'Keep the old greeting as a fallback.', budget: false });
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('plan-sign-off: round 1 to revise — Keep the old greeting as a fallback.'));
    assert.equal(await r.ctx.work!.filled('signoff-plan'), false);
  });

  it('revise of plan round <limit>: aborts "no sign-off after <n> plan rounds"', async () => {
    const project = fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 2 } });
    const { r, postedAt } = await postedPlan(project, 2);
    const res = await resume(planSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'again' }], decision({ decision: 'revise', feedback: 'Again.', by: 'U2', quote: 'again' }));
    assert.deepEqual(res.result, { kind: 'abort', reason: 'no sign-off after 2 plan rounds', detail: 'Again.' });
  });

  it('reject ("no-go"): stops and discards', async () => {
    const { r, postedAt } = await postedPlan();
    const res = await resume(planSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'no-go' }], decision({ decision: 'reject', by: 'U2', quote: 'no-go' }));
    assert.deepEqual(res.result, { kind: 'stop', reason: 'no-go', status: 'discarded' });
  });

  it('an approve naming an option is still a go: plan-sign-off has no options', async () => {
    const { r, postedAt } = await postedPlan();
    const res = await resume(planSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'go, option 3' }], decision({ decision: 'approve', option: 3, by: 'U2', quote: 'go, option 3' }));
    assert.deepEqual(res.result, { kind: 'continue' });
    assert.equal(parseSignoffSlot((await r.ctx.work!.read('signoff-plan')) ?? '')?.option, undefined);
  });

  it('none: the go/no-go reminder', async () => {
    const { r, postedAt } = await postedPlan();
    const res = await resume(planSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'hm' }], decision({ decision: 'none' }));
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of plan round 1', postedAt, round: 1 });
    assert.deepEqual(res.channel.sent.map((s) => s.text), [`${r.taskId}: still waiting for sign-off — mention me with *go*, *no-go*, or what to change.`]);
  });
});

// ---- sketch-sign-off ----

/** A sketches rig with THREE posted by sketch-sign-off. */
async function postedThree(project?: ProjectConfig): Promise<{ r: Rig; postedAt: string }> {
  const r = await rig({ sketch: 'options', slot: THREE, files: THREE_FILES, ...(project !== undefined ? { project } : {}) });
  const { postedAt } = await firstEntry(sketchSignOffStep, r);
  return { r, postedAt };
}

describe('sketch-sign-off — when it runs (FACTORY_SPEC §4.5)', () => {
  it('the definition: slot signoff-sketches, subject sketches, revises sketch', () => {
    assert.equal(sketchSignOffGate.name, 'sketch-sign-off');
    assert.equal(sketchSignOffGate.slot, 'signoff-sketches');
    assert.equal(sketchSignOffGate.subject, 'sketches');
    assert.equal(sketchSignOffGate.revise, 'sketch');
  });

  it('applies on sketch single or options, whatever signoff says; not on none or undecided', async () => {
    for (const fields of [{ sketch: 'none' as const, signoff: true }, { signoff: true }, {}]) {
      const r = await rig(fields);
      delete r.ctx.work;
      assert.deepEqual(await sketchSignOffStep.run(r.ctx), { kind: 'continue' }, JSON.stringify(fields));
    }
    const r = await rig({ sketch: 'options', signoff: false, slot: THREE, files: THREE_FILES });
    assert.equal((await sketchSignOffStep.run(r.ctx)).kind, 'suspend');
  });

  it('a filled signoff-sketches: continues; a filled signoff-plan does not count', async () => {
    const r = await rig({ sketch: 'options', slot: THREE, files: THREE_FILES });
    await r.ctx.work!.write('signoff-sketches', renderSignoffSlot({ subject: 'sketches', round: 1, option: 1, by: 'U2', when: '2026-12-16T10:00:00Z', link: '', quote: '1' }));
    assert.deepEqual(await sketchSignOffStep.run(r.ctx), { kind: 'continue' });
    assert.equal(r.channel.sent.length, 0);
    const s = await rig({ sketch: 'options', slot: THREE, files: THREE_FILES });
    await s.ctx.work!.write('signoff-plan', renderSignoffSlot({ subject: 'plan', round: 1, by: 'U2', when: '2026-12-16T10:00:00Z', link: '', quote: 'go' }));
    assert.equal((await sketchSignOffStep.run(s.ctx)).kind, 'suspend');
  });

  it('a sketch task whose sketches slot is empty: throws', async () => {
    const r = await rig({ sketch: 'options' });
    await assert.rejects(sketchSignOffStep.run(r.ctx), /sketch-sign-off: the sketches slot is empty or unreadable/);
  });
});

describe('sketch-sign-off — first entry posts the sketches and suspends (FACTORY_SPEC §4.5)', () => {
  let r: Rig;
  let result: StepResult;

  before(async () => {
    r = await rig({ sketch: 'options', slot: THREE, files: THREE_FILES });
    result = await sketchSignOffStep.run(r.ctx);
  });

  it('posts one message with the pictures attached, each titled "<n>. <title>"', () => {
    assert.equal(r.channel.sent.length, 1);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'postFiles');
    assert.deepEqual(
      (sent.files ?? []).map((f) => ({ path: normPath(f.path), title: f.title })),
      [
        { path: normPath(join(r.ctx.work!.path, 'sketches/round-1/1.png')), title: '1. Card' },
        { path: normPath(join(r.ctx.work!.path, 'sketches/round-1/3.png')), title: '3. Banner' },
      ],
    );
  });

  it('the text pings the requester, lists the options, shows the md option inline and ends with how to answer', () => {
    assert.equal(
      r.channel.sent[0]!.text,
      [
        `<@${REQUESTER}> ${r.taskId}: sketches for "Greet the whole world" — round 1, 3 options. I build it once you sign off.`,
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
    assert.deepEqual(r.channel.sent[0]!.options, { mentions: [REQUESTER] });
  });

  it('suspends waiting for "sign-off of sketch round 1" with postedAt and the round', () => {
    assert.deepEqual(result, { kind: 'suspend', waitingFor: 'sign-off of sketch round 1', postedAt: r.channel.sent[0]!.ts, round: 1 });
  });

  it('writes the artifact sketch-sign-off phase posted', async () => {
    assert.deepEqual(await r.ctx.run.read<SignOffArtifact>('sketch-sign-off'), {
      phase: 'posted',
      subject: 'sketches',
      round: 1,
      postedAt: r.channel.sent[0]!.ts,
      requester: REQUESTER,
    });
  });
});

describe('sketch-sign-off — single and long md (FACTORY_SPEC §4.5)', () => {
  it('md-only single goes as one plain post asking for go', async () => {
    const r = await rig({ sketch: 'single', slot: SINGLE, files: { 'sketches/round-1/1.md': 'THE-DESIGN' } });
    await sketchSignOffStep.run(r.ctx);
    const sent = r.channel.sent[0]!;
    assert.equal(sent.kind, 'post');
    assert.ok(sent.text.includes(`${r.taskId}: a sketch for "Greet the whole world" — round 1, 1 option.`), sent.text);
    assert.ok(sent.text.includes('THE-DESIGN'));
    assert.ok(sent.text.endsWith('Mention me with *go*, *no-go*, or what to change.'), sent.text);
  });

  it('a long md option is cut', async () => {
    const long = 'x'.repeat(MAX_INLINE_MD_CHARS + 500);
    const r = await rig({ sketch: 'single', slot: SINGLE, files: { 'sketches/round-1/1.md': long } });
    await sketchSignOffStep.run(r.ctx);
    const text = r.channel.sent[0]!.text;
    assert.ok(text.includes('… (cut)'), text.slice(-200));
    assert.ok(!text.includes('x'.repeat(MAX_INLINE_MD_CHARS + 1)));
  });

  it('approve of single without a number chooses option 1', async () => {
    const r = await rig({ sketch: 'single', slot: SINGLE, files: { 'sketches/round-1/1.md': 'd' } });
    const { postedAt } = await firstEntry(sketchSignOffStep, r);
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'go' }], decision({ decision: 'approve', by: 'U2', quote: 'go' }));
    assert.deepEqual(res.result, { kind: 'continue' });
    assert.equal(parseSignoffSlot((await r.ctx.work!.read('signoff-sketches')) ?? '')?.option, 1);
  });
});

describe('sketch-sign-off — resume: approve an option (FACTORY_SPEC §4.5)', () => {
  let r: Rig;
  let resumed: Resumed;
  let answerTs: string;

  before(async () => {
    let postedAt: string;
    ({ r, postedAt } = await postedThree());
    answerTs = tsPlus(postedAt, 2);
    resumed = await resume(
      sketchSignOffStep,
      r,
      [
        { ts: tsPlus(postedAt, 1), user: 'U3', text: 'nice' },
        { ts: answerTs, user: 'U2', text: '<@UBOT> option 2 please' },
      ],
      decision({ decision: 'approve', option: 2, by: 'U2', quote: 'option 2 please' }),
    );
  });

  it('continues; the agent runs as sketch-sign-off with the default model', () => {
    assert.deepEqual(resumed.result, { kind: 'continue' });
    const req = resumed.agents.calls[0]!;
    assert.equal(req.model, 'haiku');
    assert.equal(normPath(req.transcriptPath), normPath(join(resumed.ctx.run.path, 'agent-sketch-sign-off.jsonl')));
    assert.ok(req.prompt.includes('Sketch round 1: options 1, 2 or 3.'));
  });

  it('writes signoff-sketches: subject, round, option, title, source, by, when, link and quote', async () => {
    assert.deepEqual(parseSignoffSlot((await r.ctx.work!.read('signoff-sketches')) ?? ''), {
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
    assert.equal(await r.ctx.work!.filled('signoff-plan'), false);
  });

  it('appends the [human] criterion of the approved sketch after the existing ones', async () => {
    const task = await fx.tasks.read(r.taskId);
    assert.deepEqual(
      task.acceptance.map(({ method, text }) => ({ method, text })),
      [...DEFAULT_CRITERIA, { method: 'human', text: approvedSketchCriterion(2, 1) }],
    );
  });

  it('logs "sketch-sign-off: option 2 (round 1) approved by U2"', async () => {
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('sketch-sign-off: option 2 (round 1) approved by U2'));
  });

  it('a picture option\'s slot names the picture', async () => {
    const other = await postedThree();
    const ts = tsPlus(other.postedAt, 1);
    await resume(sketchSignOffStep, other.r, [{ ts, user: 'U2', text: '3' }], decision({ decision: 'approve', option: 3, by: 'U2', quote: '3' }));
    const record = parseSignoffSlot((await other.r.ctx.work!.read('signoff-sketches')) ?? '');
    assert.equal(record?.picture, 'sketches/round-1/3.png');
    assert.equal(record?.source, 'sketches/round-1/3.svg');
  });
});

describe('sketch-sign-off — resume: the other decisions (FACTORY_SPEC §4.5)', () => {
  it('revise: logs the feedback and rewinds to sketch with it as findings, budget false', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(
      sketchSignOffStep,
      r,
      [{ ts: tsPlus(postedAt, 1), user: 'U2', text: '1 but bigger' }],
      decision({ decision: 'revise', feedback: 'Option 1 with a bigger button.', by: 'U2', quote: '1 but bigger' }),
    );
    assert.deepEqual(res.result, { kind: 'rewind', to: 'sketch', findings: 'Option 1 with a bigger button.', budget: false });
    assert.ok(logTexts(await fx.tasks.read(r.taskId)).includes('sketch-sign-off: round 1 to revise — Option 1 with a bigger button.'));
    assert.equal(await r.ctx.work!.filled('signoff-sketches'), false);
  });

  it('revise at round limits.revision-rounds aborts "no sign-off after <n> sketch rounds"', async () => {
    const { r, postedAt } = await postedThree(fakeProject({ limits: { ...fakeProject().limits, revisionRounds: 1 } }));
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'again' }], decision({ decision: 'revise', feedback: 'Again, smaller.', by: 'U2', quote: 'again' }));
    assert.deepEqual(res.result, { kind: 'abort', reason: 'no sign-off after 1 sketch rounds', detail: 'Again, smaller.' });
  });

  it('reject: stops with the quote and status discarded', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'no-go, drop it' }], decision({ decision: 'reject', by: 'U2', quote: 'no-go, drop it' }));
    assert.deepEqual(res.result, { kind: 'stop', reason: 'no-go, drop it', status: 'discarded' });
  });

  it('none: the options reminder; suspends again with the same postedAt and round', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'what is option 3?' }], decision({ decision: 'none' }));
    assert.deepEqual(res.result, { kind: 'suspend', waitingFor: 'sign-off of sketch round 1', postedAt, round: 1 });
    assert.deepEqual(res.channel.sent.map((s) => s.text), [reminderMessage(r.taskId, [1, 2, 3])]);
  });

  it('approve with an option no sketch has: the reminder names the number', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'option 7' }], decision({ decision: 'approve', option: 7, by: 'U2', quote: 'option 7' }));
    assert.equal(res.result.kind, 'suspend');
    assert.deepEqual(res.channel.sent.map((s) => s.text), [
      `${r.taskId}: there is no option 7 — mention me with the option number (1, 2 or 3), *no-go*, or what to change.`,
    ]);
  });

  it('approve of options without a number is none', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'looks good' }], decision({ decision: 'approve', by: 'U2', quote: 'looks good' }));
    assert.equal(res.result.kind, 'suspend');
    assert.match(res.channel.sent[0]?.text ?? '', /still waiting for sign-off/);
  });

  it('revise with no feedback and no quote is none', async () => {
    const { r, postedAt } = await postedThree();
    const res = await resume(sketchSignOffStep, r, [{ ts: tsPlus(postedAt, 1), user: 'U2', text: 'hmm' }], decision({ decision: 'revise' }));
    assert.equal(res.result.kind, 'suspend');
  });

  it('a suspended.json of plan-sign-off is a first entry for sketch-sign-off', async () => {
    const r = await rig({ sketch: 'options', slot: THREE, files: THREE_FILES });
    await writeSuspended(r.ctx.work!, { step: 'plan-sign-off', waitingFor: 'sign-off of plan round 1', postedAt: '1734251100.000100', round: 1 });
    const result = await sketchSignOffStep.run(r.ctx);
    assert.ok(result.kind === 'suspend' && result.waitingFor === 'sign-off of sketch round 1');
    assert.equal(r.channel.sent.length, 1);
    assert.equal(r.agents.calls.length, 0);
  });
});

describe('sign-off gates — unsupervised mode (FACTORY_SPEC §4.5)', () => {
  it('both gates continue without posting when unsupervised is on', async () => {
    const r = await rig({ signoff: true, sketch: 'options', slot: THREE, files: THREE_FILES, spec: (id) => specDoc(id) });
    r.ctx.task = await fx.tasks.update(r.taskId, { unsupervised: true });
    assert.deepEqual(await planSignOffStep.run(r.ctx), { kind: 'continue' });
    assert.deepEqual(await sketchSignOffStep.run(r.ctx), { kind: 'continue' });
    assert.equal(r.channel.sent.length, 0);
  });

  it('without it a due plan sign-off still posts and suspends', async () => {
    const r = await rig({ signoff: true, spec: (id) => specDoc(id) });
    assert.equal((await planSignOffStep.run(r.ctx)).kind, 'suspend');
    assert.ok(r.channel.sent.length > 0);
  });
});

describe('plan-sign-off — resume from a button click record (FAC-33)', () => {
  async function postedPlan(): Promise<{ r: Rig; postedAt: string }> {
    const r = await rig({ signoff: true, spec: (id) => specDoc(id, 1) });
    const { postedAt } = await firstEntry(planSignOffStep, r);
    return { r, postedAt };
  }

  it('a Go record approves without calling the agent, fills signoff-plan and clears the record', async () => {
    const { r, postedAt } = await postedPlan();
    await writeSignOffClick(r.ctx.work!, { step: 'plan-sign-off', postedAt, decision: 'approve', by: REQUESTER, at: '2026-12-19T10:00:00Z' });
    const res = await resume(planSignOffStep, r, []);
    assert.deepEqual(res.result, { kind: 'continue' });
    assert.equal(res.agents.calls.length, 0);
    const slot = parseSignoffSlot((await r.ctx.work!.read('signoff-plan')) ?? '');
    assert.equal(slot?.by, REQUESTER);
    assert.equal(slot?.quote, 'Go button');
    assert.equal(await readSignOffClick(r.ctx.work!), undefined);
  });

  it('an Abandon record stops the task as discarded, without the agent', async () => {
    const { r, postedAt } = await postedPlan();
    await writeSignOffClick(r.ctx.work!, { step: 'plan-sign-off', postedAt, decision: 'reject', by: REQUESTER, at: '2026-12-19T10:00:00Z' });
    const res = await resume(planSignOffStep, r, []);
    assert.ok(res.result.kind === 'stop' && res.result.status === 'discarded', JSON.stringify(res.result));
    assert.equal(res.agents.calls.length, 0);
  });

  it('a record for another message is cleared and ignored', async () => {
    const { r } = await postedPlan();
    await writeSignOffClick(r.ctx.work!, { step: 'plan-sign-off', postedAt: '1.000001', decision: 'approve', by: REQUESTER, at: '2026-12-19T10:00:00Z' });
    const res = await resume(planSignOffStep, r, []);
    assert.equal(res.result.kind, 'suspend');
    assert.equal(await readSignOffClick(r.ctx.work!), undefined);
  });
});

// ---- intent-sign-off (FAC-39) ----

describe('intent-sign-off (FAC-39)', () => {
  async function intentRig(fields: { ideation?: boolean; unsupervised?: boolean } = { ideation: true }): Promise<Rig> {
    const r = await rig();
    await fx.tasks.update(r.taskId, fields);
    await r.ctx.work!.write('intent', renderIntentSlot(r.taskId, { round: 2, source: 'ideation', body: 'INTENT-BODY-MARKER what and why' }));
    return r;
  }

  it('the definition: slot signoff-intent, subject intent, revises ideation, go/no-go', async () => {
    assert.equal(intentSignOffGate.name, 'intent-sign-off');
    assert.equal(intentSignOffGate.slot, 'signoff-intent');
    assert.equal(intentSignOffGate.subject, 'intent');
    assert.equal(intentSignOffGate.revise, 'ideation');
    assert.equal(roundNoun('intent'), 'intent');
    assert.equal(noSignoffReason(3, 'intent'), 'no sign-off after 3 intent rounds');
    assert.match(subjectKindText('intent', 2, []), /The intent .* round 2/);
  });

  it('applies only on ideation: yes and not in unsupervised mode', async () => {
    for (const fields of [{ ideation: false }, {}, { ideation: true, unsupervised: true }]) {
      const r = await intentRig(fields);
      assert.deepEqual(await intentSignOffStep.run(r.ctx), { kind: 'continue' }, JSON.stringify(fields));
      assert.equal(r.channel.sent.length, 0);
    }
  });

  it('first entry posts the intent, pings the requester and suspends at its round', async () => {
    const r = await intentRig();
    const { result, postedAt } = await firstEntry(intentSignOffStep, r);
    assert.ok(result.kind === 'suspend' && result.round === 2 && result.waitingFor === 'sign-off of intent round 2');
    const sent = r.channel.sent[0]!;
    assert.equal(sent.ts, postedAt);
    assert.match(sent.text, new RegExp(`^<@${REQUESTER}> ${r.taskId}: intent for "Greet the whole world" — round 2\\. I design the solution once you sign off\\.\n\nINTENT-BODY-MARKER`));
  });

  it('a Go record approves: signoff-intent is filled and the step continues', async () => {
    const r = await intentRig();
    const { postedAt } = await firstEntry(intentSignOffStep, r);
    await writeSignOffClick(r.ctx.work!, { step: 'intent-sign-off', postedAt, decision: 'approve', by: REQUESTER, at: '2026-12-19T10:00:00Z' });
    const res = await resume(intentSignOffStep, r, []);
    assert.deepEqual(res.result, { kind: 'continue' });
    const slot = parseSignoffSlot((await r.ctx.work!.read('signoff-intent')) ?? '');
    assert.equal(slot?.subject, 'intent');
    assert.equal(slot?.round, 2);
  });

  it('a revision answer rewinds to ideation with the feedback', async () => {
    const r = await intentRig();
    const { postedAt } = await firstEntry(intentSignOffStep, r);
    const res = await resume(
      intentSignOffStep,
      r,
      [{ ts: tsPlus(postedAt, 5), user: REQUESTER, text: 'Focus on admins.' }],
      decision({ decision: 'revise', feedback: 'FOCUS-ADMINS', by: REQUESTER, quote: 'Focus on admins.' }),
    );
    assert.deepEqual(res.result, { kind: 'rewind', to: 'ideation', findings: 'FOCUS-ADMINS', budget: false });
    assert.equal(await r.ctx.work!.filled('signoff-intent'), false);
  });
});

describe("sketch-sign-off — a person's answer supersedes the standing order (FAC-77)", () => {
  const standing = (): RunOrder => ({
    from: 'sketch-sign-off',
    requestedBy: 'U9',
    request: 'resume, go with option 1',
    guidance: 'Go with sketch option 1.',
    overrides: { stepTimeoutMinutes: 40 },
  });

  async function run(answer: boolean): Promise<{ r: Rig; ctx: TaskRunContext; result: StepResult }> {
    const { r, postedAt } = await postedThree();
    await writeOrder(r.ctx.work!, standing());
    const msgs: ThreadMessage[] = answer ? [{ ts: tsPlus(postedAt, 2), user: 'U2', text: `${r.taskId} go with 2` }] : [];
    if (msgs.length > 0) await appendThread(fx, ...msgs);
    const ctx = await newRun(fx, { taskId: r.taskId, project: r.project });
    ctx.work = createWorkDir(fx.home, r.taskId);
    ctx.factory = factoryConfig(fx);
    ctx.channel = recordingChannel(fx.channel);
    ctx.order = standing();
    const agents = scriptedAgents();
    if (answer) agents.queue('sign-off', decision({ decision: 'approve', option: 2, by: 'U2', quote: 'go with 2' }));
    ctx.agents = agents;
    const result = await sketchSignOffStep.run(ctx);
    return { r, ctx, result };
  }

  it('an approving answer records option 2 and drops request, guidance and refusal', async () => {
    const { ctx, result } = await run(true);
    assert.deepEqual(result, { kind: 'continue' });
    const record = parseSignoffSlot((await ctx.work!.read('signoff-sketches')) ?? '');
    assert.equal(record?.option, 2);
    const order = await readOrder(ctx.work!);
    assert.deepEqual(order, { from: 'sketch-sign-off', requestedBy: 'U9', overrides: { stepTimeoutMinutes: 40 } });
    assert.ok(!orderSection(ctx.order).includes('option 1'));
    assert.equal(ctx.order?.guidance, undefined);
    assert.equal(ctx.order?.request, undefined);
    assert.ok(logTexts(await fx.tasks.read(ctx.task!.id)).some((l) => l.includes("the person's answer replaces the standing order's guidance")));
  });

  it('no answer: the order on disk and in the context is unchanged', async () => {
    const { ctx, result } = await run(false);
    assert.equal(result.kind, 'suspend');
    assert.deepEqual(await readOrder(ctx.work!), standing());
    assert.deepEqual(ctx.order, standing());
  });
});
