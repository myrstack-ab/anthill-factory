import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MetricsSnapshot } from './metrics.js';

// Reference implementation of the `sd-*` eval task (EVAL_SPEC.md B3), written by the eval's
// scripted agents (`--dry-agents`) into a worktree of 9d12112. Not part of the factory.

/** One run's `metrics.json`. */
export interface RunMetricsFile extends MetricsSnapshot {
  taskId: string | null;
  type: string | null;
  project: string;
  ending: string;
}

/** One task's statistics over its runs. */
export interface StatsRow {
  taskId: string;
  runs: number;
  /** Run count per ending kind. */
  endings: Record<string, number>;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /** False when a run's cost is a lower bound. */
  costComplete: boolean;
  durationMs: number;
  /** The step with the highest summed cost; null without agent steps. */
  topStep: string | null;
}

function idNumber(id: string): number {
  const match = /(\d+)$/.exec(id);
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
}

/** One row per task, ordered by the number in the task id. Runs without a task id are left out. */
export function aggregateStats(runs: RunMetricsFile[]): StatsRow[] {
  const rows = new Map<string, StatsRow & { stepCost: Map<string, number> }>();
  for (const run of runs) {
    if (run.taskId === null) continue;
    const row = rows.get(run.taskId) ?? {
      taskId: run.taskId, runs: 0, endings: {}, tokensIn: 0, tokensOut: 0, costUsd: 0, costComplete: true, durationMs: 0, topStep: null, stepCost: new Map<string, number>(),
    };
    row.runs += 1;
    row.endings[run.ending] = (row.endings[run.ending] ?? 0) + 1;
    row.tokensIn += run.totals.tokensIn;
    row.tokensOut += run.totals.tokensOut;
    row.costUsd += run.totals.costUsd;
    row.costComplete &&= run.totals.costComplete;
    row.durationMs += run.totals.durationMs;
    for (const step of run.steps) row.stepCost.set(step.step, (row.stepCost.get(step.step) ?? 0) + step.costUsd);
    rows.set(run.taskId, row);
  }
  return [...rows.values()]
    .map(({ stepCost, ...row }) => {
      const top = [...stepCost].sort((a, b) => b[1] - a[1])[0];
      return { ...row, topStep: top === undefined || top[1] === 0 ? null : top[0] };
    })
    .sort((a, b) => idNumber(a.taskId) - idNumber(b.taskId) || a.taskId.localeCompare(b.taskId));
}

/** Every `<home>/runs/<task>/<n>/metrics.json`; unreadable files are skipped. */
export async function readRunMetrics(home: string): Promise<RunMetricsFile[]> {
  const out: RunMetricsFile[] = [];
  const list = async (dir: string): Promise<string[]> => readdir(dir).catch(() => [] as string[]);
  for (const task of await list(join(home, 'runs'))) {
    if (task === 'threads') continue;
    for (const run of (await list(join(home, 'runs', task))).filter((n) => /^\d+$/.test(n))) {
      try {
        out.push(JSON.parse(await readFile(join(home, 'runs', task, run, 'metrics.json'), 'utf8')) as RunMetricsFile);
      } catch {
        // A run without a readable metrics.json is left out.
      }
    }
  }
  return out;
}

/** The totals of all rows, as one row with task id `total`. */
export function totalsRow(rows: StatsRow[]): StatsRow {
  const endings: Record<string, number> = {};
  for (const row of rows) for (const [k, v] of Object.entries(row.endings)) endings[k] = (endings[k] ?? 0) + v;
  return {
    taskId: 'total',
    runs: rows.reduce((s, r) => s + r.runs, 0),
    endings,
    tokensIn: rows.reduce((s, r) => s + r.tokensIn, 0),
    tokensOut: rows.reduce((s, r) => s + r.tokensOut, 0),
    costUsd: rows.reduce((s, r) => s + r.costUsd, 0),
    costComplete: rows.every((r) => r.costComplete),
    durationMs: rows.reduce((s, r) => s + r.durationMs, 0),
    topStep: null,
  };
}

/** The table: a header, one line per row, and the totals line; an incomplete cost ends in `*`. */
export function renderStats(rows: StatsRow[]): string {
  const cells = [...rows, totalsRow(rows)].map((r) => [
    r.taskId,
    String(r.runs),
    Object.entries(r.endings).map(([k, v]) => `${k} ${v}`).join(', '),
    String(r.tokensIn),
    String(r.tokensOut),
    `$${r.costUsd.toFixed(2)}${r.costComplete ? '' : '*'}`,
    `${Math.round(r.durationMs / 1000)}s`,
    r.topStep ?? '-',
  ]);
  const header = ['TASK', 'RUNS', 'ENDINGS', 'TOKENS IN', 'TOKENS OUT', 'COST', 'DURATION', 'TOP STEP'];
  const widths = header.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i]!.length)));
  return [header, ...cells].map((line) => line.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}
