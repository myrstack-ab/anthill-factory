import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureHome, loadStats, rowIndex, runStats } from './worktree.ts';

const RUNS = [
  { task: 'EVAL-1', run: 1, ending: 'completed' as const, costUsd: 1.5 },
  { task: 'EVAL-3', run: 1, ending: 'aborted' as const, costUsd: 0.5, costComplete: false },
  { task: 'EVAL-3', run: 2, ending: 'completed' as const, costUsd: 2 },
];

test('a task with a run whose cost is incomplete has costComplete: false in its row', async () => {
  const stats = await loadStats();
  const { home } = fixtureHome(RUNS);
  const rows = stats.aggregateStats(await stats.readRunMetrics(home)) as Record<string, unknown>[];
  const incomplete = rows[rowIndex(rows, 'EVAL-3')];
  const complete = rows[rowIndex(rows, 'EVAL-1')];
  assert.ok(incomplete !== undefined && complete !== undefined, `rows for EVAL-1 and EVAL-3: ${JSON.stringify(rows)}`);
  assert.equal(incomplete.costComplete, false, `EVAL-3 row: ${JSON.stringify(incomplete)}`);
  assert.equal(complete.costComplete, true, `EVAL-1 row: ${JSON.stringify(complete)}`);
});

test('factory stats marks an incomplete cost with a trailing * in the table', () => {
  const { config } = fixtureHome(RUNS);
  const result = runStats(['--config', config]);
  assert.equal(result.code, 0, `factory stats exited ${result.code}\n${result.stderr}`);
  const line = (id: string): string => result.stdout.split(/\r?\n/).find((l) => new RegExp(`\\b${id}\\b`).test(l)) ?? '';
  assert.match(line('EVAL-3'), /\$?\d+\.\d+\*/, `the EVAL-3 line shows its cost with a trailing *:\n${result.stdout}`);
  assert.doesNotMatch(line('EVAL-1'), /\d\*/, `the EVAL-1 line has no *:\n${result.stdout}`);
});
