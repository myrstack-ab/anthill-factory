import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { taskKeysIn, triggerMessage } from '../../src/steps/mention.js';
import { TS1, TS2 } from '../fixture.js';

const KEYED = [
  { ts: TS1, user: 'U1', text: 'Please change FAC-1 somehow' },
  { ts: TS2, user: 'U2', text: '@bot force fac-1 from the plan step' },
];

describe('mention — task keys and the triggering message (FAC-14)', () => {
  it('taskKeysIn finds keys case-insensitively on word boundaries, normalised and unique', () => {
    assert.deepEqual(taskKeysIn('force fac-12, then FAC-12 and FAC-3.', 'FAC'), ['FAC-12', 'FAC-3']);
    assert.deepEqual(taskKeysIn('XFAC-1 FAC-1x FAC- FAC-', 'FAC'), []);
    assert.deepEqual(taskKeysIn('no key here', 'FAC'), []);
  });

  it('triggerMessage is the message with the mention ts, else the last one', () => {
    assert.equal(triggerMessage(KEYED, TS1)?.user, 'U1');
    assert.equal(triggerMessage(KEYED, undefined)?.user, 'U2');
    assert.equal(triggerMessage(KEYED, 'unknown')?.user, 'U2');
    assert.equal(triggerMessage([], TS1), undefined);
  });
});
