import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { failedLine } from '../../eval/faults.js';
import { buildCaseResult } from '../../eval/results.js';
import type { RunData } from '../../eval/results.js';
import { findScenario } from '../../eval/scenarios.js';
import { parseTranscript } from '../../eval/transcripts.js';
import { jsonl, sdk } from './sdk.js';

const usage = (cacheRead: number) => ({ input_tokens: 5, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 10, output_tokens: 5 });

function stepMetrics(step: string, cost: number, resumed: boolean[]) {
  return {
    step,
    costUsd: cost,
    tokensIn: 100,
    tokensOut: 10,
    uncachedIn: 5,
    cacheReadIn: 80,
    cacheWriteIn: 15,
    toolCalls: 2,
    readCalls: 1,
    durationMs: 1000,
    agentRuns: resumed.map((r) => ({ attempt: 1, resumed: r })),
  };
}

/** One run: implement twice (the second resumed), a rewind from gates naming t1, an organic rewind from review. */
function run1(): RunData {
  const implement = parseTranscript(
    jsonl([
      { ...sdk.init('sA', '/w'), model: 'claude-sonnet-5-5' },
      sdk.toolUse('m1', 'r1', 'Read', { file_path: '/w/src/a.ts' }, usage(1000)),
      sdk.toolResult('r1', 'x'.repeat(40)),
      sdk.result(0.3),
      { ...sdk.init('sA', '/w'), model: 'claude-sonnet-5-5' },
      sdk.toolUse('m2', 'r2', 'Read', { file_path: '/w/src/a.ts' }, usage(5000)),
      sdk.toolResult('r2', 'x'.repeat(40)),
      sdk.toolUse('m3', 'r3', 'Read', { file_path: '/w/src/b.ts' }, usage(6000)),
      sdk.toolResult('r3', 'y'),
      sdk.result(0.1, { 'claude-sonnet-5-5': { inputTokens: 5, cacheReadInputTokens: 11000, cacheCreationInputTokens: 20, cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 20, outputTokens: 10, costUSD: 0.1 } }),
    ]),
  );
  return {
    n: 1,
    metrics: {
      steps: [stepMetrics('implement', 0.4, [false, true]), stepMetrics('gates', 0, [])],
      totals: { costUsd: 0.4, costComplete: true, tokensIn: 200, tokensOut: 20, durationMs: 2000 },
    },
    timeline: [
      { step: 'implement', result: { kind: 'continue' } },
      { step: 'gates', result: { kind: 'rewind', to: 'implement', findings: `gate test failed:\n${failedLine('t1')}` } },
      { step: 'implement', result: { kind: 'continue' } },
      { step: 'review', result: { kind: 'rewind', to: 'implement', findings: 'criterion 2 not met' } },
      { step: 'plan', result: { kind: 'rewind', to: 'plan', findings: 'revise' } },
    ],
    planRound: 2,
    transcripts: { implement },
  };
}

describe('buildCaseResult', () => {
  it('aggregates metrics, rewinds, faults and per-call detail', () => {
    const scenario = findScenario('os-test-3')!;
    const result = buildCaseResult({
      scenario,
      strategy: 'warm',
      cacheTtl: '1h',
      fixturePatch: null,
      repeat: 1,
      startedAt: '2026-12-17T10:00:00.000Z',
      endedAt: '2026-12-17T10:05:00.000Z',
      endings: [{ kind: 'completed', step: 'report', reason: 'completed' }],
      runs: [run1(), { n: 2, metrics: undefined, timeline: undefined, planRound: null, transcripts: {} }],
      final: { build: true, test: true, checks: { t1: true, t2: false, t3: true } },
    });
    assert.equal(result.wallMs, 300_000);
    assert.equal(result.cacheTtl, '1h');
    assert.equal(result.fixturePatch, null);
    assert.deepEqual(result.perCall.map((c) => c.models.length), [0, 1]);
    assert.equal(result.perCall[1]!.models[0]!.cacheWrite1hIn, 20);
    assert.equal(result.ending, 'completed');
    assert.equal(result.runs, 1);
    assert.equal(result.planRounds, 2);
    assert.equal(result.implementAttempts, 2);
    assert.deepEqual(result.rewinds, [
      { from: 'gates', organic: false },
      { from: 'review', organic: true },
    ]);
    assert.deepEqual(result.faultsTriggered, ['t1']);
    assert.deepEqual(result.faultsNotTriggered, ['t2', 't3']);
    // A run without metrics.json makes the cost a lower bound.
    assert.equal(result.totals.costComplete, false);
    assert.equal(result.totals.costUsd, 0.4);
    assert.equal(result.totals.cacheReadIn, 160);
    const implement = result.steps.implement!;
    assert.equal(implement.calls, 2);
    assert.equal(implement.resumed, 1);
    assert.equal(implement.distinctReads, 2);
    assert.equal(implement.rereads, 1);
    assert.deepEqual(
      result.perCall.map((c) => [c.step, c.attempt, c.resumed, c.readCalls, c.rereads, c.firstCacheReadIn, c.model]),
      [
        ['implement', 1, false, 1, 0, 1000, 'claude-sonnet-5-5'],
        ['implement', 2, true, 2, 1, 5000, 'claude-sonnet-5-5'],
      ],
    );
  });

  it('falls back to the session id for resumed when metrics do not align, and records a harness error', () => {
    const runA = run1();
    runA.metrics = undefined;
    const result = buildCaseResult({
      scenario: findScenario('os-clean')!,
      strategy: 'cold',
      cacheTtl: '5m',
      fixturePatch: 'self.patch',
      repeat: 1,
      startedAt: '2026-12-17T10:00:00.000Z',
      endedAt: '2026-12-17T10:00:01.000Z',
      endings: [],
      runs: [runA],
      final: { build: false, test: false, checks: {} },
      harnessError: 'too many runs',
    });
    assert.equal(result.ending, 'none');
    assert.equal(result.harnessError, 'too many runs');
    assert.deepEqual(result.perCall.map((c) => c.resumed), [false, true]);
    assert.deepEqual(result.faultsNotTriggered, []);
  });
});
