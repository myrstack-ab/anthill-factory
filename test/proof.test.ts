import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PROOF, changeTypesSchema, materialDir, materialUrl, missingMaterial, proofBrief, requiredProof, uniqueTypes } from '../src/proof.js';
import type { ProofSettings } from '../src/proof.js';
import { CHANGE_TYPES } from '../src/types.js';

function settings(kinds: Partial<ProofSettings['kinds']>): ProofSettings {
  return { dir: '.factory/proof', kinds: { ...DEFAULT_PROOF.kinds, ...kinds } };
}

describe('changeTypesSchema (FACTORY_SPEC §7.6)', () => {
  it('knows the thirteen change types', () => {
    assert.equal(CHANGE_TYPES.length, 13);
  });

  it('accepts a classification with several types', () => {
    assert.deepEqual(changeTypesSchema.parse(['ui', 'feature']), ['ui', 'feature']);
  });

  it('uniqueTypes drops a duplicate', () => {
    assert.deepEqual(uniqueTypes(changeTypesSchema.parse(['ui', 'ui', 'docs'])), ['ui', 'docs']);
  });

  it('rejects an unknown type and an empty list', () => {
    assert.equal(changeTypesSchema.safeParse(['ui', 'performance']).success, false);
    assert.equal(changeTypesSchema.safeParse([]).success, false);
  });
});

describe('requiredProof (FACTORY_SPEC §7.6)', () => {
  it('with the default settings, ui requires screenshots with a report', () => {
    assert.deepEqual(requiredProof(['ui'], DEFAULT_PROOF), [{ kind: 'screenshots', changeType: 'ui', report: true }]);
  });

  it('every kind is on by default', () => {
    const kinds = requiredProof(['ui', 'non-functional', 'business-logic', 'feature'], DEFAULT_PROOF).map((r) => r.kind);
    assert.deepEqual(kinds, ['screenshots', 'load-test', 'spec-change', 'feature-docs']);
  });

  it('types without a proof kind require nothing', () => {
    assert.deepEqual(requiredProof(['docs', 'fix', 'config', 'other'], DEFAULT_PROOF), []);
  });

  it('a kind with proof off is not required', () => {
    assert.deepEqual(requiredProof(['non-functional'], settings({ 'load-test': { proof: false, report: true } })), []);
  });

  it('no proof implies no report: proof off with report on yields no requirement', () => {
    const reqs = requiredProof(['ui'], settings({ screenshots: { proof: false, report: true } }));
    assert.deepEqual(reqs, []);
  });

  it('proof on and report off requires the material only', () => {
    const reqs = requiredProof(['ui'], settings({ screenshots: { proof: true, report: false } }));
    assert.deepEqual(reqs, [{ kind: 'screenshots', changeType: 'ui', report: false }]);
  });
});

describe('missingMaterial', () => {
  const req = { kind: 'screenshots' as const, changeType: 'ui' as const, report: true };
  const dir = materialDir(DEFAULT_PROOF, 'FAC-1', 'screenshots');
  const file = (name: string, status: 'added' | 'modified' | 'deleted' = 'added') => ({ path: `${dir}/${name}`, status });

  it('is satisfied by an image and a report', () => {
    assert.deepEqual(missingMaterial(req, [file('a.png'), file('REPORT.md')], DEFAULT_PROOF, 'FAC-1'), []);
  });

  it('lists a missing image', () => {
    const missing = missingMaterial(req, [file('REPORT.md')], DEFAULT_PROOF, 'FAC-1');
    assert.equal(missing.length, 1);
    assert.ok(missing[0]!.includes(`no image under ${dir}/`));
  });

  it('a file that is not an image does not satisfy screenshots', () => {
    assert.equal(missingMaterial(req, [file('notes.txt'), file('REPORT.md')], DEFAULT_PROOF, 'FAC-1').length, 1);
  });

  it('lists a missing report only when one is required', () => {
    assert.equal(missingMaterial(req, [file('a.png')], DEFAULT_PROOF, 'FAC-1').length, 1);
    assert.deepEqual(missingMaterial({ ...req, report: false }, [file('a.png')], DEFAULT_PROOF, 'FAC-1'), []);
  });

  it('a deleted file or a file of another task counts for nothing', () => {
    const other = { path: '.factory/proof/FAC-2/screenshots/a.png', status: 'added' as const };
    assert.equal(missingMaterial({ ...req, report: false }, [file('a.png', 'deleted'), other], DEFAULT_PROOF, 'FAC-1').length, 1);
  });

  it('another kind needs any file besides the report', () => {
    const docs = { kind: 'feature-docs' as const, changeType: 'feature' as const, report: false };
    const d = materialDir(DEFAULT_PROOF, 'FAC-1', 'feature-docs');
    assert.equal(missingMaterial(docs, [{ path: `${d}/REPORT.md`, status: 'added' }], DEFAULT_PROOF, 'FAC-1').length, 1);
    assert.deepEqual(missingMaterial(docs, [{ path: `${d}/usage.md`, status: 'added' }], DEFAULT_PROOF, 'FAC-1'), []);
  });
});

describe('materialUrl and proofBrief', () => {
  it('links to a raw file at a commit', () => {
    assert.equal(materialUrl('o/r', 'abc123', 'a b/c.png'), 'https://github.com/o/r/blob/abc123/a%20b/c.png?raw=true');
  });

  it('the brief names the directory of each required kind', () => {
    const brief = proofBrief(requiredProof(['ui'], DEFAULT_PROOF), DEFAULT_PROOF, 'FAC-1');
    assert.ok(brief.includes('.factory/proof/FAC-1/screenshots/'));
    assert.ok(brief.includes('REPORT.md'));
  });
});
