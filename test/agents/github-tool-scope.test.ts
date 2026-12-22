import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sources(p)));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('github tool scope (FAC-51)', () => {
  it('only the controller step imports it, and scripts/ has no new script', async () => {
    const users: string[] = [];
    for (const file of await sources('src')) {
      if (file.endsWith('github-tool.ts')) continue;
      if ((await readFile(file, 'utf8')).includes('github-tool')) users.push(file);
    }
    assert.deepEqual(users, [join('src', 'steps', 'controller.ts')]);
    assert.deepEqual((await readdir('scripts')).sort(), ['claude-env.zsh', 'control.sh', 'git-bootstrap.sh']);
  });
});
