import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ReviewArtifact } from '../../src/report.js';
import { NO_CONFIG_CHECK_NOTE, NO_PROOF_NOTE, reviewFailures, reviewSchema, reviewStep } from '../../src/steps/review.js';
import { addWorkspace, applyChange, GOOD_CHANGE, makeFixture, newRun, okResult, scriptedAgents } from '../fixture.js';
import type { Fixture } from '../fixture.js';
import type { Criterion } from '../../src/types.js';

const ACCEPTANCE: Criterion[] = [
  { n: 1, method: 'test', text: 'greet() returns the new greeting.' },
  { n: 2, method: 'inspect', text: 'The README names the new greeting.' },
  { n: 3, method: 'human', text: 'The greeting reads naturally.' },
];

function review(overrides: Partial<ReviewArtifact> = {}): ReviewArtifact {
  return {
    criteria: [
      { n: 1, verdict: 'met', evidence: 'tests/world.test.js' },
      { n: 2, verdict: 'met', evidence: 'README.md:1' },
      { n: 3, verdict: 'cannot-tell', evidence: 'src/greet.js', manualSteps: 'Read the greeting aloud.' },
    ],
    scopeFindings: [],
    summary: 'Fine.',
    ...overrides,
  };
}

/** The review with one criterion's verdict replaced. */
function withVerdict(n: number, verdict: 'met' | 'not-met' | 'cannot-tell', evidence = 'EVIDENCE-TEXT'): ReviewArtifact {
  const base = review();
  return { ...base, criteria: base.criteria.map((c) => (c.n === n ? { n, verdict, evidence } : c)) };
}

describe('reviewFailures — when a review passes (spec §7.4)', () => {
  it('passes when every test and inspect criterion is met and there is no scope finding', () => {
    assert.deepEqual(reviewFailures(ACCEPTANCE, review()), []);
  });

  it('a human criterion with verdict cannot-tell does not block', () => {
    assert.deepEqual(reviewFailures(ACCEPTANCE, withVerdict(3, 'cannot-tell')), []);
  });

  it('a human criterion with verdict not-met does not block', () => {
    assert.deepEqual(reviewFailures(ACCEPTANCE, withVerdict(3, 'not-met')), []);
  });

  it('a human criterion the review left out does not block', () => {
    const base = review();
    assert.deepEqual(reviewFailures(ACCEPTANCE, { ...base, criteria: base.criteria.filter((c) => c.n !== 3) }), []);
  });

  it('a scope finding that is not blocking does not block', () => {
    const result = reviewFailures(ACCEPTANCE, review({ scopeFindings: [{ text: 'A stray comment in src/greet.js:1.', blocking: false }] }));
    assert.deepEqual(result, []);
  });

  it('only human criteria: nothing blocks', () => {
    const acceptance: Criterion[] = [{ n: 1, method: 'human', text: 'Looks right.' }];
    assert.deepEqual(reviewFailures(acceptance, { criteria: [], scopeFindings: [], summary: '' }), []);
  });
});

describe('reviewFailures — what blocks (spec §7.4)', () => {
  for (const method of ['test', 'inspect'] as const) {
    const n = method === 'test' ? 1 : 2;
    for (const verdict of ['not-met', 'cannot-tell'] as const) {
      it(`a ${method} criterion with verdict ${verdict} blocks, naming the criterion and the evidence`, () => {
        const failures = reviewFailures(ACCEPTANCE, withVerdict(n, verdict));
        assert.equal(failures.length, 1);
        const text = failures[0] ?? '';
        assert.ok(text.includes(ACCEPTANCE[n - 1]?.text ?? '?'), text);
        assert.ok(text.includes(verdict), text);
        assert.ok(text.includes('EVIDENCE-TEXT'), text);
      });
    }

    it(`a ${method} criterion the review left out blocks`, () => {
      const base = review();
      const failures = reviewFailures(ACCEPTANCE, { ...base, criteria: base.criteria.filter((c) => c.n !== n) });
      assert.equal(failures.length, 1);
      assert.ok((failures[0] ?? '').includes(ACCEPTANCE[n - 1]?.text ?? '?'));
    });
  }

  it('a blocking scope finding blocks, carrying its text', () => {
    const failures = reviewFailures(ACCEPTANCE, review({ scopeFindings: [{ text: 'tests/greet.test.js:3 assertion removed', blocking: true }] }));
    assert.equal(failures.length, 1);
    assert.ok((failures[0] ?? '').includes('tests/greet.test.js:3 assertion removed'));
  });

  it('of two scope findings only the blocking one is reported', () => {
    const failures = reviewFailures(
      ACCEPTANCE,
      review({
        scopeFindings: [
          { text: 'harmless extra', blocking: false },
          { text: 'unrelated behaviour change', blocking: true },
        ],
      }),
    );
    assert.equal(failures.length, 1);
    assert.ok((failures[0] ?? '').includes('unrelated behaviour change'));
    assert.ok(!failures.join('\n').includes('harmless extra'));
  });

  it('reports every failing criterion and every blocking finding', () => {
    const failures = reviewFailures(ACCEPTANCE, {
      criteria: [
        { n: 1, verdict: 'not-met', evidence: 'no test' },
        { n: 2, verdict: 'cannot-tell', evidence: 'README untouched' },
        { n: 3, verdict: 'cannot-tell', evidence: '' },
      ],
      scopeFindings: [{ text: 'package.json changed', blocking: true }],
      summary: '',
    });
    assert.equal(failures.length, 3);
  });
});

