import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Hidden checks of the `self` fixture (this repository at 9d12112) import the code under test from
// the working directory the hidden-check runner names in EVAL_WORKTREE (EVAL_SPEC.md B5), against
// the API the task pins: `aggregateStats` and `readRunMetrics` in `src/stats.ts`, and the
// `factory stats` command.

export interface StatsModule {
  aggregateStats(runs: unknown[]): unknown[];
  readRunMetrics(home: string): Promise<unknown[]>;
}

export function worktree(): string {
  const root = process.env.EVAL_WORKTREE;
  if (root === undefined || root === '') throw new Error('EVAL_WORKTREE is not set');
  return root;
}

export async function loadStats(): Promise<StatsModule> {
  return (await import(pathToFileURL(join(worktree(), 'src', 'stats.ts')).href)) as StatsModule;
}

/** One run of a fixture home: the task, its run number, the ending, the cost and whether the cost is complete. */
export interface FixtureRun {
  task: string;
  run: number;
  ending: 'completed' | 'stopped' | 'aborted' | 'suspended';
  costUsd: number;
  costComplete?: boolean;
}

/** A `metrics.json` as the factory writes it (taskId, type, project, ending, steps, totals). */
export function metricsJson(r: FixtureRun): unknown {
  const start = Date.parse('2026-12-01T10:00:00Z') + r.run * 3_600_000;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const step = (name: string, cost: number, ms: number, offset: number) => ({
    step: name,
    startedAt: iso(start + offset),
    endedAt: iso(start + offset + ms),
    durationMs: ms,
    executions: 1,
    retries: 0,
    startTokens: 1000,
    endTokens: 2000,
    tokensIn: 10_000,
    tokensOut: 500,
    costUsd: cost,
    agentRuns: [{ attempt: 1, startTokens: 1000, endTokens: 2000, tokensIn: 10_000, tokensOut: 500, costUsd: cost }],
  });
  const steps = [step('plan', r.costUsd * 0.75, 60_000, 0), step('review', r.costUsd * 0.25, 30_000, 60_000)];
  return {
    taskId: r.task,
    type: 'feature',
    project: 'demo',
    ending: r.ending,
    steps,
    totals: {
      startedAt: iso(start),
      endedAt: iso(start + 90_000),
      durationMs: 90_000,
      retries: 0,
      tokensIn: 20_000,
      tokensOut: 1000,
      costUsd: r.costUsd,
      costComplete: r.costComplete ?? true,
    },
  };
}

/** A factory home with `runs/<task>/<n>/metrics.json` per run, plus a `factory.yml` beside it; returns both paths. */
export function fixtureHome(runs: FixtureRun[]): { home: string; config: string } {
  const root = mkdtempSync(join(tmpdir(), 'eval-stats-'));
  const home = join(root, 'data');
  for (const r of runs) {
    const dir = join(home, 'runs', r.task, String(r.run));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metrics.json'), `${JSON.stringify(metricsJson(r), null, 2)}\n`, 'utf8');
  }
  mkdirSync(join(home, 'tasks'), { recursive: true });
  const config = join(root, 'factory.yml');
  writeFileSync(config, 'home: ./data\ntask-prefix: EVAL\nmodels:\n  extract: haiku\n  judge: sonnet\n  review: sonnet\n', 'utf8');
  return { home, config };
}

/** Runs `factory stats <args>` from the worktree (`src/cli.ts` through tsx); returns exit code and output. */
export function runStats(args: string[]): { code: number; stdout: string; stderr: string } {
  const loader = process.env.EVAL_TSX_LOADER ?? 'tsx';
  const result = spawnSync(process.execPath, ['--import', loader, join(worktree(), 'src', 'cli.ts'), 'stats', ...args], {
    cwd: worktree(),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** The index of the first row whose JSON names the task id as a string value; -1 when none does. */
export function rowIndex(rows: unknown[], taskId: string): number {
  return rows.findIndex((row) => JSON.stringify(row).includes(`"${taskId}"`));
}
