import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ConfigError, DEFAULT_WATCH_INTERVAL_MINUTES, loadFactoryConfig, watchSettings, webSettings } from '../../src/config.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const BASE_YML = `task-prefix: FAC
models:
  extract: haiku
  judge: sonnet
  implement: opus
  review: sonnet
`;

let root: string;

before(async () => {
  root = await makeTmpDir('watch-config');
});

after(async () => {
  await removeTmpDir(root);
});

async function load(watchSection: string): Promise<Awaited<ReturnType<typeof loadFactoryConfig>>> {
  const dir = await mkdtemp(join(root, 'case-'));
  const file = join(dir, 'factory.yml');
  await writeFile(file, `${BASE_YML}${watchSection}`, 'utf8');
  return loadFactoryConfig(file);
}

async function assertInvalid(watchSection: string, key: string): Promise<void> {
  await assert.rejects(load(watchSection), (err: unknown) => {
    assert.ok(err instanceof ConfigError, `a ConfigError is thrown, got: ${String(err)}`);
    assert.equal(err.key, key);
    assert.ok(err.message.includes(key), `the error names the key "${key}": ${err.message}`);
    return true;
  });
}

describe('factory.yml watch section (WATCH_SPEC §8)', () => {
  it('is optional: without it the watch checks every 5 minutes and notifies nobody', async () => {
    const config = await load('');
    assert.equal(config.watch, undefined);
    assert.equal(DEFAULT_WATCH_INTERVAL_MINUTES, 5);
    assert.deepEqual(watchSettings(config), { intervalMinutes: 5 });
  });

  it('loads the spec sample', async () => {
    const config = await load('watch:\n  interval-minutes: 5        # how often\n  notify: C0CSXFQ7BPG\n');
    assert.deepEqual(config.watch, { intervalMinutes: 5, notify: 'C0CSXFQ7BPG' });
    assert.deepEqual(watchSettings(config), { intervalMinutes: 5, notify: 'C0CSXFQ7BPG' });
  });

  it('defaults interval-minutes when only notify is given', async () => {
    const config = await load('watch:\n  notify: C0CSXFQ7BPG\n');
    assert.deepEqual(watchSettings(config), { intervalMinutes: 5, notify: 'C0CSXFQ7BPG' });
  });

  it('takes another interval and no notify', async () => {
    const config = await load('watch:\n  interval-minutes: 15\n');
    assert.deepEqual(watchSettings(config), { intervalMinutes: 15 });
  });

  it('rejects a zero, negative or non-numeric interval, naming watch.interval-minutes', async () => {
    await assertInvalid('watch:\n  interval-minutes: 0\n', 'watch.interval-minutes');
    await assertInvalid('watch:\n  interval-minutes: -1\n', 'watch.interval-minutes');
    await assertInvalid('watch:\n  interval-minutes: five\n', 'watch.interval-minutes');
  });

  it('rejects an empty notify, naming watch.notify', async () => {
    await assertInvalid('watch:\n  notify: ""\n', 'watch.notify');
  });

  it('rejects an unknown key in the watch section, naming it', async () => {
    await assertInvalid('watch:\n  interval: 5\n', 'watch.interval');
  });
});

describe('web section of factory.yml', () => {
  it('defaults to 127.0.0.1:4280 without a web section', async () => {
    assert.deepEqual(webSettings(await load('')), { host: '127.0.0.1', port: 4280 });
  });

  it('reads host and port, each defaulting alone', async () => {
    assert.deepEqual(webSettings(await load('web:\n  host: 0.0.0.0\n  port: 8080\n')), { host: '0.0.0.0', port: 8080 });
    assert.deepEqual(webSettings(await load('web:\n  port: 9000\n')), { host: '127.0.0.1', port: 9000 });
    assert.deepEqual(webSettings(await load('web:\n  host: localhost\n')), { host: 'localhost', port: 4280 });
  });

  it('rejects a bad port, an empty host and unknown keys', async () => {
    await assertInvalid('web:\n  port: 0\n', 'web.port');
    await assertInvalid('web:\n  port: 70000\n', 'web.port');
    await assertInvalid('web:\n  port: 1.5\n', 'web.port');
    await assertInvalid('web:\n  host: ""\n', 'web.host');
    await assertInvalid('web:\n  nope: 1\n', 'web.nope');
  });
});
