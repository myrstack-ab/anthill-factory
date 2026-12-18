import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildPriceBook } from '../../eval/prices.js';
import { buildReport, caseSplit, expiredCacheExtra, projectedCost, projectedLabel, readResults, renderReport, strategyRows } from '../../eval/report.js';
import type { CaseResult, PerCall } from '../../eval/results.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

function call(step: string, attempt: number, resumed: boolean, costUsd: number, firstCacheReadIn = 0, model = 'claude-sonnet-5-5'): PerCall {
  // One model entry worth costUsd at the sonnet table rates: output tokens only ($10 / MTok).
  const models = [{ model, uncachedIn: 0, cacheReadIn: 0, cacheWrite5mIn: 0, cacheWrite1hIn: 0, tokensOut: Math.round(costUsd * 100_000), costUsd: null }];
  return { step, run: 1, attempt, resumed, costUsd, tokensIn: 1000, tokensOut: 100, readCalls: 4, readerCalls: 1, readerCostUsd: 0.05, rereads: 2, firstCacheReadIn, model, models };
}

function result(scenario: string, strategy: CaseResult['strategy'], costUsd: number, perCall: PerCall[], overrides: Partial<CaseResult> = {}): CaseResult {
  return {
    scenario,
    strategy,
    cacheTtl: '5m',
    fixturePatch: null,
    repeat: 1,
    startedAt: '2026-12-17T10:00:00.000Z',
    endedAt: '2026-12-17T10:03:00.000Z',
    wallMs: 180_000,
    ending: 'completed',
    endingStep: 'report',
    endingReason: 'completed',
    runs: 1,
    planRounds: 0,
    implementAttempts: 2,
    rewinds: [],
    faultsTriggered: [],
    faultsNotTriggered: [],
    final: { build: true, test: true, checks: {} },
    totals: { costUsd, costComplete: true, tokensIn: 1000, tokensOut: 100, uncachedIn: 100, cacheReadIn: 600, cacheWriteIn: 300, durationMs: 1000 },
    steps: {},
    perCall,
    ...overrides,
  };
}

describe('expired-cache projection', () => {
  const book = buildPriceBook([]);

  it('re-prices a resumed call’s first cache read from the read rate to the write rate of the lifetime', () => {
    // sonnet table: read 0.1, write 5m 2.5, write 1h 4 $/MTok
    assert.ok(Math.abs(expiredCacheExtra({ resumed: true, firstCacheReadIn: 1_000_000, model: 'claude-sonnet-5-5' }, '5m', book)! - 2.4) < 1e-9);
    assert.ok(Math.abs(expiredCacheExtra({ resumed: true, firstCacheReadIn: 1_000_000, model: 'claude-sonnet-5-5' }, '1h', book)! - 3.9) < 1e-9);
    // opus: (8 − 0.2) × 0.2M
    assert.ok(Math.abs(expiredCacheExtra({ resumed: true, firstCacheReadIn: 200_000, model: 'claude-opus-5-5' }, '1h', book)! - 1.56) < 1e-9);
    assert.equal(expiredCacheExtra({ resumed: false, firstCacheReadIn: 200_000, model: 'opus' }, '1h', book), 0);
    assert.equal(expiredCacheExtra({ resumed: true, firstCacheReadIn: 10, model: 'mystery' }, '1h', book), null);
  });

  it('adds the change of every resumed call to the case cost and split, and counts unpriced calls', () => {
    const r = result('s', 'warm', 1, [call('plan', 1, false, 0.5, 9999), call('plan', 2, true, 0.2, 100_000, 'claude-opus-5-5'), call('implement', 2, true, 0.3, 10, 'x')]);
    const projected = projectedCost({ ...r, cacheTtl: '1h' }, book);
    // opus 1h: 0.1M × (8 − 0.2)
    assert.ok(Math.abs(projected.costUsd - (1 + 0.78)) < 1e-9);
    assert.ok(Math.abs(projected.split.cacheWrite - 0.8) < 1e-9);
    assert.ok(Math.abs(projected.split.cacheRead + 0.02) < 1e-9);
    assert.equal(projected.unpriced, 1);
    assert.equal(caseSplit(r, book).unpriced, 1);
  });
});

