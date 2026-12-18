import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dryBrief } from '../../eval/dry-agents.js';
import { checkBrief } from '../../src/steps/brief.js';

describe('dry agents — survey (SURVEY_SPEC.md §9)', () => {
  it('the scripted brief passes the brief check and cites the reader files', () => {
    const { brief, note } = dryBrief(['README.md', 'src/cli.ts']);
    assert.deepEqual(checkBrief(brief), []);
    assert.match(brief, /`src\/cli\.ts:1`/);
    assert.equal(note, 'dry survey of 2 files');
  });
});
