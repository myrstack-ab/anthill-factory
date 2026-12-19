import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FACTORY_ONLY_FLOWS, factoryOnly, flowRefusal, flowsFor, isFactoryProject } from '../src/factory-project.js';
import { FLOW_NAMES } from '../src/types.js';
import { fakeProject } from './fixture.js';

describe('factory-only features (isFactory)', () => {
  it('isFactoryProject is true only for anthill-factory', () => {
    assert.equal(isFactoryProject('anthill-factory'), true);
    assert.equal(isFactoryProject({ name: 'anthill-factory' }), true);
    assert.equal(isFactoryProject('fake'), false);
    assert.equal(isFactoryProject(fakeProject()), false);
  });

  it('factoryOnly keeps or drops the factory-only items', () => {
    assert.deepEqual(factoryOnly(true, ['a', 'b', 'c'], ['b']), ['a', 'b', 'c']);
    assert.deepEqual(factoryOnly(false, ['a', 'b', 'c'], ['b']), ['a', 'c']);
  });

  it('flowsFor lists factory-debug only for the factory', () => {
    assert.deepEqual(FACTORY_ONLY_FLOWS, ['factory-debug']);
    assert.deepEqual(flowsFor(true), [...FLOW_NAMES]);
    assert.deepEqual(flowsFor(false), ['one-shot', 'solution', 'investigate', 'revision']);
  });

  it('flowRefusal refuses a factory-only flow elsewhere, without naming the factory', () => {
    assert.equal(flowRefusal('factory-debug', true), undefined);
    assert.equal(flowRefusal('solution', false), undefined);
    const refusal = flowRefusal('factory-debug', false);
    assert.equal(refusal, 'flow factory-debug does not exist in this project');
    assert.doesNotMatch(refusal ?? '', /anthill/);
  });
});
