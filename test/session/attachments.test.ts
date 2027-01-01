import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkAttachments, MAX_ATTACHMENTS } from '../../src/session/attachments.js';

let base = '';
let cwd = '';
let home = '';
let outside = '';

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'fac79-')));
  cwd = join(base, 'cwd');
  home = join(base, 'home');
  outside = join(base, 'outside');
  for (const d of [cwd, home, outside]) await mkdir(d);
  await writeFile(join(cwd, 'a.png'), 'a');
  await writeFile(join(home, 'b.png'), 'b');
  await writeFile(join(outside, 'c.png'), 'c');
  await mkdir(join(cwd, 'dir'));
  await symlink(join(outside, 'c.png'), join(cwd, 'link.png'));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const opts = () => ({ cwd, roots: [cwd, home] });

describe('checkAttachments (FAC-79)', () => {
  it('accepts relative and absolute files, with default and given titles', async () => {
    const r = await checkAttachments([{ path: 'a.png' }, { path: join(home, 'b.png'), title: 'B' }], opts());
    assert.deepEqual(r.files, [{ path: join(cwd, 'a.png'), title: 'a.png' }, { path: join(home, 'b.png'), title: 'B' }]);
    assert.deepEqual(r.skipped, []);
  });

  it('skips missing, directory, outside and symlinked-outside paths with reasons', async () => {
    const r = await checkAttachments(
      [{ path: 'nope.png' }, { path: 'dir' }, { path: join(outside, 'c.png') }, { path: 'link.png' }],
      opts(),
    );
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.skipped.map((s) => s.reason), ['not found', 'not a file', 'outside the checkout and the factory home', 'outside the checkout and the factory home']);
  });

  it('skips an unreadable file', { skip: process.getuid?.() === 0 }, async () => {
    const f = join(cwd, 'secret.png');
    await writeFile(f, 's');
    await chmod(f, 0);
    const r = await checkAttachments([{ path: 'secret.png' }], opts());
    assert.deepEqual(r.skipped, [{ path: 'secret.png', reason: 'not readable' }]);
  });

  it('drops duplicates and skips files past the limit', async () => {
    const many: { path: string }[] = [];
    for (let i = 0; i < MAX_ATTACHMENTS + 1; i++) {
      await writeFile(join(cwd, `m${i}.png`), 'x');
      many.push({ path: `m${i}.png` });
    }
    const r = await checkAttachments([{ path: 'a.png' }, { path: 'a.png' }, ...many], opts());
    assert.equal(r.files.length, MAX_ATTACHMENTS);
    assert.equal(r.skipped.length, 2);
    assert.match(r.skipped[0]!.reason, /more than 10/);
  });
});
