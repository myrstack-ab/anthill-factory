import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { addSplit, buildPriceBook, renderPriceBook, splitModels, ZERO_SPLIT } from './prices.js';
import type { CostSplit, ModelPrice, PriceBook } from './prices.js';
import type { CaseResult, PerCall } from './results.js';
import type { CacheTtl } from './scenarios.js';

// The eval report (EVAL_SPEC.md B7): aggregates the case results below a directory per scenario
// and strategy × cache lifetime, with each cost split into token kinds at fitted prices
// (eval/prices.ts) and the expired-cache projection for `warm`.

/**
 * The cost change of one resumed call when the prompt cache has expired: the cache-read tokens of
 * its first model call are written to the cache again, so they are re-priced from the model's
 * cache-read rate to its cache-write rate for the case's lifetime. Zero for a call that was not
 * resumed; null when the model has no rates.
 */
export function expiredCacheDelta(call: Pick<PerCall, 'resumed' | 'firstCacheReadIn' | 'model'>, ttl: CacheTtl, book: PriceBook): { read: number; write: number } | null {
  if (!call.resumed || call.firstCacheReadIn === 0) return { read: 0, write: 0 };
  const rates = book.rates(call.model);
  if (rates === null) return null;
  const write = ttl === '1h' ? rates.cacheWrite1h : rates.cacheWrite5m;
  return { read: (-call.firstCacheReadIn * rates.cacheRead) / 1e6, write: (call.firstCacheReadIn * write) / 1e6 };
}

/** The extra cost of one resumed call with an expired cache; null when the model has no rates. */
export function expiredCacheExtra(call: Pick<PerCall, 'resumed' | 'firstCacheReadIn' | 'model'>, ttl: CacheTtl, book: PriceBook): number | null {
  const delta = expiredCacheDelta(call, ttl, book);
  return delta === null ? null : delta.read + delta.write;
}

/** A case's cost split at the book's rates; `unpriced` counts model entries without rates. */
export function caseSplit(result: CaseResult, book: PriceBook): CostSplit & { unpriced: number } {
  let split: CostSplit = { ...ZERO_SPLIT };
  let unpriced = 0;
  for (const call of result.perCall) {
    const s = splitModels(call.models ?? [], book);
    split = addSplit(split, s);
    unpriced += s.unpriced;
  }
  return { ...split, unpriced };
}

/** A case's cost and split with an expired cache: every resumed call's first cache read re-priced as a write. */
export function projectedCost(result: CaseResult, book: PriceBook): { costUsd: number; split: CostSplit; unpriced: number } {
  let costUsd = result.totals.costUsd;
  const base = caseSplit(result, book);
  const split: CostSplit = { uncachedIn: base.uncachedIn, cacheRead: base.cacheRead, cacheWrite: base.cacheWrite, output: base.output };
  let unpriced = 0;
  for (const call of result.perCall) {
    const delta = expiredCacheDelta(call, result.cacheTtl ?? '5m', book);
    if (delta === null) {
      unpriced += 1;
      continue;
    }
    costUsd += delta.read + delta.write;
    split.cacheRead += delta.read;
    split.cacheWrite += delta.write;
  }
  return { costUsd, split, unpriced };
}

/** The price book over every call of a set of results. */
export function resultsPriceBook(results: readonly CaseResult[]): PriceBook {
  return buildPriceBook(results.flatMap((r) => r.perCall.flatMap((c) => c.models ?? [])));
}

export interface Spread {
  mean: number;
  min: number;
  max: number;
}

