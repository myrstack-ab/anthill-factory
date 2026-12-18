import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseTranscript, pathKey, readTranscript } from '../../eval/transcripts.js';
import { jsonl, sdk } from './sdk.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

describe('transcripts', () => {
  let dir: string;
  before(async () => {
    dir = await makeTmpDir('eval-transcripts');
  });
  after(async () => {
    await removeTmpDir(dir);
  });

  it('splits a file into calls at init and result', () => {
    const t = parseTranscript(
      jsonl([
        sdk.init('s1', '/w/a'),
        sdk.toolUse('m1', 't1', 'Read', { file_path: '/w/a/src/x.ts' }),
        sdk.toolResult('t1', 'abcdefgh'),
        sdk.toolUse('m2', 't2', 'Grep', { pattern: 'foo', path: 'src' }),
        sdk.toolResult('t2', [{ type: 'text', text: 'abc' }]),
        sdk.toolUse('m3', 't3', 'Glob', { pattern: '**/*.ts' }),
        sdk.result(0.5, { opus: { inputTokens: 2, cacheReadInputTokens: 300, cacheCreationInputTokens: 50, outputTokens: 40 } }),
        sdk.init('s2', '/w/a'),
        sdk.toolUse('m4', 't4', 'Read', { file_path: 'src\\X.ts' }),
        sdk.toolUse('m4', 't4', 'Read', { file_path: 'src\\X.ts' }),
        sdk.result(0.25),
      ]),
    );
    assert.equal(t.malformedLines, 0);
    assert.equal(t.calls.length, 2);
    const [a, b] = t.calls;
    assert.equal(a!.sessionId, 's1');
    assert.equal(a!.cwd, '/w/a');
    assert.deepEqual(a!.tools, { Read: 1, Grep: 1, Glob: 1 });
    assert.equal(a!.reads[0]!.key, 'src/x.ts');
    assert.equal(a!.reads[0]!.resultChars, 8);
    assert.equal(a!.resultChars.t2, 3);
    assert.deepEqual(a!.searches, ['Grep foo in src', 'Glob **/*.ts']);
    // modelUsage wins over the assistant messages.
    assert.deepEqual(a!.usage, { tokensIn: 352, tokensOut: 40, uncachedIn: 2, cacheReadIn: 300, cacheWriteIn: 50 });
    assert.equal(a!.costUsd, 0.5);
    assert.equal(a!.complete, true);

    assert.equal(b!.index, 2);
    assert.equal(b!.sessionId, 's2');
    assert.equal(b!.toolCalls, 1, 'a repeated tool_use block counts once');
    assert.equal(b!.reads[0]!.key, 'src/x.ts');
    assert.equal(b!.reads[0]!.path, 'src\\X.ts');
    // No modelUsage: summed from assistant messages deduplicated by id.
    assert.deepEqual(b!.usage, { tokensIn: 111, tokensOut: 5, uncachedIn: 1, cacheReadIn: 100, cacheWriteIn: 10 });
  });

  it('skips and counts malformed lines and closes an unfinished call at the next init', () => {
    const t = parseTranscript(
      jsonl([
        sdk.toolUse('m1', 't1', 'Read', { file_path: '/a.ts' }),
        '{not json',
        '[1,2]',
        sdk.init('s2', '/w'),
        { type: 'assistant', message: null },
        sdk.result(0.1),
      ]),
    );
    assert.equal(t.malformedLines, 2);
    assert.equal(t.calls.length, 2);
    assert.equal(t.calls[0]!.complete, false);
    assert.equal(t.calls[0]!.costUsd, null);
    assert.equal(t.calls[1]!.complete, true);
  });

  it('reads a file and treats a missing file as empty', async () => {
    const file = join(dir, 'agent-plan.jsonl');
    await writeFile(file, jsonl([sdk.init('s', '/w'), sdk.result(1)]), 'utf8');
    assert.equal((await readTranscript(file)).calls.length, 1);
    assert.deepEqual(await readTranscript(join(dir, 'missing.jsonl')), { calls: [], malformedLines: 0 });
  });

  it('counts files read through the shell, the model and the first model call cache read', () => {
    const t = parseTranscript(
      jsonl([
        { ...sdk.init('s1', '/w'), model: 'claude-sonnet-5-5' },
        sdk.toolUse('m1', 't1', 'Bash', { command: 'cat src/a.ts src/b.ts | head -5 && grep -n foo src/c.ts' }, { input_tokens: 1, cache_read_input_tokens: 700, cache_creation_input_tokens: 0, output_tokens: 1 }),
        sdk.toolResult('t1', 'x'.repeat(90)),
        sdk.toolUse('m2', 't2', 'Bash', { command: 'npm test' }, { input_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 1 }),
        sdk.toolUse('m3', 't3', 'PowerShell', { command: 'Get-Content /w/src/a.ts' }),
        sdk.toolUse('m4', 't4', 'Read', { file_path: '/w/src/d.ts' }),
        sdk.result(0.1),
      ]),
    );
    const call = t.calls[0]!;
    assert.equal(call.model, 'claude-sonnet-5-5');
    assert.equal(call.firstCacheReadIn, 700);
    assert.equal(call.readCalls, 3, 'one per reading shell command plus the Read; npm test reads nothing');
    assert.deepEqual(call.reads.map((r) => [r.via, r.key]), [
      ['Bash', 'src/a.ts'],
      ['Bash', 'src/b.ts'],
      ['Bash', 'src/c.ts'],
      ['PowerShell', 'src/a.ts'],
      ['Read', 'src/d.ts'],
    ]);
    assert.equal(call.reads[0]!.resultChars, 30, 'a shell result is split over its files');
  });

  it('attributes reader agent messages away from the main agent; counts reader calls and their cost (SURVEY_SPEC.md §2.3)', () => {
    const sub = <T extends object>(message: T): T & { parent_tool_use_id: string } => ({ ...message, parent_tool_use_id: 'a1' });
    const t = parseTranscript(
      jsonl([
        { ...sdk.init('s1', '/w'), model: 'claude-opus-5-5' },
        sdk.toolUse('m1', 'a1', 'Agent', { subagent_type: 'reader', prompt: 'where is greet?' }, { input_tokens: 1, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 1 }),
        sub({ ...sdk.toolUse('r1', 'rt1', 'Read', { file_path: '/w/src/greet.js' }, { input_tokens: 5, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 1 }), message: { ...sdk.toolUse('r1', 'rt1', 'Read', { file_path: '/w/src/greet.js' }).message, model: 'claude-haiku-5-5' } }),
        sub(sdk.toolUse('r2', 'rt2', 'Grep', { pattern: 'greet' })),
        sub(sdk.toolResult('rt1', 'x'.repeat(50))),
        sdk.toolResult('a1', 'src/greet.js:1 greet()'),
        sdk.toolUse('m2', 't2', 'Read', { file_path: '/w/src/greet.js' }, { input_tokens: 1, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 1 }),
        sdk.result(0.5, {
          'claude-opus-5-5': { inputTokens: 2, cacheReadInputTokens: 700, cacheCreationInputTokens: 0, outputTokens: 2, costUSD: 0.4 },
          'claude-haiku-5-5': { inputTokens: 5, cacheReadInputTokens: 9000, cacheCreationInputTokens: 0, outputTokens: 1, costUSD: 0.1 },
        }),
      ]),
    );
    const call = t.calls[0]!;
    assert.equal(call.model, 'claude-opus-5-5');
    assert.deepEqual(call.tools, { Agent: 1, Read: 1 });
    assert.equal(call.toolCalls, 2);
    assert.equal(call.readCalls, 1);
    assert.deepEqual(call.reads.map((r) => r.key), ['src/greet.js']);
    assert.deepEqual(call.searches, []);
    assert.equal(call.firstCacheReadIn, 300);
    assert.equal(call.readerCalls, 1);
    assert.ok(Math.abs(call.readerCostUsd! - 0.1) < 1e-9);
    assert.equal(call.costUsd, 0.5, 'the total includes the readers');
    assert.deepEqual(call.usage, { tokensIn: 702, tokensOut: 2, uncachedIn: 2, cacheReadIn: 700, cacheWriteIn: 0 }, "the call model's usage");
    assert.equal(call.models.length, 2);
  });

  it('one model: no reader cost; no modelUsage: null', () => {
    const one = parseTranscript(jsonl([{ ...sdk.init('s1', '/w'), model: 'claude-opus-5-5' }, sdk.result(0.2, { 'claude-opus-5-5': { inputTokens: 1, outputTokens: 1, costUSD: 0.2 } })])).calls[0]!;
    assert.equal(one.readerCalls, 0);
    assert.equal(one.readerCostUsd, 0);
    const none = parseTranscript(jsonl([sdk.init('s1', '/w'), sdk.result(0.2)])).calls[0]!;
    assert.equal(none.readerCostUsd, null);
  });

  it('keys paths relative to the cwd, case and slash insensitive', () => {
    assert.equal(pathKey('C:\\Work\\Tree\\Src\\A.ts', 'c:/work/tree'), 'src/a.ts');
    assert.equal(pathKey('/other/a.ts', '/w'), '/other/a.ts');
    assert.equal(pathKey('./src/a.ts', null), 'src/a.ts');
  });
});
