import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addSplit, buildPriceBook, renderPriceBook, splitModels, ZERO_SPLIT } from './prices.js';
import type { CostSplit, ModelPrice, PriceBook } from './prices.js';
import { distinctReads, readTranscript, type ModelUsage, type TranscriptCall } from './transcripts.js';

/**
 * `analyze` (EVAL_SPEC B8): measures re-reading in the `plan` and `implement` transcripts of an
 * existing factory home, without running anything.
 */

export const ANALYZED_STEPS = ['plan', 'implement'] as const;
export type AnalyzedStep = (typeof ANALYZED_STEPS)[number];

export interface CallRow {
  step: AnalyzedStep;
  /** Run directory number. */
  run: number;
  /** 1-based position of the call in its transcript file. */
  callInFile: number;
  /** plan: the `round` of the run's `plan` artifact, when there is one. */
  round: number | null;
  /** 1-based position of the call among the task's calls of this step. */
  attempt: number;
  complete: boolean;
  sessionId: string | null;
  costUsd: number | null;
  tokensIn: number;
  tokensOut: number;
  uncachedIn: number;
  cacheReadIn: number;
  cacheWriteIn: number;
  toolCalls: number;
  readCalls: number;
  /** Reader agents the call started (SURVEY_SPEC.md §2.3). */
  readerCalls: number;
  /** The reader agents' cost; null when the transcript does not tell it. */
  readerCostUsd: number | null;
  distinctReads: number;
  /** Distinct files of this call also read by the previous call of the step. */
  overlap: number;
  /** Read calls of a file already read by any earlier call of the step. */
  rereads: number;
  /** Tool-result characters of Reads of files the previous call also read. */
  rereadChars: number;
  /** rereadChars / 4 / tokensIn; 0 when tokensIn is 0. */
  rereadShare: number;
  /** The call's cost split into token kinds at the analysis's prices. */
  split: CostSplit;
}

export interface TaskAnalysis {
  task: string;
  calls: CallRow[];
}

export interface StepTotals {
  calls: number;
  /** Calls after the first of their task and step. */
  loopBackCalls: number;
  loopBackCostUsd: number;
  /** Mean `overlap` over loop-back calls. */
  meanOverlap: number;
  /** Mean overlap / distinctReads over loop-back calls with at least one read. */
  meanOverlapFraction: number;
  /** Mean `rereadShare` over loop-back calls. */
  meanRereadShare: number;
  costUsd: number;
  split: CostSplit;
  loopBackSplit: CostSplit;
}

export interface Analysis {
  home: string;
  tasks: TaskAnalysis[];
  totals: Record<AnalyzedStep, StepTotals>;
  /** The rates of every split: fitted to all agent transcripts of the home (every step), else the table's. */
  prices: ModelPrice[];
  malformedLines: number;
}

/** A call's per-model usage; a call without a result message falls back to its summed usage at its model (cache writes as 1h). */
export function callModels(call: TranscriptCall): ModelUsage[] {
  if (call.models.length > 0) return call.models;
  if (call.model === null || call.usage.tokensIn + call.usage.tokensOut === 0) return [];
  const u = call.usage;
  return [{ model: call.model, uncachedIn: u.uncachedIn, cacheReadIn: u.cacheReadIn, cacheWrite5mIn: 0, cacheWrite1hIn: u.cacheWriteIn, tokensOut: u.tokensOut, costUsd: null }];
}

async function listDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

async function planRound(runDir: string): Promise<number | null> {
  try {
    const artifact = JSON.parse(await readFile(join(runDir, 'plan.json'), 'utf8')) as unknown;
    if (typeof artifact === 'object' && artifact !== null && 'round' in artifact && typeof artifact.round === 'number') {
      return artifact.round;
    }
  } catch {
    // No plan artifact in this run.
  }
  return null;
}