describe('report', () => {
  const results = [
    result('os-test-1', 'warm', 1, [call('implement', 1, false, 0.6), call('implement', 2, true, 0.4, 200_000)]),
    result('os-test-1', 'warm', 3, [call('implement', 1, false, 0.6), call('implement', 2, true, 0.4, 200_000)], { cacheTtl: '1h' }),
    result('os-test-1', 'cold', 2, [call('implement', 1, false, 0.6), call('implement', 2, false, 1.4)]),
    result('os-test-1', 'cold', 4, [call('implement', 1, false, 0.6), call('implement', 2, false, 1.4)], { ending: 'aborted', final: { build: true, test: false, checks: {} } }),
    result('sd-approve', 'notes', 3, [call('plan', 1, false, 1)], { harnessError: 'too many runs' }),
  ];

  it('makes one row per strategy in cold, warm, notes order with the projection after warm', () => {
    const rows = strategyRows('os-test-1', results.filter((r) => r.scenario === 'os-test-1'));
    assert.deepEqual(rows.map((r) => r.strategy), ['cold 5m', 'warm 5m', projectedLabel('5m'), 'warm 1h', projectedLabel('1h')]);
    const cold = rows[0]!;
    assert.equal(cold.cases, 2);
    assert.equal(cold.completed, 1);
    assert.equal(cold.finalPassed, 1);
    assert.deepEqual(cold.cost, { mean: 3, min: 2, max: 4 });
    assert.equal(cold.implementLoopBackCost, 1.4);
    assert.equal(cold.planLoopBackCost, null);
    assert.equal(cold.cachedShare, 0.6);
    assert.equal(cold.loopBackReads, 4);
    assert.equal(cold.loopBackRereads, 2);
    // Two calls per case, each with one reader call worth $0.05.
    assert.equal(cold.readerCalls, 2);
    assert.ok(Math.abs(cold.readerCostUsd! - 0.1) < 1e-9);
    // Split at the sonnet table: each call's output tokens are worth its cost.
    assert.ok(Math.abs(cold.split!.output - 2) < 1e-9);
    assert.equal(cold.split!.cacheRead, 0);
    // 5m: 0.2M × (2.5 − 0.1); 1h: 0.2M × (4 − 0.1)
    assert.ok(Math.abs(rows[2]!.cost!.mean - (1 + 0.48)) < 1e-9);
    assert.ok(Math.abs(rows[4]!.cost!.mean - (3 + 0.78)) < 1e-9);
    assert.equal(rows[2]!.unpriced, 0);
  });

  it('a result without reader fields counts no reader calls', () => {
    const legacy = call('implement', 1, false, 1) as Partial<PerCall>;
    delete legacy.readerCalls;
    delete legacy.readerCostUsd;
    const [row] = strategyRows('old', [result('old', 'cold', 1, [legacy as PerCall])]);
    assert.equal(row!.readerCalls, 0);
    assert.equal(row!.readerCostUsd, 0);
  });

  it('renders per-scenario tables, totals, and lists problems and untriggered faults', () => {
    const report = buildReport(
      '/out',
      results.map((r, i) => ({ path: `case-${i}`, result: i === 0 ? { ...r, faultsNotTriggered: ['t1'] } : r })),
      [{ case: 'case-9', problem: 'no result.json (the case did not finish)' }],
    );
    const md = renderReport(report);
    assert.match(md, /^# Loop-back eval report/);
    assert.match(md, /## os-test-1\n/);
    assert.match(md, /## sd-approve\n/);
    assert.match(md, /## Totals across scenarios/);
    assert.match(md, /\| cold 5m \| 2 \| 1 \| 1 \| \$3\.00 \(\$2\.00–\$4\.00\) \| \$0\.00 \| \$0\.00 \| \$0\.00 \| \$2\.00 \|/);
    assert.match(md, /\| warm 5m \(cache expired, projected\) \| 1 \| 1 \| 1 \| \$1\.48 \|/);
    assert.match(md, /\| Reader calls \| Reader \$ \|\n/);
    assert.match(md, /\| cold 5m \|[^\n]*\| 2\.0 \| \$0\.10 \|\n/);
    assert.match(md, /## Prices/);
    assert.match(md, /- claude-sonnet-5-5: in 2, cache read 0\.1, write 5m 2\.5, write 1h 4, out 10 \$\/MTok \(table, 0 calls\)/);
    assert.match(md, /- case-0: t1/);
    assert.match(md, /- case-9: no result\.json/);
    assert.match(md, /- case-4: harness error: too many runs/);
  });

  it('reads results below a directory and reports a case without result.json', async () => {
    const dir = await makeTmpDir('eval-report');
    try {
      await mkdir(join(dir, 'a'), { recursive: true });
      await writeFile(join(dir, 'a', 'result.json'), JSON.stringify(results[0]), 'utf8');
      await mkdir(join(dir, 'b', 'home'), { recursive: true });
      await mkdir(join(dir, 'c'), { recursive: true });
      await writeFile(join(dir, 'c', 'result.json'), '{oops', 'utf8');
      const read = await readResults(dir);
      assert.deepEqual(read.results.map((r) => r.path), ['a']);
      assert.deepEqual(read.problems.map((p) => p.case), ['b', 'c']);
      assert.match(renderReport(buildReport(dir, [])), /No case results found/);
    } finally {
      await removeTmpDir(dir);
    }
  });
});