describe('reviewSchema — the review output (spec §7.4)', () => {
  it('accepts the documented shape, manualSteps optional', () => {
    const parsed = reviewSchema.safeParse(review());
    assert.equal(parsed.success, true);
  });

  it('rejects a verdict outside met, not-met, cannot-tell', () => {
    const parsed = reviewSchema.safeParse({ criteria: [{ n: 1, verdict: 'ok', evidence: '' }], scopeFindings: [], summary: '' });
    assert.equal(parsed.success, false);
  });

  it('rejects a scope finding without the blocking flag', () => {
    const parsed = reviewSchema.safeParse({ criteria: [], scopeFindings: [{ text: 'x' }], summary: '' });
    assert.equal(parsed.success, false);
  });
});

describe('review step without a prove step (FAC-40)', () => {
  let fx: Fixture;
  before(async () => {
    fx = await makeFixture('review-flow');
  });
  after(async () => {
    await fx.cleanup();
  });

  async function runReview(flow: 'config-change' | 'one-shot', withProve: boolean, verdict: 'met' | 'not-met') {
    const ctx = await newRun(fx, { flow });
    const workspace = await addWorkspace(fx, ctx);
    await applyChange(workspace.path, GOOD_CHANGE);
    await ctx.run.write('gates', [{ name: 'test', passed: true }]);
    if (flow === 'config-change') await ctx.run.write('config-check', { passed: true, files: ['projects/CFG-FILE-55.yml'], problems: [] });
    if (withProve) await ctx.run.write('prove', { ran: true, redExitCode: 1, tail: 'PROVE-TAIL-77' });
    const agents = scriptedAgents().queue(
      'review',
      okResult({
        criteria: ctx.task.acceptance.map((c) => ({ n: c.n, verdict, evidence: 'e' })),
        scopeFindings: [],
        summary: 's',
      }),
    );
    ctx.agents = agents;
    const result = await reviewStep.run(ctx);
    return { result, prompt: agents.callsTo('review')[0]!.prompt };
  }

  it('config-change: continues with no prove artifact and says there is no proof', async () => {
    const { result, prompt } = await runReview('config-change', false, 'met');
    assert.deepEqual(result, { kind: 'continue' });
    assert.ok(prompt.includes(NO_PROOF_NOTE), prompt);
    assert.ok(!prompt.includes('"ran"'), prompt);
  });

  it('config-change: a failed review rewinds to configure', async () => {
    const { result } = await runReview('config-change', false, 'not-met');
    assert.equal(result.kind, 'rewind');
    if (result.kind === 'rewind') assert.equal(result.to, 'configure');
  });

  it('a flow with a prove step still renders the prove artifact', async () => {
    const { prompt } = await runReview('one-shot', true, 'met');
    assert.ok(prompt.includes('PROVE-TAIL-77'), prompt);
    assert.ok(!prompt.includes(NO_PROOF_NOTE), prompt);
  });

  it('config-change: the prompt includes the config-check artifact', async () => {
    const { prompt } = await runReview('config-change', false, 'met');
    assert.ok(prompt.includes('projects/CFG-FILE-55.yml'), prompt);
    assert.ok(!prompt.includes(NO_CONFIG_CHECK_NOTE), prompt);
  });

  it('one-shot: the prompt has no config-check block, only a note', async () => {
    const { prompt } = await runReview('one-shot', true, 'met');
    assert.ok(prompt.includes(NO_CONFIG_CHECK_NOTE), prompt);
    assert.ok(!prompt.includes('CFG-FILE-55'), prompt);
    assert.ok(!prompt.includes('BEGIN config-check'), prompt);
  });
});
