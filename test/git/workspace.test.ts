import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  branchName,
  changedFiles,
  changedLines,
  commitAll,
  createDetachedWorktree,
  createWorktree,
  diffFromBase,
  ensureClone,
  GitError,
  removeWorktree,
  repoPath,
  revParse,
  slugify,
  worktreePath,
} from '../../src/git/workspace.js';
import type { ChangedFile, Workspace } from '../../src/git/workspace.js';
import { applyChange, commitToOrigin, gitOut, GREET_SOURCE, lines, makeFixture, normPath, originHead } from '../fixture.js';
import type { Fixture } from '../fixture.js';

let fx: Fixture;
let repo: string;
let counter = 0;

before(async () => {
  fx = await makeFixture('workspace');
  repo = await ensureClone({ home: fx.home, project: 'fake', repo: 'owner/fake', remote: fx.origin });
});

after(async () => {
  await fx.cleanup();
});

/** A fresh worktree on its own branch from `origin/main`. */
async function freshWorktree(): Promise<Workspace> {
  counter += 1;
  return createWorktree({
    repo,
    path: worktreePath(fx.home, `FAC-${counter}`, 1),
    branch: branchName(`FAC-${counter}`, 'Workspace test'),
    base: 'main',
  });
}

function byPath(files: ChangedFile[]): Map<string, ChangedFile> {
  return new Map(files.map((file) => [file.path, file]));
}

describe('paths and branch names (spec §6)', () => {
  it('the clone of a project is <home>/repos/<project>', () => {
    assert.equal(repoPath('/h', 'spark'), join('/h', 'repos', 'spark'));
  });

  it('the worktree of a task run is <home>/worktrees/<ID>-<n>', () => {
    assert.equal(worktreePath('/h', 'FAC-12', 1), join('/h', 'worktrees', 'FAC-12-1'));
    assert.equal(worktreePath('/h', 'FAC-12', 3), join('/h', 'worktrees', 'FAC-12-3'));
  });

  it('the branch of run 1 is factory/<ID>-<slug>', () => {
    assert.equal(branchName('FAC-12', 'Empty state has no CTA', 1), 'factory/FAC-12-empty-state-has-no-cta');
  });

  it('the run number defaults to 1', () => {
    assert.equal(branchName('FAC-12', 'Empty state has no CTA'), 'factory/FAC-12-empty-state-has-no-cta');
  });

  it('the branch of run n > 1 is factory/<ID>-<slug>-<n>', () => {
    assert.equal(branchName('FAC-12', 'Empty state has no CTA', 2), 'factory/FAC-12-empty-state-has-no-cta-2');
    assert.equal(branchName('FAC-12', 'Empty state has no CTA', 11), 'factory/FAC-12-empty-state-has-no-cta-11');
  });

  it('branches of different runs of one task never collide', () => {
    const names = [1, 2, 3].map((n) => branchName('FAC-12', 'Same title', n));
    assert.equal(new Set(names).size, 3);
  });

  it('the slug holds only lower-case letters, digits and single dashes, so the branch is a valid ref', () => {
    const slug = slugify('Say "hi" & 100% <done>!  Now');
    assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.equal(slug, 'say-hi-100-done-now');
    gitOut(fx.origin, ['check-ref-format', '--branch', branchName('FAC-1', 'Say "hi" & 100% <done>!  Now')]);
  });

  it('a long title gives a bounded slug with no trailing dash', () => {
    const slug = slugify('word '.repeat(40));
    assert.ok(slug.length > 0 && slug.length <= 40, `slug length ${slug.length}`);
    assert.doesNotMatch(slug, /-$/);
  });
});

