import type { ModelUsage } from './transcripts.js';

// Per-model token rates (EVAL_SPEC.md B7 "Prices"): fitted by least squares to the SDK's own
// `modelUsage[model].costUSD` over the calls at hand, with a table for models that have too few
// calls. Every rate is USD per million tokens.

export interface Rates {
  uncachedIn: number;
  cacheRead: number;
  /** Cache write with the 5-minute lifetime. */
  cacheWrite5m: number;
  /** Cache write with the 1-hour lifetime. */
  cacheWrite1h: number;
  output: number;
}

export const RATE_KEYS = ['uncachedIn', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'] as const;
type RateKey = (typeof RATE_KEYS)[number];

/** Cache write prices as multiples of the base input price, by lifetime (EVAL_SPEC.md A1b). */
export const WRITE_5M_FACTOR = 1.25;
export const WRITE_1H_FACTOR = 2;

/** A model with fewer priced calls than this takes its rates from the table. */
export const MIN_FIT_SAMPLES = 4;

/**
 * The fallback table, by model family (USD per million tokens). Opus: measured from production
 * transcripts. Sonnet and haiku: fitted to the production home's transcripts (2026-12-17; sonnet
 * 42 calls, haiku 95 calls, residuals under $0.00001 per call). Rates those transcripts could not
 * determine (sonnet's uncached input, both models' 5-minute write) follow the ratios the fitted
 * rates share across models: cache read = 0.05 × input, cache write 5m = 1.25 × input, cache
 * write 1h = 2 × input.
 */
export const FALLBACK_RATES: Readonly<Record<string, Rates>> = {
  opus: { uncachedIn: 4, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, output: 20 },
  sonnet: { uncachedIn: 2, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, output: 10 },
  haiku: { uncachedIn: 0.1, cacheRead: 0.005, cacheWrite5m: 0.125, cacheWrite1h: 0.2, output: 0.5 },
};

/** The table rates of a model id or alias by family (`claude-opus-5-5`, `sonnet`); null when unknown. */
export function tableRates(model: string): Rates | null {
  const lower = model.toLowerCase();
  for (const [family, rates] of Object.entries(FALLBACK_RATES)) if (lower.includes(family)) return { ...rates };
  return null;
}

function column(u: ModelUsage, key: RateKey): number {
  switch (key) {
    case 'uncachedIn':
      return u.uncachedIn / 1e6;
    case 'cacheRead':
      return u.cacheReadIn / 1e6;
    case 'cacheWrite5m':
      return u.cacheWrite5mIn / 1e6;
    case 'cacheWrite1h':
      return u.cacheWrite1hIn / 1e6;
    case 'output':
      return u.tokensOut / 1e6;
  }
}

/** Solves A x = b (square) by Gaussian elimination with partial pivoting; null when singular. */
export function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  const scale = Math.max(...a.map((row, i) => Math.abs(row[i]!)), 0);
  if (scale === 0) return null;
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    if (Math.abs(m[pivot]![col]!) < scale * 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const f = m[r]![col]! / m[col]![col]!;
      for (let c = col; c <= n; c += 1) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  return m.map((row, i) => row[n]! / row[i]!);
}

/** A rate whose tokens make up less than this share of the calls' cost is not determined by the fit. */
const MIN_COST_SHARE = 0.005;

/**
 * Least-squares rates for one model's calls. Rates of token kinds the calls do not have, or that
 * contribute too little cost to be determined, or that come out negative, are taken from `prior`
 * and the rest refitted; a write rate of the lifetime the calls lack is derived from the fitted
 * one (5m = 1h × 1.25 / 2); when the kinds are not determined together (a singular system) the one worth
 * least at the prior's rates is taken from `prior`. Null with fewer than `MIN_FIT_SAMPLES` priced calls.
 */
export function fitRates(usages: readonly ModelUsage[], prior: Rates): { rates: Rates; fitted: RateKey[] } | null {
  const samples = usages.filter((u) => u.costUsd !== null && Number.isFinite(u.costUsd));
  if (samples.length < MIN_FIT_SAMPLES) return null;
  const totalCost = samples.reduce((s, u) => s + u.costUsd!, 0);
  if (totalCost <= 0) return null;
  const fixed = new Set<RateKey>(RATE_KEYS.filter((k) => samples.every((u) => column(u, k) === 0)));
  for (;;) {
    const free = RATE_KEYS.filter((k) => !fixed.has(k));
    if (free.length === 0) return { rates: { ...prior }, fitted: [] };
    const y = samples.map((u) => u.costUsd! - [...fixed].reduce((s, k) => s + column(u, k) * prior[k], 0));
    const ata = free.map((ki) => free.map((kj) => samples.reduce((s, u) => s + column(u, ki) * column(u, kj), 0)));
    const aty = free.map((k) => samples.reduce((s, u, i) => s + column(u, k) * y[i]!, 0));
    const x = samples.length < free.length ? null : solve(ata, aty);
    if (x === null) {
      // Not determined together (or fewer calls than kinds): fix the kind that is worth least at the prior's rates, and refit.
      const worth = (k: RateKey): number => prior[k] * samples.reduce((sum, u) => sum + column(u, k), 0);
      fixed.add(free.reduce((least, k) => (worth(k) < worth(least) ? k : least)));
      continue;
    }
    const weak = free.filter((k, i) => x[i]! < 0 || (x[i]! * samples.reduce((s, u) => s + column(u, k), 0)) / totalCost < MIN_COST_SHARE);
    if (weak.length === 0) {
      const rates = { ...prior };
      free.forEach((k, i) => (rates[k] = x[i]!));
      // A cache write of one lifetime the calls did not have follows the fitted other: write 5m = write 1h × 1.25 / 2.
      if (free.includes('cacheWrite1h') && !free.includes('cacheWrite5m')) rates.cacheWrite5m = (rates.cacheWrite1h * WRITE_5M_FACTOR) / WRITE_1H_FACTOR;
      if (free.includes('cacheWrite5m') && !free.includes('cacheWrite1h')) rates.cacheWrite1h = (rates.cacheWrite5m * WRITE_1H_FACTOR) / WRITE_5M_FACTOR;
      return { rates, fitted: free };
    }
    for (const k of weak) fixed.add(k);
  }
}

export interface ModelPrice {
  model: string;
  rates: Rates;
  /** `fit`: at least one rate fitted; `table`: all from the fallback table. */
  source: 'fit' | 'table';
  /** The rates the fit determined; the others are the table's. */
  fitted: string[];
  /** Priced calls of the model seen. */
  samples: number;
}

export interface PriceBook {
  models: Record<string, ModelPrice>;
  /** The rates of a model: fitted when it had enough calls, else the table's; null when unknown. */
  rates(model: string): Rates | null;
}

/** Fits every model with enough calls; the others (and unseen models) use the table. */
export function buildPriceBook(usages: readonly ModelUsage[]): PriceBook {
  const byModel = new Map<string, ModelUsage[]>();
  for (const u of usages) byModel.set(u.model, [...(byModel.get(u.model) ?? []), u]);
  const models: Record<string, ModelPrice> = {};
  for (const [model, list] of byModel) {
    const table = tableRates(model);
    const samples = list.filter((u) => u.costUsd !== null).length;
    const fit = table === null ? null : fitRates(list, table);
    if (fit !== null && fit.fitted.length > 0) models[model] = { model, rates: fit.rates, source: 'fit', fitted: fit.fitted, samples };
    else if (table !== null) models[model] = { model, rates: table, source: 'table', fitted: [], samples };
  }
  return {
    models,
    rates: (model) => models[model]?.rates ?? tableRates(model),
  };
}

/** A cost split into its token kinds, in USD. */
export interface CostSplit {
  uncachedIn: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export const ZERO_SPLIT: Readonly<CostSplit> = { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

export function addSplit(a: CostSplit, b: CostSplit): CostSplit {
  return { uncachedIn: a.uncachedIn + b.uncachedIn, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output };
}

export function splitTotal(s: CostSplit): number {
  return s.uncachedIn + s.cacheRead + s.cacheWrite + s.output;
}

/** The split of one model's usage at its rates. */
export function splitUsage(u: ModelUsage, rates: Rates): CostSplit {
  return {
    uncachedIn: (u.uncachedIn * rates.uncachedIn) / 1e6,
    cacheRead: (u.cacheReadIn * rates.cacheRead) / 1e6,
    cacheWrite: (u.cacheWrite5mIn * rates.cacheWrite5m + u.cacheWrite1hIn * rates.cacheWrite1h) / 1e6,
    output: (u.tokensOut * rates.output) / 1e6,
  };
}

/** The split of a call's models; `unpriced` counts models without rates. */
export function splitModels(models: readonly ModelUsage[], book: PriceBook): CostSplit & { unpriced: number } {
  let split: CostSplit = { ...ZERO_SPLIT };
  let unpriced = 0;
  for (const u of models) {
    const rates = book.rates(u.model);
    if (rates === null) unpriced += 1;
    else split = addSplit(split, splitUsage(u, rates));
  }
  return { ...split, unpriced };
}

/** One line per model: its rates and where they come from. */
export function renderPriceBook(book: PriceBook): string[] {
  const f = (v: number): string => String(Number(v.toPrecision(3)));
  return Object.values(book.models)
    .sort((a, b) => a.model.localeCompare(b.model))
    .map(
      (p) =>
        `${p.model}: in ${f(p.rates.uncachedIn)}, cache read ${f(p.rates.cacheRead)}, write 5m ${f(p.rates.cacheWrite5m)}, write 1h ${f(p.rates.cacheWrite1h)}, out ${f(p.rates.output)} $/MTok (${p.source === 'fit' ? `fitted ${p.fitted.join('/')} over ${p.samples} calls` : `table, ${p.samples} calls`})`,
    );
}