/** Builds the rows of one task's calls of one step, in run and file order. */
export function rowsForStep(step: AnalyzedStep, calls: { run: number; round: number | null; call: TranscriptCall }[], book: PriceBook = buildPriceBook([])): CallRow[] {
  const rows: CallRow[] = [];
  const everRead = new Set<string>();
  let previous: Set<string> | null = null;
  for (const [i, { run, round, call }] of calls.entries()) {
    const distinct = distinctReads(call);
    const prev: Set<string> = previous ?? new Set<string>();
    const overlap = distinct.filter((key) => prev.has(key)).length;
    const rereads = call.reads.filter((r) => everRead.has(r.key)).length;
    const rereadChars = call.reads.filter((r) => prev.has(r.key)).reduce((sum, r) => sum + r.resultChars, 0);
    const u = call.usage;
    rows.push({
      step,
      run,
      callInFile: call.index,
      round,
      attempt: i + 1,
      complete: call.complete,
      sessionId: call.sessionId,
      costUsd: call.costUsd,
      tokensIn: u.tokensIn,
      tokensOut: u.tokensOut,
      uncachedIn: u.uncachedIn,
      cacheReadIn: u.cacheReadIn,
      cacheWriteIn: u.cacheWriteIn,
      toolCalls: call.toolCalls,
      readCalls: call.readCalls,
      readerCalls: call.readerCalls,
      readerCostUsd: call.readerCostUsd,
      distinctReads: distinct.length,
      overlap,
      rereads,
      rereadChars,
      rereadShare: u.tokensIn > 0 ? rereadChars / 4 / u.tokensIn : 0,
      split: (({ unpriced: _, ...split }) => split)(splitModels(callModels(call), book)),
    });
    for (const key of distinct) everRead.add(key);
    previous = new Set(distinct);
  }
  return rows;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Totals per step over the given tasks. */
export function stepTotals(tasks: TaskAnalysis[]): Record<AnalyzedStep, StepTotals> {
  const out = {} as Record<AnalyzedStep, StepTotals>;
  for (const step of ANALYZED_STEPS) {
    const rows = tasks.flatMap((t) => t.calls.filter((c) => c.step === step));
    const loopBack = rows.filter((r) => r.attempt > 1);
    out[step] = {
      calls: rows.length,
      loopBackCalls: loopBack.length,
      loopBackCostUsd: loopBack.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      meanOverlap: mean(loopBack.map((r) => r.overlap)),
      meanOverlapFraction: mean(loopBack.filter((r) => r.distinctReads > 0).map((r) => r.overlap / r.distinctReads)),
      meanRereadShare: mean(loopBack.map((r) => r.rereadShare)),
      costUsd: rows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      split: rows.map((r) => r.split).reduce(addSplit, { ...ZERO_SPLIT }),
      loopBackSplit: loopBack.map((r) => r.split).reduce(addSplit, { ...ZERO_SPLIT }),
    };
  }
  return out;
}

/**
 * Analyses `<home>/runs/<ID>/<n>/`. Keeps tasks with more than one `plan` or more than one
 * `implement` call; `task` limits it to one task.
 */
export async function analyzeHome(home: string, options: { task?: string } = {}): Promise<Analysis> {
  const runsDir = join(home, 'runs');
  const taskIds = (await listDir(runsDir)).filter((name) => name !== 'threads' && (options.task === undefined || name === options.task)).sort(compareIds);
  const tasks: TaskAnalysis[] = [];
  let malformedLines = 0;

  // Prices: fitted to every agent transcript of the home, every step and task.
  const usages: ModelUsage[] = [];
  for (const task of (await listDir(runsDir)).filter((name) => name !== 'threads')) {
    for (const run of (await listDir(join(runsDir, task))).filter((name) => /^\d+$/.test(name))) {
      for (const file of (await listDir(join(runsDir, task, run))).filter((name) => /^agent-.+\.jsonl$/.test(name))) {
        for (const call of (await readTranscript(join(runsDir, task, run, file))).calls) usages.push(...call.models);
      }
    }
  }
  const book = buildPriceBook(usages);

  for (const task of taskIds) {
    const runs = (await listDir(join(runsDir, task))).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const perStep: Record<AnalyzedStep, { run: number; round: number | null; call: TranscriptCall }[]> = { plan: [], implement: [] };
    for (const run of runs) {
      const runDir = join(runsDir, task, String(run));
      for (const step of ANALYZED_STEPS) {
        const transcript = await readTranscript(join(runDir, `agent-${step}.jsonl`));
        malformedLines += transcript.malformedLines;
        if (transcript.calls.length === 0) continue;
        const round = step === 'plan' ? await planRound(runDir) : null;
        for (const call of transcript.calls) perStep[step].push({ run, round, call });
      }
    }
    if (perStep.plan.length <= 1 && perStep.implement.length <= 1) continue;
    const calls = ANALYZED_STEPS.flatMap((step) => (perStep[step].length > 1 ? rowsForStep(step, perStep[step], book) : []));
    tasks.push({ task, calls });
  }
  return { home, tasks, totals: stepTotals(tasks), prices: Object.values(book.models).sort((a, b) => a.model.localeCompare(b.model)), malformedLines };
}

/** Orders `FAC-2` before `FAC-10`. */
function compareIds(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}

function money(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(2)}`;
}

/** The read, write and output parts of a split, as table cells. */
function splitCells(s: CostSplit): string {
  return `${money(s.cacheRead)} | ${money(s.cacheWrite)} | ${money(s.output)}`;
}

function kTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function label(row: CallRow): string {
  if (row.step === 'plan') return row.round !== null ? `round ${row.round}${row.callInFile > 1 ? ` (call ${row.callInFile})` : ''}` : `call ${row.attempt}`;
  return `attempt ${row.attempt}`;
}

/** Renders the analysis as Markdown. */
export function renderAnalysis(analysis: Analysis): string {
  const lines: string[] = [`# Re-read analysis: ${analysis.home}`, ''];
  if (analysis.tasks.length === 0) {
    lines.push('No task has more than one `plan` or `implement` call.');
  }
  for (const task of analysis.tasks) {
    lines.push(`## ${task.task}`, '');
    lines.push('| Step | Run | Call | Cost | Read $ | Write $ | Out $ | Tokens in | Cache read | Tokens out | Tools | Reads | Readers | Reader $ | Distinct | Overlap prev | Re-reads | Re-read share |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of task.calls) {
      const cacheShare = r.tokensIn > 0 ? percent(r.cacheReadIn / r.tokensIn) : '—';
      lines.push(
        `| ${r.step} | ${r.run} | ${label(r)}${r.complete ? '' : ' (incomplete)'} | ${money(r.costUsd)} | ${splitCells(r.split)} | ${kTokens(r.tokensIn)} | ${cacheShare} | ${kTokens(r.tokensOut)} | ${r.toolCalls} | ${r.readCalls} | ${r.readerCalls} | ${money(r.readerCostUsd)} | ${r.distinctReads} | ${r.attempt > 1 ? r.overlap : '—'} | ${r.rereads} | ${r.attempt > 1 ? percent(r.rereadShare) : '—'} |`,
      );
    }
    lines.push('');
  }
  lines.push('## Totals', '');
  lines.push('| Step | Calls | Cost | Read $ | Write $ | Out $ | Loop-back calls | Loop-back cost | LB read $ | LB write $ | LB out $ | Mean overlap (files) | Mean overlap (of distinct) | Mean re-read share |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const step of ANALYZED_STEPS) {
    const t = analysis.totals[step];
    lines.push(
      `| ${step} | ${t.calls} | ${money(t.costUsd)} | ${splitCells(t.split)} | ${t.loopBackCalls} | ${money(t.loopBackCostUsd)} | ${splitCells(t.loopBackSplit)} | ${t.meanOverlap.toFixed(1)} | ${percent(t.meanOverlapFraction)} | ${percent(t.meanRereadShare)} |`,
    );
  }
  if (analysis.prices.length > 0) {
    lines.push('', 'Prices ($ per million tokens):', '');
    for (const line of renderPriceBook({ models: Object.fromEntries(analysis.prices.map((p) => [p.model, p])), rates: () => null })) lines.push(`- ${line}`);
  }
  if (analysis.malformedLines > 0) lines.push('', `Skipped ${analysis.malformedLines} malformed transcript line(s).`);
  return `${lines.join('\n')}\n`;
}