describe('ensureClone — clone and fetch from a local remote (spec §4.2 prepare, §6)', () => {
  it('clones the remote into <home>/repos/<project>', async () => {
    assert.equal(repo, repoPath(fx.home, 'fake'));
    assert.ok(existsSync(join(repo, '.git')));
    assert.equal(await readFile(join(repo, 'src', 'greet.js'), 'utf8'), GREET_SOURCE);
    assert.equal(await revParse(repo, 'origin/main'), originHead(fx));
  });

  it('fetches when the clone exists: a new commit on the remote becomes origin/<base>', async () => {
    const own = await makeFixture('workspace-fetch');
    try {
      const first = await ensureClone({ home: own.home, project: 'fake', repo: 'owner/fake', remote: own.origin });
      const prior = await revParse(first, 'origin/main');
      const sha = await commitToOrigin(own, { write: { 'NEWS.md': 'news\n' } }, 'Add news');
      assert.notEqual(sha, prior);

      const second = await ensureClone({ home: own.home, project: 'fake', repo: 'owner/fake', remote: own.origin });
      assert.equal(second, first);
      assert.equal(await revParse(second, 'origin/main'), sha);

      const ws = await createWorktree({ repo: second, path: worktreePath(own.home, 'FAC-1', 1), branch: 'factory/FAC-1-x', base: 'main' });
      assert.equal(ws.baseSha, sha);
      assert.ok(existsSync(join(ws.path, 'NEWS.md')));
    } finally {
      await own.cleanup();
    }
  });

  it('a remote that cannot be cloned throws GitError', async () => {
    await assert.rejects(
      ensureClone({ home: join(fx.root, 'home-missing'), project: 'fake', repo: 'owner/fake', remote: join(fx.root, 'no-such-remote') }),
      (err: unknown) => err instanceof GitError && err.name === 'GitError' && err.exitCode !== 0,
    );
  });
});

describe('createWorktree — a worktree on a new branch from the base (spec §4.2 prepare, §6)', () => {
  it('creates the directory with the base commit checked out', async () => {
    const ws = await freshWorktree();
    assert.ok(existsSync(ws.path));
    assert.equal(await readFile(join(ws.path, 'src', 'greet.js'), 'utf8'), GREET_SOURCE);
    assert.equal(gitOut(ws.path, ['rev-parse', 'HEAD']), originHead(fx));
  });

  it('returns the path, the branch and the sha of origin/<base>', async () => {
    counter += 1;
    const path = worktreePath(fx.home, `FAC-${counter}`, 1);
    const ws = await createWorktree({ repo, path, branch: 'factory/FAC-returns', base: 'main' });
    assert.deepEqual(ws, { path, branch: 'factory/FAC-returns', baseSha: originHead(fx) });
    assert.match(ws.baseSha, /^[0-9a-f]{40}$/);
  });

  it('the worktree is on the new branch, which exists in the clone', async () => {
    const ws = await freshWorktree();
    assert.equal(gitOut(ws.path, ['rev-parse', '--abbrev-ref', 'HEAD']), ws.branch);
    assert.equal(gitOut(repo, ['rev-parse', ws.branch]), ws.baseSha);
  });

  it('the worktree is listed by the clone', async () => {
    const ws = await freshWorktree();
    assert.ok(normPath(gitOut(repo, ['worktree', 'list', '--porcelain'])).includes(normPath(ws.path)));
  });

  it('an unknown base branch throws GitError', async () => {
    counter += 1;
    await assert.rejects(
      createWorktree({ repo, path: worktreePath(fx.home, `FAC-${counter}`, 1), branch: 'factory/FAC-nobase', base: 'no-such-branch' }),
      (err: unknown) => err instanceof GitError,
    );
  });
});

describe('commitAll (spec §7.2: the harness commits all changes in the worktree)', () => {
  it('commits new, modified and deleted files and returns true', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, {
      write: { 'src/greet.js': GREET_SOURCE.replace('hello', 'hi'), 'docs/new.md': 'new\n' },
      remove: ['README.md'],
    });
    assert.equal(await commitAll(ws.path, 'FAC-1: change three files'), true);
    assert.equal(gitOut(ws.path, ['status', '--porcelain']), '');
    assert.notEqual(gitOut(ws.path, ['rev-parse', 'HEAD']), ws.baseSha);
    assert.equal(gitOut(ws.path, ['rev-parse', 'HEAD~1']), ws.baseSha);
    const committed = gitOut(ws.path, ['show', '--name-only', '--format=', 'HEAD']).split(/\r?\n/).sort();
    assert.deepEqual(committed, ['README.md', 'docs/new.md', 'src/greet.js']);
  });

  it('uses the message as the commit subject, special characters intact', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'a.txt': 'a\n' } });
    const message = 'FAC-7: Say "hi" & 100% <done>! ^caret |pipe';
    await commitAll(ws.path, message);
    assert.equal(gitOut(ws.path, ['log', '-1', '--format=%s']), message);
  });

  it('returns false and creates no commit when nothing changed', async () => {
    const ws = await freshWorktree();
    assert.equal(await commitAll(ws.path, 'FAC-1: nothing'), false);
    assert.equal(gitOut(ws.path, ['rev-parse', 'HEAD']), ws.baseSha);
  });

  it('commits on the worktree branch only: the base branch of the clone does not move', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'a.txt': 'a\n' } });
    await commitAll(ws.path, 'FAC-1: a');
    assert.equal(gitOut(repo, ['rev-parse', ws.branch]), gitOut(ws.path, ['rev-parse', 'HEAD']));
    assert.equal(gitOut(repo, ['rev-parse', 'origin/main']), ws.baseSha);
  });
});

