import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { applyControlFlags, CONTROL_FLAGS, factoryUnavailable, parseControlFlags } from '../src/control-flags.js';
import type { FlagHandler } from '../src/control-flags.js';

const ENV = { projects: new Set(['spark', 'anthill-factory']) };

describe('control flags — parser', () => {
  it('reads a leading /factory after the mention', () => {
    assert.deepEqual(parseControlFlags('<@UBOT> /factory debug this', CONTROL_FLAGS), { flags: ['factory'], rest: 'debug this' });
  });
  it('returns no flags and the text unchanged without a flag', () => {
    const text = '<@UBOT> look at the disk';
    assert.deepEqual(parseControlFlags(text, CONTROL_FLAGS), { flags: [], rest: text });
  });
  it('accepts upper case, repeated flags once, and a flag without a mention', () => {
    assert.deepEqual(parseControlFlags('<@UBOT> /Factory /factory go', CONTROL_FLAGS).flags, ['factory']);
    assert.deepEqual(parseControlFlags('/factory go', CONTROL_FLAGS), { flags: ['factory'], rest: 'go' });
  });
  it('ignores a flag not at the start or not registered', () => {
    assert.deepEqual(parseControlFlags('<@UBOT> please /factory', CONTROL_FLAGS).flags, []);
    assert.deepEqual(parseControlFlags('<@UBOT> /unknown /factory', CONTROL_FLAGS).flags, []);
  });
});

describe('control flags — registry dispatch', () => {
  it('dispatches an added dummy flag without parser changes, in order', () => {
    const seen: string[] = [];
    const dummy: FlagHandler = (target) => {
      seen.push(`dummy:${target.project}`);
      return { kind: 'continue', target };
    };
    const registry = new Map([...CONTROL_FLAGS, ['dummy', dummy]]);
    const { flags } = parseControlFlags('<@UBOT> /dummy /factory x', registry);
    assert.deepEqual(flags, ['dummy', 'factory']);
    const result = applyControlFlags(flags, registry, { project: 'spark' }, ENV);
    assert.deepEqual(seen, ['dummy:spark']);
    assert.deepEqual(result, { kind: 'continue', target: { project: 'anthill-factory' } });
  });
  it('stops at the first refusal', () => {
    let called = false;
    const registry = new Map<string, FlagHandler>([
      ['no', () => ({ kind: 'refuse', reason: 'nope' })],
      ['after', (target) => ((called = true), { kind: 'continue', target })],
    ]);
    assert.deepEqual(applyControlFlags(['no', 'after'], registry, { project: 'spark' }, ENV), { kind: 'refuse', reason: 'nope' });
    assert.equal(called, false);
  });
  it('/factory refuses when the factory project has no pipeline', () => {
    const r = applyControlFlags(['factory'], CONTROL_FLAGS, { project: 'spark' }, { projects: new Set(['spark']) });
    assert.deepEqual(r, { kind: 'refuse', reason: factoryUnavailable() });
  });
});
