import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { awaitingAnswer, heldMessage, namedTasks, permalinkTs, unmetAfter, whichTaskMessage } from '../../src/pipeline/targets.js';
import { addressedTo } from '../../src/steps/sign-off.js';

describe('targets (FAC-30)', () => {
  const thread = [
    { id: 'FAC-1', waitingSince: '1734251100.000100' },
    { id: 'FAC-2', waitingSince: '1734251200.000200' },
  ];

  it('permalinkTs reads message links', () => {
    assert.deepEqual(permalinkTs('see https://a.slack.com/archives/C01/p1734251100000100?thread_ts=1 and /archives/C01/p1734251200000200'), ['1734251100.000100', '1734251200.000200']);
    assert.deepEqual(permalinkTs('nothing'), []);
  });

  it('namedTasks reads keys and links', () => {
    assert.deepEqual(namedTasks('go fac-2', 'FAC', thread), ['FAC-2']);
    assert.deepEqual(namedTasks('go /archives/C01/p1734251100000100', 'FAC', thread), ['FAC-1']);
    assert.deepEqual(namedTasks('go', 'FAC', thread), []);
  });

  it('awaitingAnswer keeps waiting and triaged auto-no tasks', () => {
    const tasks = [
      { id: 'a', status: 'waiting' }, { id: 'b', status: 'triaged', auto: false }, { id: 'c', status: 'triaged', auto: true }, { id: 'd', status: 'blocked' },
    ] as const;
    assert.deepEqual(awaitingAnswer(tasks).map((t) => t.id), ['a', 'b']);
  });

  it('unmetAfter: done and discarded are met; unfinished and missing are not', () => {
    const byId = new Map([['A', { status: 'done' as const }], ['B', { status: 'discarded' as const }], ['C', { status: 'in-progress' as const }]]);
    assert.deepEqual(unmetAfter({ after: ['A', 'B', 'C', 'Z'] }, byId), ['C', 'Z']);
    assert.deepEqual(unmetAfter({}, byId), []);
  });

  it('whichTaskMessage lists every id; heldMessage names the prerequisite', () => {
    const text = whichTaskMessage([{ id: 'FAC-1', title: 'A', waitingFor: 'plan sign-off' }, { id: 'FAC-2', title: 'B' }], 'FAC');
    assert.match(text, /FAC-1: A — waiting for plan sign-off/);
    assert.match(text, /FAC-2: B/);
    assert.match(text, /go FAC-1/);
    assert.match(heldMessage('FAC-2', [{ id: 'FAC-1', status: 'in-progress' }]), /FAC-2 waits for FAC-1 \(in-progress\)/);
  });

  it('addressedTo: a message naming other tasks is not for this one', () => {
    assert.equal(addressedTo('go', 'FAC-1', 'FAC'), true);
    assert.equal(addressedTo('go FAC-1', 'FAC-1', 'FAC'), true);
    assert.equal(addressedTo('go FAC-2', 'FAC-1', 'FAC'), false);
    assert.equal(addressedTo('go fac-1 and FAC-2', 'FAC-1', 'FAC'), true);
  });
});
