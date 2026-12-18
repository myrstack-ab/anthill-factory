import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPriceBook, fitRates, MIN_FIT_SAMPLES, solve, splitModels, tableRates } from '../../eval/prices.js';
import type { Rates } from '../../eval/prices.js';
import type { ModelUsage } from '../../eval/transcripts.js';

const TRUE: Rates = { uncachedIn: 3, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, output: 15 };

/** A call priced at `rates`, with deterministic pseudo-random token counts. */
function usage(i: number, rates: Rates, model = 'claude-sonnet-5-5', noise = 0): ModelUsage {
  const r = (k: number) => ((i * 7919 + k * 104729) % 1000) / 1000;
  const u = {
    model,
    uncachedIn: Math.round(2000 + 50_000 * r(1)),
    cacheReadIn: Math.round(100_000 * r(2)),
    cacheWrite5mIn: Math.round(30_000 * r(3)),
    cacheWrite1hIn: Math.round(40_000 * r(4)),
    tokensOut: Math.round(500 + 8000 * r(5)),
    costUsd: 0,
  };
  u.costUsd =
    (u.uncachedIn * rates.uncachedIn + u.cacheReadIn * rates.cacheRead + u.cacheWrite5mIn * rates.cacheWrite5m + u.cacheWrite1hIn * rates.cacheWrite1h + u.tokensOut * rates.output) / 1e6 +
    noise * (r(6) - 0.5) * 1e-4;
  return u;
}

const close = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} ≉ ${b}`);

describe('prices', () => {
  it('solves a linear system and reports a singular one', () => {
    assert.deepEqual(solve([[2, 0], [0, 4]], [2, 8]), [1, 2]);
    assert.equal(solve([[1, 2], [2, 4]], [1, 2]), null);
  });

  it('recovers every rate from exact costs', () => {
    const fit = fitRates(Array.from({ length: 12 }, (_, i) => usage(i, TRUE)), tableRates('sonnet')!)!;
    for (const k of Object.keys(TRUE) as (keyof Rates)[]) close(fit.rates[k], TRUE[k]);
    assert.equal(fit.fitted.length, 5);
  });

  it('recovers the rates closely from noisy costs', () => {
    const fit = fitRates(Array.from({ length: 60 }, (_, i) => usage(i, TRUE, 'claude-sonnet-5-5', 1)), tableRates('sonnet')!)!;
    close(fit.rates.cacheRead, TRUE.cacheRead, 0.02);
    close(fit.rates.output, TRUE.output, 0.02);
    close(fit.rates.cacheWrite1h, TRUE.cacheWrite1h, 0.02);
  });

  it('takes absent and undetermined kinds from the prior and refits the rest', () => {
    // No 5m writes; uncached input negligible (as in production transcripts).
    const usages = Array.from({ length: 8 }, (_, i) => ({ ...usage(i, TRUE), cacheWrite5mIn: 0, uncachedIn: 3 })).map((u) => ({
      ...u,
      costUsd: (u.uncachedIn * TRUE.uncachedIn + u.cacheReadIn * TRUE.cacheRead + u.cacheWrite1hIn * TRUE.cacheWrite1h + u.tokensOut * TRUE.output) / 1e6,
    }));
    const prior = tableRates('sonnet')!;
    const fit = fitRates(usages, prior)!;
    assert.deepEqual(fit.fitted.sort(), ['cacheRead', 'cacheWrite1h', 'output']);
    // The 5m write follows the fitted 1h write: × 1.25 / 2.
    close(fit.rates.cacheWrite5m, (TRUE.cacheWrite1h * 1.25) / 2, 1e-3);
    assert.equal(fit.rates.uncachedIn, prior.uncachedIn);
    close(fit.rates.output, TRUE.output, 1e-3);
  });

  it('needs MIN_FIT_SAMPLES priced calls; the book falls back to the table', () => {
    const few = Array.from({ length: MIN_FIT_SAMPLES - 1 }, (_, i) => usage(i, TRUE));
    assert.equal(fitRates(few, tableRates('sonnet')!), null);
    const book = buildPriceBook([...few, ...Array.from({ length: 10 }, (_, i) => usage(i, { ...TRUE, output: 30 }, 'claude-opus-5-5'))]);
    assert.equal(book.models['claude-sonnet-5-5']!.source, 'table');
    assert.deepEqual(book.rates('claude-sonnet-5-5'), tableRates('sonnet'));
    assert.equal(book.models['claude-opus-5-5']!.source, 'fit');
    close(book.rates('claude-opus-5-5')!.output, 30);
    assert.deepEqual(book.rates('haiku'), tableRates('haiku'));
    assert.equal(book.rates('mystery'), null);
  });

  it('splits a call into token kinds', () => {
    const book = buildPriceBook([]);
    const split = splitModels(
      [
        { model: 'claude-opus-5-5', uncachedIn: 1_000_000, cacheReadIn: 1_000_000, cacheWrite5mIn: 1_000_000, cacheWrite1hIn: 1_000_000, tokensOut: 1_000_000, costUsd: null },
        { model: 'mystery', uncachedIn: 1, cacheReadIn: 0, cacheWrite5mIn: 0, cacheWrite1hIn: 0, tokensOut: 0, costUsd: null },
      ],
      book,
    );
    assert.deepEqual(split, { uncachedIn: 4, cacheRead: 0.2, cacheWrite: 13, output: 20, unpriced: 1 });
  });
});
