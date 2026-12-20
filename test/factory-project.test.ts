import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FACTORY_ONLY_REQUEST_TYPES, NON_FACTORY_REQUEST_TYPES, factoryOnly, isFactoryProject, requestTypesFor } from '../src/factory-project.js';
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
    assert.deepEqual(requestTypesFor(true), ['change', 'question', 'controller', 'debug', 'session']);
    assert.deepEqual(requestTypesFor(false), ['change', 'question', 'controller', 'product-debug', 'session']);
  });

  it('debug and product-debug are mutually exclusive', () => {
    assert.deepEqual(NON_FACTORY_REQUEST_TYPES, ['product-debug']);
    assert.ok(!requestTypesFor(true).includes('product-debug'));
    assert.ok(!requestTypesFor(false).includes('debug'));
    for (const type of REQUEST_TYPES) assert.ok(requestTypesFor(true).includes(type) || requestTypesFor(false).includes(type));
  });
});
