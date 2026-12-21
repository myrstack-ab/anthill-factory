import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { docsOnly } from '../../src/pr-review/rules.js';

const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe('docs-only rule (FAC-32)', () => {
  it('passes documentation files', () => {
    for (const p of ['README.md', 'docs/a.txt', 'x.rst', 'LICENSE', 'docs/CHANGELOG', 'a.MD']) {
      assert.deepEqual(docsOnly(files(p)), { pass: true }, p);
    }
    assert.deepEqual(docsOnly(files('README.md', 'docs/a.txt')), { pass: true });
  });

  it('fails on an empty changelist', () => {
    assert.deepEqual(docsOnly([]), { pass: false, reason: 'no changed files' });
  });

  it('fails on code extensions, including a code file with only comment changes', () => {
    for (const p of ['src/a.ts', 'a.py', 'run.sh', 'notes.ts.md', 'package.json', 'x.unknown', 'Makefile']) {
      assert.equal(docsOnly(files(p)).pass, false, p);
    }
    // The rule reads the path only: a comment-only change to a .ts file is still a code file.
    const result = docsOnly(files('README.md', 'src/commented.ts'));
    assert.equal(result.pass, false);
    assert.match((result as { reason: string }).reason, /src\/commented\.ts/);
  });

  it('checks the source of a rename', () => {
    assert.equal(docsOnly([{ path: 'a.md', previousPath: 'a.ts' }]).pass, false);
    assert.equal(docsOnly([{ path: 'b.md', previousPath: 'a.md' }]).pass, true);
  });
});