describe('diffFromBase (spec §7.2 change-exists, §7.4 review input)', () => {
  it('is empty when nothing was committed on top of the base', async () => {
    const ws = await freshWorktree();
    assert.equal((await diffFromBase(ws.path, ws.baseSha)).trim(), '');
  });

  it('holds the committed change as a unified diff', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'src/greet.js': GREET_SOURCE.replace("'hello'", "'hello, world'") } });
    await commitAll(ws.path, 'FAC-1: greet the world');
    const diff = await diffFromBase(ws.path, ws.baseSha);
    assert.match(diff, /^diff --git a\/src\/greet\.js b\/src\/greet\.js$/m);
    assert.match(diff, /^-  return 'hello';$/m);
    assert.match(diff, /^\+  return 'hello, world';$/m);
  });

  it('covers every commit since the base, not only the last one', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'one.txt': 'one\n' } });
    await commitAll(ws.path, 'FAC-1: one');
    await applyChange(ws.path, { write: { 'two.txt': 'two\n' } });
    await commitAll(ws.path, 'FAC-1: two');
    const diff = await diffFromBase(ws.path, ws.baseSha);
    assert.match(diff, /b\/one\.txt/);
    assert.match(diff, /b\/two\.txt/);
  });
});

describe('changedFiles — status and line counts (spec §7.2 size, protected, tests-kept, tests-added)', () => {
  it('is empty when nothing was committed on top of the base', async () => {
    const ws = await freshWorktree();
    assert.deepEqual(await changedFiles(ws.path, ws.baseSha), []);
  });

  it('reports an added file with its added lines', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'docs/guide/new.md': lines(4) } });
    await commitAll(ws.path, 'FAC-1: add');
    assert.deepEqual(await changedFiles(ws.path, ws.baseSha), [{ path: 'docs/guide/new.md', status: 'added', added: 4, removed: 0 }]);
  });

  it('reports a modified file with its added and removed lines', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'src/greet.js': GREET_SOURCE.replace("'hello'", "'hi'") + '// one more line\n' } });
    await commitAll(ws.path, 'FAC-1: modify');
    assert.deepEqual(await changedFiles(ws.path, ws.baseSha), [{ path: 'src/greet.js', status: 'modified', added: 2, removed: 1 }]);
  });

  it('reports a deleted file with its removed lines', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { remove: ['tests/greet.test.js'] });
    await commitAll(ws.path, 'FAC-1: delete');
    assert.deepEqual(await changedFiles(ws.path, ws.baseSha), [{ path: 'tests/greet.test.js', status: 'deleted', added: 0, removed: 3 }]);
  });

  it('reports a mixed change: every file once, forward-slash paths relative to the repository root', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, {
      write: {
        'src/greet.js': GREET_SOURCE.replace("'hello'", "'hi'"),
        'sub dir/deep/new.test.js': lines(2, '// t'),
      },
      remove: ['README.md'],
    });
    await commitAll(ws.path, 'FAC-1: mixed');
    const files = await changedFiles(ws.path, ws.baseSha);
    assert.equal(files.length, 3);
    const map = byPath(files);
    assert.deepEqual(map.get('src/greet.js'), { path: 'src/greet.js', status: 'modified', added: 1, removed: 1 });
    assert.deepEqual(map.get('sub dir/deep/new.test.js'), { path: 'sub dir/deep/new.test.js', status: 'added', added: 2, removed: 0 });
    assert.deepEqual(map.get('README.md'), { path: 'README.md', status: 'deleted', added: 0, removed: 1 });
    assert.equal(changedLines(files), 5);
  });

  it('covers every commit since the base', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'one.txt': 'one\n' } });
    await commitAll(ws.path, 'FAC-1: one');
    await applyChange(ws.path, { write: { 'two.txt': 'two\n' } });
    await commitAll(ws.path, 'FAC-1: two');
    const paths = (await changedFiles(ws.path, ws.baseSha)).map((file) => file.path).sort();
    assert.deepEqual(paths, ['one.txt', 'two.txt']);
  });

  it('changedLines sums added and removed lines over the files', () => {
    assert.equal(changedLines([]), 0);
    assert.equal(
      changedLines([
        { path: 'a', status: 'added', added: 7, removed: 0 },
        { path: 'b', status: 'modified', added: 2, removed: 3 },
        { path: 'c', status: 'deleted', added: 0, removed: 10 },
      ]),
      22,
    );
  });
});