function spread(values: number[]): Spread | null {
  if (values.length === 0) return null;
  return { mean: values.reduce((a, b) => a + b, 0) / values.length, min: Math.min(...values), max: Math.max(...values) };
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

/** True when the final verification passed: build, test and every hidden check. */
export function finalPassed(result: CaseResult): boolean {
  return result.final.build && result.final.test && Object.values(result.final.checks).every(Boolean);
}

/** The loop-back calls of a step: every call after the case's first of that step. */
export function loopBackCalls(result: CaseResult, step: string): PerCall[] {
  return result.perCall.filter((c) => c.step === step && c.attempt > 1);
}

export interface ReportRow {
  scenario: string;
  /** `<strategy> <ttl>`, or `warm <ttl> (cache expired, projected)` for a projection row. */
  strategy: string;
  cases: number;
  completed: number;
  finalPassed: number;
  cost: Spread | null;
  /** Mean cost per case split into token kinds at the report's prices. */
  split: CostSplit | null;
  tokensIn: Spread | null;
  /** Mean share of input tokens read from the cache. */
  cachedShare: number | null;
  tokensOut: Spread | null;
  wallMs: Spread | null;
  /** Mean cost of a plan call after the first (loop-back calls only). */
  planLoopBackCost: number | null;
  /** Mean cost of an implement call after the first. */
  implementLoopBackCost: number | null;
  /** Mean Read/read calls and re-reads in loop-back calls of plan and implement. */
  loopBackReads: number | null;
  loopBackRereads: number | null;
  /** Mean reader agents started per case, over all its calls (SURVEY_SPEC.md §2.3). */
  readerCalls: number | null;
  /** Mean reader agents' cost per case; part of `cost`. */
  readerCostUsd: number | null;
  /** Model entries (or, in a projection row, resumed calls) without rates. */
  unpriced: number;
}

function meanSplit(splits: CostSplit[]): CostSplit | null {
  if (splits.length === 0) return null;
  const sum = splits.reduce(addSplit, { ...ZERO_SPLIT });
  return { uncachedIn: sum.uncachedIn / splits.length, cacheRead: sum.cacheRead / splits.length, cacheWrite: sum.cacheWrite / splits.length, output: sum.output / splits.length };
}

function row(scenario: string, label: string, results: CaseResult[], cost: (r: CaseResult) => { costUsd: number; split: CostSplit; unpriced: number }): ReportRow {
  const loopBack = results.flatMap((r) => [...loopBackCalls(r, 'plan'), ...loopBackCalls(r, 'implement')]);
  const costs = results.map(cost);
  return {
    scenario,
    strategy: label,
    cases: results.length,
    completed: results.filter((r) => r.ending === 'completed').length,
    finalPassed: results.filter(finalPassed).length,
    cost: spread(costs.map((c) => c.costUsd)),
    split: meanSplit(costs.map((c) => c.split)),
    tokensIn: spread(results.map((r) => r.totals.tokensIn)),
    cachedShare: mean(results.filter((r) => r.totals.tokensIn > 0).map((r) => r.totals.cacheReadIn / r.totals.tokensIn)),
    tokensOut: spread(results.map((r) => r.totals.tokensOut)),
    wallMs: spread(results.map((r) => r.wallMs)),
    planLoopBackCost: mean(results.flatMap((r) => loopBackCalls(r, 'plan').map((c) => c.costUsd))),
    implementLoopBackCost: mean(results.flatMap((r) => loopBackCalls(r, 'implement').map((c) => c.costUsd))),
    loopBackReads: mean(loopBack.map((c) => c.readCalls)),
    loopBackRereads: mean(loopBack.map((c) => c.rereads)),
    // A result written before reader agents existed has neither field: it counts as none.
    readerCalls: mean(results.map((r) => r.perCall.reduce((n, c) => n + (c.readerCalls ?? 0), 0))),
    readerCostUsd: mean(results.map((r) => r.perCall.reduce((n, c) => n + (c.readerCostUsd ?? 0), 0))),
    unpriced: costs.reduce((n, c) => n + c.unpriced, 0),
  };
}

export const STRATEGY_ORDER = ['cold', 'warm', 'notes', 'auto'];
export const TTL_ORDER = ['5m', '1h'];

/** The label of a projection row. */
export function projectedLabel(ttl: string): string {
  return `warm ${ttl} (cache expired, projected)`;
}

/** One row per strategy × cache lifetime of a set of results, plus a projection row after each `warm` row. */
export function strategyRows(scenario: string, results: CaseResult[], book: PriceBook = resultsPriceBook(results)): ReportRow[] {
  const rows: ReportRow[] = [];
  const ttlOf = (r: CaseResult): string => r.cacheTtl ?? '5m';
  const groups = [...new Set(results.map((r) => `${r.strategy} ${ttlOf(r)}`))].sort((a, b) => {
    const [sa = '', ta = ''] = a.split(' ');
    const [sb = '', tb = ''] = b.split(' ');
    return STRATEGY_ORDER.indexOf(sa) - STRATEGY_ORDER.indexOf(sb) || TTL_ORDER.indexOf(ta) - TTL_ORDER.indexOf(tb);
  });
  for (const group of groups) {
    const of = results.filter((r) => `${r.strategy} ${ttlOf(r)}` === group);
    rows.push(
      row(scenario, group, of, (r) => {
        const split = caseSplit(r, book);
        return { costUsd: r.totals.costUsd, split, unpriced: split.unpriced };
      }),
    );
    const [strategy = '', ttl = ''] = group.split(' ');
    if (strategy === 'warm') rows.push(row(scenario, projectedLabel(ttl), of, (r) => projectedCost(r, book)));
  }
  return rows;
}

export interface ReportProblem {
  /** The case directory, relative to the report's directory. */
  case: string;
  problem: string;
}

export interface Report {
  dir: string;
  /** The rates every split and projection uses: fitted to the results' calls, else the table's. */
  prices: ModelPrice[];
  scenarios: { scenario: string; rows: ReportRow[] }[];
  totals: ReportRow[];
  /** Cases with a harness error, and case directories without a result.json. */
  problems: ReportProblem[];
  /** Cases where a hidden check did not cause a rewind. */
  faultsNotTriggered: { case: string; checks: string[] }[];
}

/** The report over a set of results; `problems` from the directory walk are passed through. */
export function buildReport(dir: string, results: { path: string; result: CaseResult }[], problems: ReportProblem[] = []): Report {
  const scenarios = [...new Set(results.map((r) => r.result.scenario))];
  const all = results.map((r) => r.result);
  const book = resultsPriceBook(all);
  return {
    dir,
    prices: Object.values(book.models).sort((a, b) => a.model.localeCompare(b.model)),
    scenarios: scenarios.map((scenario) => ({ scenario, rows: strategyRows(scenario, all.filter((r) => r.scenario === scenario), book) })),
    totals: strategyRows('all', all, book),
    problems: [...problems, ...results.filter((r) => r.result.harnessError !== undefined).map((r) => ({ case: r.path, problem: `harness error: ${r.result.harnessError}` }))],
    faultsNotTriggered: results.filter((r) => r.result.faultsNotTriggered.length > 0).map((r) => ({ case: r.path, checks: r.result.faultsNotTriggered })),
  };
}

/** Reads every `result.json` below `dir`; a directory holding `home/` without a `result.json` is a missing case. */
export async function readResults(dir: string): Promise<{ results: { path: string; result: CaseResult }[]; problems: ReportProblem[] }> {
  const results: { path: string; result: CaseResult }[] = [];
  const problems: ReportProblem[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    const names = await readdir(current).catch(() => [] as string[]);
    const rel = relative(dir, current) || '.';
    if (names.includes('result.json')) {
      try {
        results.push({ path: rel, result: JSON.parse(await readFile(join(current, 'result.json'), 'utf8')) as CaseResult });
      } catch (err) {
        problems.push({ case: rel, problem: `unreadable result.json: ${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }
    if (names.includes('home')) {
      problems.push({ case: rel, problem: 'no result.json (the case did not finish)' });
      return;
    }
    if (depth >= 3) return;
    for (const name of names) {
      const path = join(current, name);
      if ((await stat(path).catch(() => undefined))?.isDirectory()) await walk(path, depth + 1);
    }
  };
  await walk(dir, 0);
  results.sort((a, b) => a.path.localeCompare(b.path));
  return { results, problems };
}

// ---- rendering ----

const money = (v: number | null | undefined): string => (v === null || v === undefined ? '—' : `$${v.toFixed(2)}`);
const tokens = (v: number): string => (v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)));
const pct = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(0)}%`);
const minutes = (ms: number): string => `${(ms / 60_000).toFixed(1)}m`;
const fixed = (v: number | null): string => (v === null ? '—' : v.toFixed(1));

function spreadText(s: Spread | null, format: (v: number) => string): string {
  if (s === null) return '—';
  return s.min === s.max ? format(s.mean) : `${format(s.mean)} (${format(s.min)}–${format(s.max)})`;
}

function tableLines(rows: ReportRow[]): string[] {
  const split = (r: ReportRow, key: keyof CostSplit): string => money(r.split?.[key]);
  return [
    '| Strategy | Cases | Completed | Final passed | Cost | In $ | Read $ | Write $ | Out $ | Tokens in | Cached | Tokens out | Wall | Plan loop-back $/call | Implement loop-back $/call | Loop-back reads | Loop-back re-reads | Reader calls | Reader $ |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.strategy}${r.unpriced > 0 ? ` (${r.unpriced} unpriced)` : ''} | ${r.cases} | ${r.completed} | ${r.finalPassed} | ${spreadText(r.cost, (v) => money(v))} | ${split(r, 'uncachedIn')} | ${split(r, 'cacheRead')} | ${split(r, 'cacheWrite')} | ${split(r, 'output')} | ${spreadText(r.tokensIn, tokens)} | ${pct(r.cachedShare)} | ${spreadText(r.tokensOut, tokens)} | ${spreadText(r.wallMs, minutes)} | ${money(r.planLoopBackCost)} | ${money(r.implementLoopBackCost)} | ${fixed(r.loopBackReads)} | ${fixed(r.loopBackRereads)} | ${fixed(r.readerCalls)} | ${money(r.readerCostUsd)} |`,
    ),
  ];
}

/** The report as Markdown. */
export function renderReport(report: Report): string {
  const lines = [`# Loop-back eval report`, '', `Results: ${report.dir}`, ''];
  if (report.scenarios.length === 0) lines.push('No case results found.', '');
  for (const { scenario, rows } of report.scenarios) lines.push(`## ${scenario}`, '', ...tableLines(rows), '');
  if (report.scenarios.length > 0) lines.push('## Totals across scenarios', '', ...tableLines(report.totals), '');
  lines.push(
    'In/Read/Write/Out $: the mean cost per case split into uncached input, cache read, cache write and output at the prices below. A projected row re-prices the cache-read tokens of each resumed call\'s first model call at the cache-write rate of the case\'s lifetime: the cost when the prompt cache has expired between calls.',
    '',
  );
  if (report.prices.length > 0) {
    lines.push('## Prices ($ per million tokens)', '');
    for (const line of renderPriceBook({ models: Object.fromEntries(report.prices.map((p) => [p.model, p])), rates: () => null })) lines.push(`- ${line}`);
    lines.push('');
  }
  if (report.faultsNotTriggered.length > 0) {
    lines.push('## Fault not triggered', '');
    for (const f of report.faultsNotTriggered) lines.push(`- ${f.case}: ${f.checks.join(', ')}`);
    lines.push('');
  }
  if (report.problems.length > 0) {
    lines.push('## Missing or failed cases', '');
    for (const p of report.problems) lines.push(`- ${p.case}: ${p.problem}`);
    lines.push('');
  }
  return lines.join('\n');
}
