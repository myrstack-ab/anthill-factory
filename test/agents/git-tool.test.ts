import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { GIT_READ_COMMANDS, createGitReadTool, deniedGitArgs } from '../../src/agents/git-tool.js';
import { gitOut } from '../fixture.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

let root: string;
before(async () => {
  root = await makeTmpDir('git-tool');
  gitOut(root, ['init', '-b', 'main']);
  await writeFile(join(root, 'a.txt'), 'one\n');
  gitOut(root, ['add', '-A']);
  gitOut(root, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'FIRST-COMMIT']);
});
after(async () => {
  await removeTmpDir(root);
});

describe('read-only git tool', () => {
  it('allows the read commands', () => {
    for (const cmd of ['log', 'show', 'diff', 'blame', 'grep', 'rev-parse']) {
      assert.ok((GIT_READ_COMMANDS as readonly string[]).includes(cmd), cmd);
      assert.equal(deniedGitArgs([cmd]), undefined, cmd);
    }
    assert.equal(deniedGitArgs(['log', '--oneline', '-5']), undefined);
  });

  it('denies every command that writes', () => {
    for (const cmd of ['commit', 'push', 'reset', 'checkout', 'switch', 'restore', 'rebase', 'merge', 'branch', 'tag', 'stash', 'clean', 'fetch', 'pull', 'remote', 'config']) {
      assert.match(deniedGitArgs([cmd]) ?? '', /not allowed/, cmd);
    }
    assert.notEqual(deniedGitArgs([]), undefined);
  });

  it('denies options that run code or write files', () => {
    assert.notEqual(deniedGitArgs(['-c', 'x=y', 'log']), undefined);
    assert.notEqual(deniedGitArgs(['diff', '--output=f']), undefined);
    assert.notEqual(deniedGitArgs(['grep', '-O', 'vim']), undefined);
    assert.notEqual(deniedGitArgs(['log', '--ext-diff']), undefined);
  });

  it('runs git log in the repository and refuses a write command', async () => {
    const tool = createGitReadTool(root);
    const ok = (await tool.handler({ args: ['log', '--oneline'] }, {})) as { content: { text: string }[]; isError?: boolean };
    assert.equal(ok.isError, undefined);
    assert.match(ok.content[0]!.text, /FIRST-COMMIT/);
    const refused = (await tool.handler({ args: ['commit', '-m', 'x'] }, {})) as { content: { text: string }[]; isError?: boolean };
    assert.equal(refused.isError, true);
  });
});
