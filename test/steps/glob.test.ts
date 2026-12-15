import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { matchGlob, matchesAny } from '../../src/steps/gates.js';

describe('matchGlob — literals and root anchoring (spec §6)', () => {
  it('a literal glob matches exactly that root path', () => {
    assert.equal(matchGlob('go.sum', 'go.sum'), true);
  });

  it('a literal glob does not match the same file name in a subdirectory', () => {
    assert.equal(matchGlob('go.sum', 'a/go.sum'), false);
    assert.equal(matchGlob('go.sum', 'a/b/go.sum'), false);
  });

  it('a literal glob does not match a path it is only a prefix or suffix of', () => {
    assert.equal(matchGlob('go.sum', 'go.sum.bak'), false);
    assert.equal(matchGlob('go.sum', 'xgo.sum'), false);
    assert.equal(matchGlob('src', 'src/a.js'), false);
  });

  it('a literal glob with directories matches only that full path', () => {
    assert.equal(matchGlob('src/app/main.go', 'src/app/main.go'), true);
    assert.equal(matchGlob('src/app/main.go', 'x/src/app/main.go'), false);
    assert.equal(matchGlob('app/main.go', 'src/app/main.go'), false);
  });

  it('a dot in a literal is a literal dot, not any character', () => {
    assert.equal(matchGlob('go.sum', 'goXsum'), false);
  });
});

describe('matchGlob — `**` (spec §6)', () => {
  it('`**/<name>` matches the file at the root and at any depth', () => {
    assert.equal(matchGlob('**/go.sum', 'go.sum'), true);
    assert.equal(matchGlob('**/go.sum', 'a/go.sum'), true);
    assert.equal(matchGlob('**/go.sum', 'a/b/c/go.sum'), true);
  });

  it('`**/<name>` does not match another file name', () => {
    assert.equal(matchGlob('**/go.sum', 'a/go.mod'), false);
    assert.equal(matchGlob('**/go.sum', 'a/go.sum/x'), false);
  });

  it('`<dir>/**` matches everything under the directory at any depth', () => {
    assert.equal(matchGlob('.github/**', '.github/dependabot.yml'), true);
    assert.equal(matchGlob('.github/**', '.github/workflows/ci.yml'), true);
  });

  it('`<dir>/**` is anchored at the root: a nested directory of that name does not match', () => {
    assert.equal(matchGlob('.github/**', 'docs/.github/ci.yml'), false);
    assert.equal(matchGlob('.github/**', '.githubx/ci.yml'), false);
  });

  it('`**` in the middle spans zero or more directories', () => {
    assert.equal(matchGlob('src/**/x.ts', 'src/x.ts'), true);
    assert.equal(matchGlob('src/**/x.ts', 'src/a/b/x.ts'), true);
    assert.equal(matchGlob('src/**/x.ts', 'lib/a/x.ts'), false);
  });
});

describe('matchGlob — `*` (spec §6, §8 sample globs)', () => {
  it('`*` matches any run of characters inside one path segment', () => {
    assert.equal(matchGlob('*.md', 'README.md'), true);
    assert.equal(matchGlob('src/*.js', 'src/greet.js'), true);
    assert.equal(matchGlob('*.md', 'README.txt'), false);
  });

  it('`*` does not cross a `/`', () => {
    assert.equal(matchGlob('*.md', 'docs/README.md'), false);
    assert.equal(matchGlob('src/*.js', 'src/a/greet.js'), false);
  });

  it('`**/*_test.go` matches test files at the root and at any depth, and nothing else', () => {
    assert.equal(matchGlob('**/*_test.go', 'x_test.go'), true);
    assert.equal(matchGlob('**/*_test.go', 'pkg/graph/x_test.go'), true);
    assert.equal(matchGlob('**/*_test.go', 'pkg/graph/x.go'), false);
    assert.equal(matchGlob('**/*_test.go', 'pkg/x_test.go.orig'), false);
  });

  it('`**/.env*` matches `.env` and its variants at any depth', () => {
    assert.equal(matchGlob('**/.env*', '.env'), true);
    assert.equal(matchGlob('**/.env*', '.env.local'), true);
    assert.equal(matchGlob('**/.env*', 'services/api/.env.production'), true);
    assert.equal(matchGlob('**/.env*', 'services/api/env.ts'), false);
  });

  it('a `*` in the middle of a segment matches around literals', () => {
    assert.equal(matchGlob('tests/*.test.js', 'tests/greet.test.js'), true);
    assert.equal(matchGlob('tests/a*z.js', 'tests/abcz.js'), true);
    assert.equal(matchGlob('tests/a*z.js', 'tests/abc.js'), false);
  });
});

describe('matchesAny (spec §6)', () => {
  const globs = ['.github/**', '**/.env*', 'go.sum'];

  it('is true when one of the globs matches', () => {
    assert.equal(matchesAny(globs, 'go.sum'), true);
    assert.equal(matchesAny(globs, 'a/.env'), true);
    assert.equal(matchesAny(globs, '.github/workflows/ci.yml'), true);
  });

  it('is false when none matches, and for an empty glob list', () => {
    assert.equal(matchesAny(globs, 'a/go.sum'), false);
    assert.equal(matchesAny(globs, 'src/main.go'), false);
    assert.equal(matchesAny([], 'go.sum'), false);
  });
});
