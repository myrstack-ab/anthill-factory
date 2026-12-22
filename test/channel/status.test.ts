import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PRESENCE_REACTION, runEndingReaction, STATUS_REACTIONS, taskStatusReaction } from '../../src/channel/status.js';
import type { StatusReaction } from '../../src/channel/status.js';
import { TASK_STATUSES } from '../../src/types.js';
import type { RunEnding, TaskStatus } from '../../src/types.js';

describe('status reactions (FAC-36)', () => {
  it('uses the requested emoji', () => {
    assert.equal(PRESENCE_REACTION, 'ant');
    assert.deepEqual(STATUS_REACTIONS, {
      reported: 'mailbox',
      working: 'wrench',
      waiting: 'question',
      verifying: 'mag',
      failed: 'bug',
      rejected: 'x',
      done: 'white_check_mark',
      shipped: 'rocket',
      conversing: 'speech_balloon',
    });
  });

  it('maps every task status', () => {
    const expected: Record<TaskStatus, StatusReaction> = {
      new: 'reported',
      triaged: 'reported',
      'in-progress': 'working',
      waiting: 'waiting',
      validation: 'verifying',
      blocked: 'failed',
      discarded: 'rejected',
      done: 'done',
    };
    for (const status of TASK_STATUSES) assert.equal(taskStatusReaction(status), expected[status], status);
  });

  it('maps run endings', () => {
    const ending = (kind: RunEnding['kind']): RunEnding => ({ kind, step: 's', reason: 'r' });
    assert.equal(runEndingReaction(ending('stopped'), 'blocked'), 'rejected');
    assert.equal(runEndingReaction(ending('aborted'), 'blocked'), 'failed');
    assert.equal(runEndingReaction(ending('completed'), 'done'), 'done');
    assert.equal(runEndingReaction(ending('completed'), 'validation'), 'verifying');
    assert.equal(runEndingReaction(ending('suspended'), 'waiting'), 'waiting');
    assert.equal(runEndingReaction(ending('stopped'), 'discarded'), 'rejected');
    assert.equal(runEndingReaction(ending('completed'), 'triaged'), 'reported');
  });
});
