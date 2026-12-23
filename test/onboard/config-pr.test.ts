import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { bindChannel, openConfigPr } from '../../src/onboard/config-pr.js';
import { gitOut, makeFixture } from '../fixture.js';
import type { Fixture } from '../fixture.js';
import { FACTORY_YML, fakeGitHub, makeFactoryOrigin } from './helpers.js';

const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.cleanup();
});

const PROJECT = `name: acme
repo: acme/widget
base: main
limits:
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 5
`;

describe('config pull request (FAC-61)', () => {
  it('bindChannel adds the channel and keeps comments and layout', () => {
    const text = bindChannel(FACTORY_YML, 'C9', 'acme', 'acme-dev');
    assert.match(text, /# the factory/);
    assert.match(text, /# channel id → project name/);
    assert.match(text, /C9: acme # #acme-dev/);
    assert.match(text, /CFAC: anthill-factory/);
  });

  it('pushes a branch with exactly the two config files', async () => {
    const fx = await makeFixture('cfgpr-ok');
    fixtures.push(fx);
    const origin = await makeFactoryOrigin(fx);
    const pr = fakeGitHub();
    const result = await openConfigPr({ home: fx.home, factoryRepo: 'owner/anthill-factory', factoryRemote: origin, base: 'main', name: 'acme', channelId: 'C9', channelName: 'acme-dev', projectYaml: PROJECT, bodyLines: ['x'], github: pr.github });
    assert.equal(result.kind, 'opened');
    assert.equal(gitOut(origin, ['diff', '--name-only', 'main', 'factory/onboard-acme']).split('\n').sort().join(','), 'factory.yml,projects/acme.yml');
    assert.equal(pr.opened.length, 1);
  });

  it('pushes nothing when the config does not pass the check', async () => {
    const fx = await makeFixture('cfgpr-bad');
    fixtures.push(fx);
    const origin = await makeFactoryOrigin(fx);
    const pr = fakeGitHub();
    const result = await openConfigPr({ home: fx.home, factoryRepo: 'owner/anthill-factory', factoryRemote: origin, base: 'main', name: 'acme', channelId: 'C9', channelName: 'acme-dev', projectYaml: PROJECT.replace('name: acme', 'name: other'), bodyLines: ['x'], github: pr.github });
    assert.equal(result.kind, 'failed');
    assert.match((result as { error: string }).error, /config check/);
    assert.equal(gitOut(origin, ['branch', '--list', 'factory/onboard-*']), '');
    assert.equal(pr.opened.length, 0);
  });
});
