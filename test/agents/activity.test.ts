import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { bashReadPaths, collectActivity, emptyActivity } from '../../src/agents/activity.js';

// EVAL_SPEC.md A2: the files an agent reads, from `Read` calls and from shell commands.

describe('bashReadPaths — the files a shell command reads (EVAL_SPEC.md A2)', () => {
  const cases: [string, string[]][] = [
    ['cat src/a.ts', ['src/a.ts']],
    ['cat src/a.ts src/b.ts', ['src/a.ts', 'src/b.ts']],
    ["cat 'src/with space.ts' \"src/dq.ts\"", ['src/with space.ts', 'src/dq.ts']],
    ["sed -n '1,80p' src/runner.ts", ['src/runner.ts']],
    ['sed -n 1,80p src/runner.ts', ['src/runner.ts']],
    ["sed -e 's/a/b/' -n f.ts", ['f.ts']],
    ['grep -n pat a.ts b.ts', ['a.ts', 'b.ts']],
    ["grep -rn 'foo|bar' src", ['src']],
    ['grep -e pat -n a.ts', ['a.ts']],
    ['grep --regexp=pat a.ts', ['a.ts']],
    ['rg -n "createSdkAgentRunner" src test', ['src', 'test']],
    ['head -50 x.ts', ['x.ts']],
    ['head -n 50 x.ts', ['x.ts']],
    ['tail -n +20 x.ts', ['x.ts']],
    ['nl -ba src/a.ts', ['src/a.ts']],
    ['wc -l src/a.ts src/b.ts', ['src/a.ts', 'src/b.ts']],
    ['less README.md', ['README.md']],
    ['Get-Content -Path src\\a.ts -TotalCount 40', ['src\\a.ts']],
    ['gc C:\\repo\\src\\a.ts', ['C:\\repo\\src\\a.ts']],
    ['type src\\a.ts', ['src\\a.ts']],
    ['/usr/bin/cat a.ts', ['a.ts']],
    ['LC_ALL=C grep -n x a.ts', ['a.ts']],
  ];
  for (const [command, expected] of cases) {
    it(command, () => {
      assert.deepEqual(bashReadPaths(command), expected);
    });
  }

  it('chained commands: every reading part counts, in order; others add nothing', () => {
    assert.deepEqual(bashReadPaths('cd src && cat a.ts; head -20 b.ts || npm test'), ['a.ts', 'b.ts']);
    assert.deepEqual(bashReadPaths('cat a.ts\nsed -n 5,9p b.ts'), ['a.ts', 'b.ts']);
  });

  it('pipes: a reader after a pipe reads stdin and names no file', () => {
    assert.deepEqual(bashReadPaths("cat src/a.ts | grep -n 'x' | head -5"), ['src/a.ts']);
    assert.deepEqual(bashReadPaths('git log --oneline | head -20'), []);
    assert.deepEqual(bashReadPaths('Get-Content src/a.ts | Select-Object -First 40'), ['src/a.ts']);
  });

  it('redirections are not files read', () => {
    assert.deepEqual(bashReadPaths('cat a.ts 2>/dev/null'), ['a.ts']);
    assert.deepEqual(bashReadPaths('grep -n x a.ts 2>&1 | head -5'), ['a.ts']);
    assert.deepEqual(bashReadPaths('cat a.ts > out.txt'), ['a.ts']);
  });

  it('a separator inside quotes is text', () => {
    assert.deepEqual(bashReadPaths("grep -n 'a; cat b.ts' c.ts"), ['c.ts']);
  });

  it('commands that read no file give nothing', () => {
    for (const command of ['npm test', 'ls -la src', 'git diff', 'grep -n pattern', 'sed -n 1,5p', 'wc -l', '', '   ']) {
      assert.deepEqual(bashReadPaths(command), [], command);
    }
  });
});

describe('collectActivity — shell reads (EVAL_SPEC.md A2)', () => {
  const assistant = (...blocks: { name: string; input: Record<string, unknown> }[]) => ({
    type: 'assistant',
    message: { content: blocks.map((b, i) => ({ type: 'tool_use', id: `t${i}`, ...b })) },
  });

  it('a Bash or PowerShell command that reads files adds them and counts one read call', () => {
    const activity = emptyActivity();
    const counted = collectActivity(
      activity,
      assistant(
        { name: 'Bash', input: { command: 'cat a.ts && sed -n 1,9p b.ts' } },
        { name: 'PowerShell', input: { command: 'Get-Content c.ts' } },
        { name: 'Bash', input: { command: 'npm test' } },
        { name: 'Read', input: { file_path: 'a.ts' } },
      ),
    );
    assert.deepEqual(counted, { toolCalls: 4, readCalls: 3, readerCalls: 0 });
    assert.deepEqual(activity.reads, ['a.ts', 'b.ts', 'c.ts', 'a.ts']);
    assert.deepEqual(activity.tools, { Bash: 2, PowerShell: 1, Read: 1 });
  });

  it('a shell call without a command string adds nothing and does not throw', () => {
    const activity = emptyActivity();
    assert.deepEqual(collectActivity(activity, assistant({ name: 'Bash', input: {} })), { toolCalls: 1, readCalls: 0, readerCalls: 0 });
    assert.deepEqual(activity.reads, []);
  });
});

describe('collectActivity — reader agents (SURVEY_SPEC.md §2.3)', () => {
  const message = (parent: string | null, ...blocks: { name: string; input: Record<string, unknown> }[]) => ({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { content: blocks.map((b, i) => ({ type: 'tool_use', id: `t${i}`, ...b })) },
  });

  it('an Agent call of the main agent is a tool call and a reader call', () => {
    const activity = emptyActivity();
    const counted = collectActivity(activity, message(null, { name: 'Agent', input: { subagent_type: 'reader', prompt: 'q' } }));
    assert.deepEqual(counted, { toolCalls: 1, readCalls: 0, readerCalls: 1 });
    assert.deepEqual(activity.tools, { Agent: 1 });
    assert.equal(activity.delegated, undefined);
  });

  it("a reader's tool_use blocks go to delegated, not to tools, reads, searches or the counts", () => {
    const activity = emptyActivity();
    const counted = collectActivity(
      activity,
      message('toolu_agent_1', { name: 'Read', input: { file_path: 'src/a.ts' } }, { name: 'Grep', input: { pattern: 'foo', path: 'src' } }, { name: 'Glob', input: { pattern: '**/*.md' } }),
    );
    assert.deepEqual(counted, { toolCalls: 0, readCalls: 0, readerCalls: 0 });
    assert.deepEqual(activity.tools, {});
    assert.deepEqual(activity.reads, []);
    assert.deepEqual(activity.searches, []);
    assert.deepEqual(activity.delegated, { reads: ['src/a.ts'], searches: ['Grep foo in src', 'Glob **/*.md'] });
  });

  it('main and reader messages mix: each goes to its own list', () => {
    const activity = emptyActivity();
    collectActivity(activity, message(null, { name: 'Read', input: { file_path: 'a.ts' } }));
    collectActivity(activity, message('toolu_x', { name: 'Read', input: { file_path: 'b.ts' } }));
    assert.deepEqual(activity.reads, ['a.ts']);
    assert.deepEqual(activity.delegated?.reads, ['b.ts']);
  });
});
