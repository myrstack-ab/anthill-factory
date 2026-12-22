import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const OLD_SPEC = 'FACTORY_DEBUG' + '_SPEC';

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.git', 'data', '.factory-revision'].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(md|ts|yml|json)$/.test(name)) out.push(p);
  }
  return out;
};

describe('factory-debug docs', () => {
  it('has the feature doc and the condensed spec, and the old spec is gone', () => {
    assert.ok(existsSync('docs/features/factory-debug.md'));
    assert.ok(existsSync('docs/specs/factory-debug.md'));
    assert.ok(!existsSync(`${OLD_SPEC}.md`));
    assert.ok(readFileSync('docs/features/factory-debug.md', 'utf8').split('\n').length <= 110);
  });

  it('nothing but README.md refers to the old spec file', () => {
    const offenders = walk('.').filter(
      (f) => f !== 'README.md' && f !== join('.', 'README.md') && !f.endsWith('factory-debug-docs.test.ts') && readFileSync(f, 'utf8').includes(OLD_SPEC),
    );
    assert.deepEqual(offenders, []);
  });
});
