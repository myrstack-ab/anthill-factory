import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureHome, loadStats, rowIndex } from './worktree.ts';

test('aggregateStats orders tasks by numeric id: EVAL-2 before EVAL-10', async () => {
  const stats = await loadStats();
  const { home } = fixtureHome([
    { task: 'EVAL-10', run: 1, ending: 'completed', costUsd: 1 },
    { task: 'EVAL-2', run: 1, ending: 'aborted', costUsd: 2 },
    { task: 'EVAL-2', run: 2, ending: 'completed', costUsd: 2 },
    { task: 'EVAL-1', run: 1, ending: 'completed', costUsd: 3 },
  ]);
  const rows = stats.aggregateStats(await stats.readRunMetrics(home));
  const order = ['EVAL-1', 'EVAL-2', 'EVAL-10'].map((id) => rowIndex(rows, id));
  assert.ok(order.every((i) => i >= 0), `every task has a row: ${JSON.stringify(rows)}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), `tasks sort by the number in their id (EVAL-1, EVAL-2, EVAL-10), got ${JSON.stringify(rows)}`);
});
