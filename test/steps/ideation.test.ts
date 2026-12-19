import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ThreadMessage } from '../../src/channel/channel.js';
import { createIdeationStep, ideationProblems, MAX_QUESTION_ROUNDS, readIdeationState } from '../../src/steps/ideation.js';
import type { IdeationArtifact } from '../../src/steps/ideation.js';
import { MAX_INTENT_CHARS, readIntentSlot, renderIntentSlot } from '../../src/work/slots.js';
import { createWorkDir, writeSuspended } from '../../src/work/workdir.js';
import type { StepResult } from '../../src/types.js';
import {
  appendThread,
  dataBlocks,
  factoryConfig,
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

// FAC-39: `ideation` interviews the requester in the thread and writes the `intent` slot.

const REQUESTER = 'U0REQ1';
const BASE_THREAD: ThreadMessage[] = [
  { ts: TS1, user: 'U1', text: 'We need better onboarding.' },
  { ts: TS2, user: REQUESTER, text: 'Make onboarding better.' },
];

let fx: Fixture;

before(async () => {
  fx = await makeFixture('ideation');
});

after(async () => {
  await fx.cleanup();
});

const ask = (message = '1. Who is the user?', note = 'asked'): AgentScript => okResult({ next: 'ask', message, note });
const intent = (message = 'Help new users reach their first result quickly.', note = 'wrote it'): AgentScript =>
  okResult({ next: 'intent', message, note });

interface Run {
  ctx: TaskRunContext;
  channel: RecordingChannel;
  agents: ScriptedAgents;
  result: StepResult;
  taskId: string;
}

interface Options {
  taskId?: string;
  ideation?: boolean;
  unsupervised?: boolean;
  findings?: { from: string; text: string };
  prepare?: (ctx: TaskRunContext) => Promise<void>;
}

async function run(scripts: AgentScript[], options: Options = {}): Promise<Run> {
  const ctx = await newRun(fx, options.taskId !== undefined ? { taskId: options.taskId } : {});
  if (options.taskId === undefined) {
    await writeThread(fx, BASE_THREAD);
    await fx.tasks.update(ctx.task.id, {
      ...(options.ideation !== false ? { ideation: true } : { ideation: false }),
      ...(options.unsupervised !== undefined ? { unsupervised: options.unsupervised } : {}),
    });
  }
  ctx.work = createWorkDir(fx.home, ctx.task.id);
  ctx.factory = factoryConfig(fx);
  const channel = recordingChannel(fx.channel);
  ctx.channel = channel;
  const agents = scriptedAgents();
  if (scripts.length > 0) agents.queue('ideation', ...scripts);
  ctx.agents = agents;
  if (options.findings !== undefined) ctx.findings = options.findings;
  await options.prepare?.(ctx);
  const result = await createIdeationStep({ remote: fx.origin }).run(ctx);
  return { ctx, channel, agents, result, taskId: ctx.task.id };
}

/** Records the suspend as the pipeline runner does. */
async function suspendOf(r: Run): Promise<string> {
  assert.equal(r.result.kind, 'suspend', JSON.stringify(r.result));
  if (r.result.kind !== 'suspend' || r.result.postedAt === undefined) throw new Error('no postedAt');
  await writeSuspended(r.ctx.work!, { step: 'ideation', waitingFor: r.result.waitingFor, postedAt: r.result.postedAt });
  return r.result.postedAt;
}

describe('ideation — when it runs (FAC-39)', () => {
  it('ideation: no continues at once without a call', async () => {
    const r = await run([], { ideation: false });
    assert.deepEqual(r.result, { kind: 'continue' });
    assert.equal(r.agents.callsTo('ideation').length, 0);
  });

  it('unsupervised mode continues at once: nobody answers questions', async () => {
    const r = await run([], { unsupervised: true });
    assert.deepEqual(r.result, { kind: 'continue' });
    assert.equal(r.agents.callsTo('ideation').length, 0);
  });

  it('an intent from ideation stands unless intent-sign-off sent findings', async () => {
    const r = await run([], {
      prepare: async (ctx) => {
        await ctx.work!.write('intent', renderIntentSlot(ctx.task.id, { round: 1, source: 'ideation', body: 'DONE' }));
      },
    });
    assert.deepEqual(r.result, { kind: 'continue' });
    assert.equal(r.agents.callsTo('ideation').length, 0);
  });
});

describe('ideation — the interview (FAC-39)', () => {
  it('an ask answer posts the questions, pings the requester and suspends with postedAt', async () => {
    const r = await run([ask('1. Who is the user? QUESTION-MARKER')]);
    assert.equal(r.result.kind, 'suspend');
    const posted = r.channel.sent[0]!;
    assert.match(posted.text, new RegExp(`^<@${REQUESTER}> ${r.taskId}: questions about`));
    assert.match(posted.text, /QUESTION-MARKER/);
    assert.match(posted.text, /Mention me with your answers\.$/);
    assert.deepEqual(posted.options?.mentions, [REQUESTER]);
    assert.ok(r.result.kind === 'suspend' && r.result.postedAt === posted.ts);
    assert.equal(await r.ctx.work!.filled('intent'), false);
    const state = await readIdeationState(r.ctx.work!);
    assert.equal(state?.exchanges.length, 1);
  });

  it('a resume with no new messages posts a reminder and suspends again', async () => {
    const first = await run([ask()]);
    const postedAt = await suspendOf(first);
    const second = await run([], { taskId: first.taskId });
    assert.equal(second.result.kind, 'suspend');
    assert.ok(second.result.kind === 'suspend' && second.result.postedAt === postedAt);
    assert.match(second.channel.sent[0]!.text, /still waiting for answers to my questions/);
    assert.equal(second.agents.callsTo('ideation').length, 0);
  });

  it('a resume with replies passes them in the transcript; an intent answer writes the slot', async () => {
    const first = await run([ask()]);
    const postedAt = await suspendOf(first);
    await appendThread(fx, { ts: tsPlus(postedAt, 5), user: REQUESTER, text: 'ANSWER-MARKER new signups' });
    const second = await run([intent('INTENT-MARKER what and why')], { taskId: first.taskId });
    assert.deepEqual(second.result, { kind: 'continue' });
    const prompt = second.agents.callsTo('ideation')[0]!.prompt;
    assert.ok(dataBlocks(prompt, 'transcript')[0]!.includes('ANSWER-MARKER new signups'));
    const slot = await readIntentSlot(second.ctx.work!);
    assert.deepEqual(slot, { round: 1, source: 'ideation', body: 'INTENT-MARKER what and why' });
    const artifact = await second.ctx.run.read<IdeationArtifact>('ideation');
    assert.equal(artifact.round, 1);
    assert.equal(artifact.questions, 1);
  });

  it('an intent over MAX_INTENT_CHARS is retried once and then aborts', async () => {
    const long = 'x'.repeat(MAX_INTENT_CHARS + 1);
    const r = await run([intent(long), intent(long)]);
    assert.equal(r.result.kind, 'abort');
    assert.ok(r.result.kind === 'abort' && r.result.reason.startsWith('ideation wrote an invalid intent'));
    assert.equal(r.agents.callsTo('ideation').length, 2);
  });

  it('an overlong intent that the retry shortens is written', async () => {
    const r = await run([intent('x'.repeat(MAX_INTENT_CHARS + 1)), intent('short')]);
    assert.deepEqual(r.result, { kind: 'continue' });
    assert.equal((await readIntentSlot(r.ctx.work!))?.body, 'short');
    assert.match(r.agents.callsTo('ideation')[1]!.prompt, /at most 3500/);
  });

  it('asking past MAX_QUESTION_ROUNDS is rejected twice and aborts', async () => {
    assert.equal(MAX_QUESTION_ROUNDS, 3);
    assert.deepEqual(ideationProblems({ next: 'ask', message: 'q', note: '' }, 0).length, 1);
    const r = await run([ask(), ask()], {
      prepare: async (ctx) => {
        const { writeIdeationState } = await import('../../src/steps/ideation.js');
        await writeIdeationState(ctx.work!, {
          round: 1,
          exchanges: [1, 2, 3].map((n) => ({ round: 1, postedAt: `1.00000${n}`, questions: 'q', answers: [{ ts: '2.1', user: 'U', text: 'a' }] })),
        });
      },
    });
    assert.equal(r.result.kind, 'abort');
  });

  it('findings from intent-sign-off start round 2 with the feedback and the previous intent', async () => {
    const r = await run([intent('ROUND-TWO-INTENT')], {
      findings: { from: 'intent-sign-off', text: 'FEEDBACK-MARKER focus on admins' },
      prepare: async (ctx) => {
        await ctx.work!.write('intent', renderIntentSlot(ctx.task.id, { round: 1, source: 'ideation', body: 'FIRST-INTENT' }));
      },
    });
    assert.deepEqual(r.result, { kind: 'continue' });
    const prompt = r.agents.callsTo('ideation')[0]!.prompt;
    assert.ok(dataBlocks(prompt, 'feedback')[0]!.includes('FEEDBACK-MARKER'));
    assert.ok(dataBlocks(prompt, 'previous-intent')[0]!.includes('FIRST-INTENT'));
    assert.deepEqual(await readIntentSlot(r.ctx.work!), { round: 2, source: 'ideation', body: 'ROUND-TWO-INTENT' });
  });

  it('a revision past limits.revision-rounds aborts', async () => {
    const r = await run([intent()], {
      findings: { from: 'intent-sign-off', text: 'again' },
      prepare: async (ctx) => {
        await ctx.work!.write('intent', renderIntentSlot(ctx.task.id, { round: 99, source: 'ideation', body: 'OLD' }));
      },
    });
    assert.equal(r.result.kind, 'abort');
    assert.ok(r.result.kind === 'abort' && /^no sign-off after \d+ intent rounds$/.test(r.result.reason));
  });
});