describe('createDetachedWorktree — a second worktree at a commit (spec §7.3 step 1)', () => {
  it('checks the commit out with a detached HEAD, without the change made on top of it', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'src/greet.js': GREET_SOURCE.replace("'hello'", "'hi'"), 'added.txt': 'x\n' } });
    await commitAll(ws.path, 'FAC-1: change');

    const second = `${ws.path}-second`;
    await createDetachedWorktree(repo, second, ws.baseSha);
    assert.equal(gitOut(second, ['rev-parse', 'HEAD']), ws.baseSha);
    assert.equal(gitOut(second, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
    assert.equal(await readFile(join(second, 'src', 'greet.js'), 'utf8'), GREET_SOURCE);
    assert.equal(existsSync(join(second, 'added.txt')), false);
    // The first worktree is untouched.
    assert.equal(gitOut(ws.path, ['rev-parse', '--abbrev-ref', 'HEAD']), ws.branch);
    assert.ok(existsSync(join(ws.path, 'added.txt')));
  });
});

describe('removeWorktree (spec §4.3 exit routine, §6, §7.3)', () => {
  it('removes the directory and the registration, and keeps the branch', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'a.txt': 'a\n' } });
    await commitAll(ws.path, 'FAC-1: a');
    const head = gitOut(ws.path, ['rev-parse', 'HEAD']);

    await removeWorktree(repo, ws.path);
    assert.equal(existsSync(ws.path), false);
    assert.equal(normPath(gitOut(repo, ['worktree', 'list', '--porcelain'])).includes(normPath(ws.path)), false);
    assert.equal(gitOut(repo, ['rev-parse', ws.branch]), head);
  });

  it('removes a worktree that holds uncommitted and untracked files', async () => {
    const ws = await freshWorktree();
    await applyChange(ws.path, { write: { 'src/greet.js': 'dirty\n', 'untracked.txt': 'u\n' } });
    await removeWorktree(repo, ws.path);
    assert.equal(existsSync(ws.path), false);
  });

  it('removes a detached worktree', async () => {
    const ws = await freshWorktree();
    const second = `${ws.path}-second`;
    await createDetachedWorktree(repo, second, ws.baseSha);
    await removeWorktree(repo, second);
    assert.equal(existsSync(second), false);
    assert.ok(existsSync(ws.path));
  });

  it('does nothing when the worktree does not exist', async () => {
    await removeWorktree(repo, join(fx.home, 'worktrees', 'never-created'));
  });

  it('the path can be used for a new worktree afterwards', async () => {
    const ws = await freshWorktree();
    await removeWorktree(repo, ws.path);
    const again = await createWorktree({ repo, path: ws.path, branch: `${ws.branch}-2`, base: 'main' });
    assert.ok(existsSync(again.path));
    assert.equal(gitOut(again.path, ['rev-parse', '--abbrev-ref', 'HEAD']), `${ws.branch}-2`);
  });
});

describe('repo lock (FAC-20)', () => {
  it('concurrent worktree creation and fetches on one clone all succeed', async () => {
    const results = await Promise.all([
      freshWorktree(),
      freshWorktree(),
      freshWorktree(),
      ensureClone({ home: fx.home, project: 'fake', repo: 'owner/fake', remote: fx.origin }),
      ensureClone({ home: fx.home, project: 'fake', repo: 'owner/fake', remote: fx.origin }),
    ]);
    assert.equal(results.length, 5);
    for (const r of results.slice(0, 3) as Workspace[]) assert.ok(existsSync(r.path));
  });
});
