import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { exec } from '../src/exec.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

let cwd: string;

before(async () => {
  cwd = await makeTmpDir('exec');
  await writeFile(join(cwd, 'marker.txt'), 'here', 'utf8');
});

after(async () => {
  await removeTmpDir(cwd);
});

describe('exec (spec §11)', () => {
  it('resolves with exit code 0 and the captured output', async () => {
    const result = await exec(`node -e "console.log('hello from exec')"`, { cwd, timeoutMs: 30_000 });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /hello from exec/);
    assert.equal(result.timedOut, false);
  });

  it('resolves, not rejects, with a non-zero exit code', async () => {
    const result = await exec(`node -e "process.exit(3)"`, { cwd, timeoutMs: 30_000 });
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
  });

  it('captures stdout and stderr combined, also on failure', async () => {
    const result = await exec(
      `node -e "console.log('to-stdout'); console.error('to-stderr'); process.exit(2)"`,
      { cwd, timeoutMs: 30_000 },
    );
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /to-stdout/);
    assert.match(result.output, /to-stderr/);
  });

  it('runs the command in the given cwd', async () => {
    const result = await exec(`node -e "console.log(require('fs').existsSync('marker.txt') ? 'found' : 'missing')"`, {
      cwd,
      timeoutMs: 30_000,
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /found/);
  });

  it('resolves with a non-zero exit code for a command that does not exist', async () => {
    const result = await exec('factory-no-such-command-xyz', { cwd, timeoutMs: 30_000 });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.timedOut, false);
  });

  it('a command that outlives the timeout resolves with timedOut and is not waited for', async () => {
    const started = Date.now();
    const result = await exec(`node -e "setTimeout(function () {}, 60000)"`, { cwd, timeoutMs: 500 });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true);
    assert.notEqual(result.exitCode, 0);
    assert.ok(elapsed < 30_000, `returned after ${elapsed} ms, well before the command's 60 s`);
  });

  it('keeps the output produced before the timeout', async () => {
    const result = await exec(
      `node -e "console.log('before-timeout'); setTimeout(function () {}, 60000)"`,
      { cwd, timeoutMs: 3000 },
    );
    assert.equal(result.timedOut, true);
    assert.match(result.output, /before-timeout/);
  });
});
