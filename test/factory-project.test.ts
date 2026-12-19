import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FACTORY_ONLY_REQUEST_TYPES, factoryOnly, isFactoryProject, requestTypesFor } from '../src/factory-project.js';
import { REQUEST_TYPES } from '../src/types.js';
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

  it('requestTypesFor lists debug only for the factory', () => {
    assert.deepEqual(FACTORY_ONLY_REQUEST_TYPES, ['debug']);
    assert.deepEqual(requestTypesFor(true), [...REQUEST_TYPES]);
    assert.deepEqual(requestTypesFor(false), ['change', 'question', 'controller']);
  });
});
