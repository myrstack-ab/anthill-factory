import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { aggregateStats, renderStats } from '../src/stats.js';
import type { RunMetricsFile } from '../src/stats.js';

function run(taskId: string, costUsd: number, ending = 'completed'): RunMetricsFile {
  return {
    taskId,
    type: 'feature',
    project: 'p',
    ending,
    steps: [{ step: 'plan', startedAt: '', endedAt: '', durationMs: 1000, executions: 1, retries: 0, startTokens: 1, endTokens: 2, tokensIn: 10, tokensOut: 1, costUsd, agentRuns: [] }],
    totals: { startedAt: '', endedAt: '', durationMs: 1000, retries: 0, tokensIn: 10, tokensOut: 1, costUsd, costComplete: true },
  };
}

describe('stats', () => {
  it('aggregates per task', () => {
    const rows = aggregateStats([run('A-1', 1), run('A-1', 2, 'aborted'), run('A-2', 3)]);
    assert.deepEqual(rows.map((r) => [r.taskId, r.runs, r.costUsd, r.topStep]), [['A-1', 2, 3, 'plan'], ['A-2', 1, 3, 'plan']]);
    assert.deepEqual(rows[0]!.endings, { completed: 1, aborted: 1 });
  });

  it('renders a table with a totals line', () => {
    const lines = renderStats(aggregateStats([run('A-1', 1)])).split('\n');
    assert.match(lines[0]!, /^TASK/);
    assert.match(lines[2]!, /^total/);
  });
});
