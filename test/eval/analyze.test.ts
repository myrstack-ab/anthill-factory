import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { analyzeHome, renderAnalysis, rowsForStep } from '../../eval/analyze.js';
import { parseTranscript } from '../../eval/transcripts.js';
import { jsonl, sdk } from './sdk.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

const usage = (tokensIn: number) => ({ opus: { inputTokens: 0, cacheReadInputTokens: tokensIn, cacheCreationInputTokens: 0, outputTokens: 10 } });

function readCall(session: string, cwd: string, files: [string, number][], cost: number, tokensIn: number): unknown[] {
  return [
    sdk.init(session, cwd),
    ...files.flatMap(([file, chars], i) => [sdk.toolUse(`${session}-m${i}`, `${session}-t${i}`, 'Read', { file_path: `${cwd}/${file}` }), sdk.toolResult(`${session}-t${i}`, 'x'.repeat(chars))]),
    sdk.result(cost, usage(tokensIn)),
  ];
}

describe('analyze', () => {
  let home: string;
  before(async () => {
    home = await makeTmpDir('eval-analyze');
  });
  after(async () => {
    await removeTmpDir(home);
  });

  it('computes overlap with the previous call and the re-read token share', () => {
    const calls = parseTranscript(
      jsonl([
        ...readCall('a', '/w1', [['a.ts', 400], ['b.ts', 400], ['c.ts', 400]], 1, 10_000),
        // A different worktree: keys are relative to the cwd, so a.ts and b.ts match.
        ...readCall('b', '/w2', [['a.ts', 800], ['b.ts', 1200], ['d.ts', 4000], ['a.ts', 800]], 0.5, 1_000),
        ...readCall('c', '/w3', [['c.ts', 400]], 0.25, 1_000),
      ]),
    ).calls;
    const rows = rowsForStep('implement', calls.map((call) => ({ run: 1, round: null, call })));
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.overlap, 0);
    assert.equal(rows[0]!.rereadShare, 0);
    assert.equal(rows[1]!.attempt, 2);
    assert.equal(rows[1]!.readCalls, 4);
    assert.equal(rows[1]!.distinctReads, 3);
    assert.equal(rows[1]!.overlap, 2);
    assert.equal(rows[1]!.rereads, 3, 'a.ts twice and b.ts once were read by an earlier call');
    assert.equal(rows[1]!.rereadChars, 800 + 1200 + 800);
    assert.equal(rows[1]!.rereadShare, 2800 / 4 / 1000);
    // c.ts was read by call 1, not by the previous call: a re-read, but no overlap.
    assert.equal(rows[2]!.overlap, 0);
    assert.equal(rows[2]!.rereads, 1);
    assert.equal(rows[2]!.rereadShare, 0);
  });

  it('walks a home with two plan rounds across two run directories', async () => {
    const task = join(home, 'runs', 'FAC-1');
    await mkdir(join(task, '1'), { recursive: true });
    await mkdir(join(task, '2'), { recursive: true });
    await mkdir(join(home, 'runs', 'FAC-2', '1'), { recursive: true });
    await mkdir(join(home, 'runs', 'threads', '123'), { recursive: true });
    await writeFile(join(task, '1', 'agent-plan.jsonl'), jsonl(readCall('p1', '/repo', [['SPEC.md', 4000], ['src/a.ts', 400]], 2, 50_000)), 'utf8');
    await writeFile(join(task, '1', 'plan.json'), JSON.stringify({ round: 1 }), 'utf8');
    await writeFile(join(task, '2', 'agent-plan.jsonl'), jsonl([...readCall('p2', '/repo', [['SPEC.md', 4000]], 1, 20_000), 'garbage']), 'utf8');
    await writeFile(join(task, '2', 'plan.json'), JSON.stringify({ round: 2 }), 'utf8');
    await writeFile(join(task, '2', 'agent-implement.jsonl'), jsonl(readCall('i1', '/wt', [['src/a.ts', 400]], 3, 30_000)), 'utf8');
    // One plan call only: left out.
    await writeFile(join(home, 'runs', 'FAC-2', '1', 'agent-plan.jsonl'), jsonl(readCall('q', '/repo', [], 1, 100)), 'utf8');

    const analysis = await analyzeHome(home);
    assert.equal(analysis.malformedLines, 1);
    assert.deepEqual(analysis.tasks.map((t) => t.task), ['FAC-1']);
    const rows = analysis.tasks[0]!.calls;
    assert.deepEqual(rows.map((r) => [r.step, r.run, r.round, r.attempt]), [['plan', 1, 1, 1], ['plan', 2, 2, 2]], 'a single implement call is not listed');
    assert.equal(rows[1]!.overlap, 1);
    assert.equal(rows[1]!.rereadShare, 4000 / 4 / 20_000);
    assert.equal(analysis.totals.plan.loopBackCalls, 1);
    assert.equal(analysis.totals.plan.loopBackCostUsd, 1);
    assert.equal(analysis.totals.plan.meanOverlapFraction, 1);
    assert.equal(analysis.totals.implement.calls, 0);

    const md = renderAnalysis(analysis);
    assert.match(md, /## FAC-1/);
    assert.match(md, /\| plan \| 2 \| round 2 \| \$1\.00 \| \$0\.00 \| \$0\.00 \| \$0\.00 \| 20\.0k \|/);
    assert.match(md, /\| Tools \| Reads \| Readers \| Reader \$ \| Distinct \|/);
    assert.equal(rows[1]!.readerCalls, 0);
    assert.equal(rows[1]!.readerCostUsd, 0, 'one model: no reader cost');
    assert.match(md, /Prices \(\$ per million tokens\)/);
    assert.match(md, /Skipped 1 malformed/);

    assert.equal((await analyzeHome(home, { task: 'FAC-2' })).tasks.length, 0);
    assert.equal((await analyzeHome(join(home, 'nope'))).tasks.length, 0);
  });
});
