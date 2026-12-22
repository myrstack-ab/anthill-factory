import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fromPeople, threadContext } from '../../src/channel/channel.js';
import type { ThreadMessage } from '../../src/channel/channel.js';
import { controllerThread } from '../../src/steps/controller.js';
import { targetThread } from '../../src/steps/factory-debug.js';
import { transcriptTs } from '../../src/steps/ideation.js';
import { unsupervisedDecision } from '../../src/steps/judge.js';
import { triggerMessage } from '../../src/steps/mention.js';
import { readThreadStep } from '../../src/steps/read-thread.js';
import { requesterOf } from '../../src/steps/sign-off.js';

const ROOT: ThreadMessage = { ts: '1.000001', user: 'B1', text: 'Overseer: FAC-3 is stuck', factory: true };
const ASK: ThreadMessage = { ts: '1.000002', user: 'U1', text: 'resume it' };
const NOTICE: ThreadMessage = { ts: '1.000003', user: 'B1', text: 'FAC-3: aborted at implement', factory: true };
const QUESTION: ThreadMessage = { ts: '1.000004', user: 'B1', text: 'Which task do you mean?', factory: true };
const ANSWER: ThreadMessage = { ts: '1.000005', user: 'U1', text: 'FAC-3', files: [{ id: 'F1', name: 'a' }] };

describe('threadContext and fromPeople', () => {
  it('keeps factory posts marked, in order, without files', () => {
    assert.deepEqual(threadContext([ROOT, ASK, NOTICE, ANSWER]), [
      ROOT,
      ASK,
      NOTICE,
      { ts: ANSWER.ts, user: 'U1', text: 'FAC-3' },
    ]);
  });
  it('returns each ts once and leaves out the omitted ts', () => {
    const out = threadContext([ROOT, ASK, ROOT, NOTICE, ASK], [NOTICE.ts]);
    assert.deepEqual(out.map((m) => m.ts), [ROOT.ts, ASK.ts]);
  });
  it('fromPeople drops the factory posts', () => {
    assert.deepEqual(fromPeople([ROOT, ASK, NOTICE]), [ASK]);
  });
});

describe('prompt blocks show each message once', () => {
  it('controllerThread leaves out the trigger and the factory question post; every ts occurs once', () => {
    const messages = [ROOT, QUESTION, NOTICE, ANSWER];
    const thread = controllerThread(messages, ANSWER, 'Which task do you mean?');
    assert.deepEqual(thread.map((m) => m.ts), [ROOT.ts, NOTICE.ts]);
    const all = [ANSWER.ts, ...thread.map((m) => m.ts), QUESTION.ts];
    assert.equal(new Set(all).size, all.length);
  });
  it('controllerThread without a question keeps the factory replies', () => {
    assert.deepEqual(controllerThread([ROOT, ASK, NOTICE], ASK, undefined).map((m) => m.ts), [ROOT.ts, NOTICE.ts]);
  });
  it('transcriptTs lists the question posts and answers of the transcript', () => {
    const ts = transcriptTs([{ round: 1, postedAt: QUESTION.ts, questions: 'q', answers: [{ ts: ANSWER.ts, user: 'U1', text: 'a' }] }]);
    assert.deepEqual(ts, [QUESTION.ts, ANSWER.ts]);
    assert.deepEqual(threadContext([ROOT, QUESTION, ANSWER], ts).map((m) => m.ts), [ROOT.ts]);
  });
});

describe('logic that needs a person ignores factory posts', () => {
  it('triggerMessage falls back past a trailing factory post', () => {
    assert.equal(triggerMessage([ROOT, ASK, NOTICE], undefined)?.ts, ASK.ts);
    assert.equal(triggerMessage([ROOT, ASK, NOTICE], NOTICE.ts)?.ts, NOTICE.ts);
  });
  it('requesterOf returns undefined for a factory source message', () => {
    assert.equal(requesterOf([ROOT], `slack:C1/${ROOT.ts}/${ROOT.ts}`), undefined);
    assert.equal(requesterOf([ROOT, ASK], `slack:C1/${ROOT.ts}/${ASK.ts}`), 'U1');
  });
  it('the unsupervised word in a factory post does not count', () => {
    const post: ThreadMessage = { ts: '2.1', user: 'B1', text: 'plan fields: unsupervised', factory: true };
    const task = { description: 'x' };
    const answer = { requested: true, quote: 'unsupervised' };
    assert.equal(unsupervisedDecision(task, answer, fromPeople([post])), undefined);
  });
  it('targetThread prefers a person\'s link over a factory post\'s', () => {
    const link = (ts: string): string => `https://x.slack.com/archives/C1/p${ts.replace('.', '')}`;
    const factoryLink: ThreadMessage = { ts: '3.1', user: 'B1', text: link('1700000000.000100'), factory: true };
    const personLink: ThreadMessage = { ts: '3.2', user: 'U1', text: link('1700000009.000200') };
    const current = { channel: 'C1', threadTs: '9.9' };
    assert.equal(targetThread([factoryLink, personLink], undefined, current).threadTs, '1700000009.000200');
    assert.equal(targetThread([factoryLink], undefined, current).threadTs, '1700000000.000100');
  });
});

describe('the thread artifact', () => {
  it('keeps the factory notices, triggers and replies marked factory', async () => {
    const written: Record<string, unknown> = {};
    const ctx = {
      thread: { channel: 'C1', threadTs: ROOT.ts },
      channel: { readThread: async () => [ROOT, ASK, NOTICE, ASK] },
      run: { write: async (name: string, value: unknown) => void (written[name] = value) },
    };
    await readThreadStep.run(ctx as never);
    const artifact = written.thread as { messages: ThreadMessage[] };
    assert.deepEqual(artifact.messages, [ROOT, ASK, NOTICE]);
  });
});
