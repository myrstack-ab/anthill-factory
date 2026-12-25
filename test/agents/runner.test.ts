import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { HookCallback, HookInput, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import {
  ABORT_TOOL,
  agentToolDecision,
  createGuardHook,
  createSdkAgentRunner,
  deniedGitWrite,
  deniedToolCall,
  FACTORY_SERVER,
  factoryToolName,
  isModel,
  mcpServerRule,
  READ_TOOLS,
  READER_AGENT,
  readerCost,
  toolsFor,
} from '../../src/agents/runner.js';
import type { SdkAgentRunnerOptions } from '../../src/agents/runner.js';
import type { AgentUsage } from '../../src/metrics.js';
import type { AgentRequest, EscalationAnswer, SdkTool } from '../../src/types.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

// No test here starts an agent: the SDK `query` is a fake that records the options it was given.

/** The working directory and read roots of the guard tests; nothing is read from disk. */
const CWD = resolve('/factory-test/work/FAC-1/sketch/round-1');
const CLONE = resolve('/factory-test/clones/fake');
const WORKDIR = resolve('/factory-test/work/FAC-1');
const OUTSIDE = resolve('/factory-test/secrets/token.txt');

describe('toolsFor — built-in tools per access level (spec §9, §9.1)', () => {
  it('files: Read, Glob, Grep, Write, Edit and no Bash', () => {
    assert.deepEqual(toolsFor('files'), ['Read', 'Glob', 'Grep', 'Write', 'Edit']);
    assert.ok(!toolsFor('files').includes('Bash'));
  });

  it('the other levels', () => {
    assert.deepEqual(toolsFor('none'), []);
    assert.deepEqual(toolsFor('read'), ['Read', 'Glob', 'Grep']);
    assert.deepEqual([...toolsFor('write')].sort(), ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write']);
  });

  it('the read tools are Read, Glob and Grep', () => {
    assert.deepEqual(READ_TOOLS, ['Read', 'Glob', 'Grep']);
  });

  it('a fresh list each call', () => {
    toolsFor('files').push('Bash');
    assert.ok(!toolsFor('files').includes('Bash'));
  });
});

describe('factoryToolName — in-process tools on the factory server', () => {
  it('mcp__factory__<name>; abort is one of them', () => {
    assert.equal(FACTORY_SERVER, 'factory');
    assert.equal(factoryToolName('preview'), 'mcp__factory__preview');
    assert.equal(ABORT_TOOL, 'mcp__factory__abort');
  });
});

describe('deniedToolCall — reads inside cwd and the read roots (spec §9)', () => {
  const roots = [CLONE, WORKDIR];

  it('every read tool may read inside cwd, with or without read roots', () => {
    for (const name of READ_TOOLS) {
      assert.equal(deniedToolCall(CWD, name, { file_path: join(CWD, 'index.html') }), undefined, name);
      assert.equal(deniedToolCall(CWD, name, { path: 'sub/dir' }, roots), undefined, name);
    }
  });

  it('every read tool may read inside any read root', () => {
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: join(CLONE, 'src', 'app.tsx') }, roots), undefined);
    assert.equal(deniedToolCall(CWD, 'Grep', { pattern: 'Button', path: CLONE }, roots), undefined);
    assert.equal(deniedToolCall(CWD, 'Glob', { pattern: '**/*.tsx', path: join(CLONE, 'src') }, roots), undefined);
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: join(WORKDIR, 'context.md') }, roots), undefined);
  });

  it('a rooted Glob pattern inside a read root is allowed; one outside cwd and the roots is refused', () => {
    assert.equal(deniedToolCall(CWD, 'Glob', { pattern: `${CLONE}/src/**/*.tsx` }, roots), undefined);
    assert.ok(deniedToolCall(CWD, 'Glob', { pattern: `${resolve('/factory-test/secrets')}/**/*` }, roots));
  });

  it('a read outside cwd and every read root is refused, naming the field and the allowed places', () => {
    const reason = deniedToolCall(CWD, 'Read', { file_path: OUTSIDE }, roots);
    assert.ok(reason);
    assert.match(reason, /^file_path is outside the working directory and the read roots/);
    for (const place of [CWD, CLONE, WORKDIR]) assert.ok(reason.includes(place), `${place} missing from: ${reason}`);
  });

  it('a read root is not a read root of another tree: a sibling with the same prefix is outside', () => {
    assert.ok(deniedToolCall(CWD, 'Read', { file_path: `${CLONE}-other/x.ts` }, [CLONE]));
  });

  it('a relative path climbing out of cwd into a read root is allowed; one climbing elsewhere is refused', () => {
    const intoClone = join('..', '..', '..', '..', 'clones', 'fake', 'README.md');
    assert.equal(resolve(CWD, intoClone), join(CLONE, 'README.md'));
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: intoClone }, [CLONE]), undefined);
    assert.ok(deniedToolCall(CWD, 'Read', { file_path: join('..', '..', '..', '..', 'secrets', 'token.txt') }, [CLONE]));
  });

  it('relative read roots resolve against cwd', () => {
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: join(WORKDIR, 'context.md') }, ['../..']), undefined);
    assert.ok(deniedToolCall(CWD, 'Read', { file_path: OUTSIDE }, ['../..']));
  });

  it('without read roots a read outside cwd is refused with the working-directory message', () => {
    assert.equal(
      deniedToolCall(CWD, 'Read', { file_path: join(CLONE, 'x.ts') }),
      `file_path is outside the working directory; this step works only inside ${CWD}`,
    );
  });
});

describe('deniedToolCall — writes only inside cwd (spec §9)', () => {
  const roots = [CLONE];

  it('Write and Edit inside cwd are allowed', () => {
    assert.equal(deniedToolCall(CWD, 'Write', { file_path: join(CWD, '1.html'), content: 'x' }, roots), undefined);
    assert.equal(deniedToolCall(CWD, 'Edit', { file_path: '2.svg', old_string: 'a', new_string: 'b' }, roots), undefined);
  });

  it('Write and Edit inside a read root are refused: read roots are for reading only', () => {
    for (const name of ['Write', 'Edit', 'NotebookEdit']) {
      const reason = deniedToolCall(CWD, name, { file_path: join(CLONE, 'src', 'app.tsx'), notebook_path: join(CLONE, 'n.ipynb') }, roots);
      assert.ok(reason, name);
      assert.ok(reason.includes(`this step works only inside ${CWD}`), reason);
      assert.ok(!reason.includes('read roots'), reason);
    }
  });

  it('Write and Edit outside everything are refused', () => {
    assert.ok(deniedToolCall(CWD, 'Write', { file_path: OUTSIDE, content: 'x' }, roots));
    assert.ok(deniedToolCall(CWD, 'Edit', { file_path: join('..', 'escape.html') }, roots));
  });

  it('a notebook_path outside cwd is refused for NotebookEdit', () => {
    assert.match(deniedToolCall(CWD, 'NotebookEdit', { notebook_path: OUTSIDE }) ?? '', /^notebook_path is outside/);
  });
});

describe('deniedToolCall — write roots (EVAL_SPEC.md A6b)', () => {
  const DRAFT = join(WORKDIR, 'plan-draft');

  it('the write tools reach only the write roots, not cwd', () => {
    for (const name of ['Write', 'Edit', 'NotebookEdit']) {
      assert.equal(deniedToolCall(CWD, name, { file_path: join(DRAFT, 'spec.md') }, [WORKDIR], [DRAFT]), undefined, name);
      const reason = deniedToolCall(CWD, name, { file_path: join(CWD, 'index.html') }, [WORKDIR], [DRAFT]);
      assert.ok(reason, name);
      assert.equal(reason, `file_path is outside the write roots; this step writes only inside ${DRAFT}`);
    }
  });

  it('a write into a read root outside the write roots is refused', () => {
    assert.ok(deniedToolCall(CWD, 'Edit', { file_path: join(WORKDIR, 'context.md') }, [WORKDIR], [DRAFT]));
  });

  it('the read tools reach cwd, the read roots and the write roots', () => {
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: join(CWD, 'a.ts') }, [], [DRAFT]), undefined);
    assert.equal(deniedToolCall(CWD, 'Read', { file_path: join(DRAFT, 'spec.md') }, [], [DRAFT]), undefined);
    assert.equal(deniedToolCall(CWD, 'Grep', { pattern: 'x', path: CLONE }, [CLONE], [DRAFT]), undefined);
    const reason = deniedToolCall(CWD, 'Read', { file_path: OUTSIDE }, [CLONE], [DRAFT]);
    assert.ok(reason?.includes(DRAFT), reason);
  });
});

describe('deniedToolCall — a Glob pattern with .. is refused (spec §9)', () => {
  it('a pattern starting with, containing or ending in a .. segment, with or without read roots', () => {
    for (const pattern of ['../**/*', 'src/../../**/*.ts', '**/..', '..\\*.md', `${CLONE}/../**/*`]) {
      assert.ok(deniedToolCall(CWD, 'Glob', { pattern }), pattern);
      assert.ok(deniedToolCall(CWD, 'Glob', { pattern }, [CLONE, resolve('/')]), `${pattern} with roots`);
    }
  });

  it('a name merely containing two dots is not a .. segment', () => {
    assert.equal(deniedToolCall(CWD, 'Glob', { pattern: '**/*..bak' }), undefined);
    assert.equal(deniedToolCall(CWD, 'Glob', { pattern: 'a..b/*.ts' }), undefined);
  });

  it('a relative pattern without .. is allowed', () => {
    assert.equal(deniedToolCall(CWD, 'Glob', { pattern: '**/*.html' }), undefined);
  });
});

describe('createGuardHook — the PreToolUse hook applies the read-root rules (spec §9)', () => {
  const call = (hook: HookCallback, tool_name: string, tool_input: unknown): Promise<HookJSONOutput> =>
    hook(
      { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't1', session_id: 's', transcript_path: 'x', cwd: CWD } as HookInput,
      't1',
      { signal: new AbortController().signal },
    );
  const decision = (output: HookJSONOutput): string | undefined =>
    (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;

  it('allows a read in a read root and denies a write there', async () => {
    const hook = createGuardHook(CWD, [CLONE]);
    assert.deepEqual(await call(hook, 'Read', { file_path: join(CLONE, 'a.ts') }), {});
    assert.equal(decision(await call(hook, 'Write', { file_path: join(CLONE, 'a.ts'), content: '' })), 'deny');
    assert.equal(decision(await call(hook, 'Glob', { pattern: '../*' })), 'deny');
  });

  it('without read roots a read outside cwd is denied', async () => {
    assert.equal(decision(await call(createGuardHook(CWD), 'Read', { file_path: join(CLONE, 'a.ts') })), 'deny');
  });
});

describe('deniedGitWrite (FAC-24)', () => {
  it('refuses every git subcommand outside the read list, also in chained forms', () => {
    for (const command of [
      'git commit -m x',
      'git commit -am x',
      'git checkout other',
      'git switch other',
      'git reset --hard',
      'git branch x',
      'git stash',
      'git merge main',
      'git rebase main',
      'git add .',
      'git push',
      'git -C .. log',
      'git -c core.pager=x log',
      'git --git-dir=/x log',
      'git status && git commit -am x',
      'git status; git reset --hard',
      'git log | git checkout x',
      'echo $(git branch -D x)',
      'ls && git tag v1',
    ]) {
      assert.notEqual(deniedGitWrite(command), undefined, command);
    }
  });

  it('allows the read-only commands and commands that are not git', () => {
    for (const command of [
      'git status',
      'git diff',
      'git diff origin/main --stat',
      'git log -3',
      'git show HEAD',
      'git blame src/a.ts',
      'git status && git diff',
      'cat .git/config',
      'ls src/git/',
      'npm test',
      'grep -rn "git" src',
    ]) {
      assert.equal(deniedGitWrite(command), undefined, command);
    }
  });

  it('applies in deniedToolCall and the guard hook only with gitReadOnly; the other refusals stay', async () => {
    const readOnly = { gitReadOnly: true };
    assert.equal(deniedToolCall(CWD, 'Bash', { command: 'git commit -am x' }), undefined);
    assert.notEqual(deniedToolCall(CWD, 'Bash', { command: 'git commit -am x' }, [], [], readOnly), undefined);
    assert.equal(deniedToolCall(CWD, 'Bash', { command: 'git log -3' }, [], [], readOnly), undefined);
    assert.notEqual(deniedToolCall(CWD, 'Bash', { command: 'gh pr list' }, [], [], readOnly), undefined);
    assert.notEqual(deniedToolCall(CWD, 'Bash', { command: 'git push origin x' }, [], [], readOnly), undefined);
    const call = (hook: HookCallback, command: string): Promise<HookJSONOutput> =>
      hook(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 't1', session_id: 's', transcript_path: 'x', cwd: CWD } as HookInput,
        't1',
        { signal: new AbortController().signal },
      );
    const decision = (output: HookJSONOutput): string | undefined =>
      (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
    assert.equal(decision(await call(createGuardHook(CWD, [], [], readOnly), 'git checkout other')), 'deny');
    assert.deepEqual(await call(createGuardHook(CWD, [], [], readOnly), 'git status'), {});
    assert.deepEqual(await call(createGuardHook(CWD), 'git checkout other'), {});
  });
});

// ---- the runner ----

type QueryArgs = { prompt: unknown; options?: Options };

interface FakeQuery {
  query: NonNullable<SdkAgentRunnerOptions['query']>;
  calls: QueryArgs[];
}

/** A fake SDK `query` that records its arguments and ends every run with a valid output. */
function fakeQuery(): FakeQuery {
  const calls: QueryArgs[] = [];
  const query = (async function* (args: QueryArgs) {
    calls.push(args);
    yield { type: 'result', subtype: 'success', structured_output: { ok: true }, total_cost_usd: 0, modelUsage: {} };
  }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
  return { query, calls };
}

/**
 * An extra tool with a `{ file }` input, like the sketch step's `preview`. The cast: `SdkTool`
 * (`SdkMcpToolDefinition<any>`) does not accept a `tool()` result whose schema has a required
 * field — the handler's `args` type is contravariant (reported to the implementer).
 */
function extraTool(name: string): SdkTool {
  return tool(name, `the ${name} tool`, { file: z.string() }, async () => ({ content: [{ type: 'text' as const, text: 'done' }] })) as unknown as SdkTool;
}

let dir: string;

before(async () => {
  dir = await makeTmpDir('runner');
});

after(async () => {
  await removeTmpDir(dir);
});

function request(overrides: Partial<AgentRequest<{ ok: boolean }>>): AgentRequest<{ ok: boolean }> {
  return {
    step: 'sketch',
    system: 'system',
    prompt: 'prompt',
    access: 'files',
    cwd: dir,
    schema: z.object({ ok: z.boolean() }),
    model: 'claude-sonnet-5-5',
    transcriptPath: join(dir, 'transcripts', `${Math.random().toString(36).slice(2)}.jsonl`),
    ...overrides,
  };
}

/** Runs one request on a fresh runner; returns the result and the options the SDK was given (if called). */
async function runWith(overrides: Partial<AgentRequest<{ ok: boolean }>>) {
  const fake = fakeQuery();
  const result = await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {} }).run(request(overrides));
  return { result, calls: fake.calls, options: fake.calls[0]?.options };
}

/** The names registered on the factory MCP server (the MCP SDK's `McpServer` keeps them in `_registeredTools`). */
function registeredTools(options: Options | undefined): string[] {
  const server = options?.mcpServers?.[FACTORY_SERVER] as { type?: string; instance?: { _registeredTools?: Record<string, unknown> } } | undefined;
  assert.equal(server?.type, 'sdk');
  const tools = server?.instance?._registeredTools;
  assert.ok(tools, 'the factory server exposes no tool registry');
  return Object.keys(tools);
}

describe('SDK runner — files access (spec §9)', () => {
  it('offers Read, Glob, Grep, Write, Edit and abort; no Bash', async () => {
    const { result, options } = await runWith({});
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    assert.deepEqual(options?.tools, ['Read', 'Glob', 'Grep', 'Write', 'Edit']);
    assert.deepEqual(options?.allowedTools, ['Read', 'Glob', 'Grep', 'Write', 'Edit', ABORT_TOOL]);
    assert.equal(options?.cwd, dir);
    assert.ok(options?.hooks?.PreToolUse, 'the guard hook is installed');
  });

  it('files access without a working directory is an error before any SDK call', async () => {
    const { result, calls } = await runWith({ cwd: undefined });
    assert.equal(result.kind, 'error');
    assert.match((result as { message: string }).message, /files access needs a working directory/);
    assert.equal(calls.length, 0);
  });
});

describe('SDK runner — read roots (spec §9)', () => {
  it('are resolved against cwd and passed to the SDK as additionalDirectories', async () => {
    const { options } = await runWith({ readRoots: ['../clone', CLONE] });
    assert.deepEqual(options?.additionalDirectories, [resolve(dir, '../clone'), CLONE]);
  });

  it('none given: no additionalDirectories', async () => {
    assert.equal((await runWith({})).options?.additionalDirectories, undefined);
    assert.equal((await runWith({ readRoots: [] })).options?.additionalDirectories, undefined);
  });

  it('the installed guard lets the read tools into a read root and keeps writes in cwd', async () => {
    const { options } = await runWith({ readRoots: ['../clone'] });
    const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
    assert.ok(hook);
    const run = (tool_name: string, tool_input: unknown) =>
      hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: 'x', cwd: dir } as HookInput, 't', {
        signal: new AbortController().signal,
      });
    const inRoot = join(resolve(dir, '../clone'), 'src', 'app.tsx');
    assert.deepEqual(await run('Read', { file_path: inRoot }), {});
    assert.deepEqual(await run('Write', { file_path: join(dir, '1.html'), content: '' }), {});
    const denied = (await run('Write', { file_path: inRoot, content: '' })) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  });
});

describe('SDK runner — prompt cache lifetime (EVAL_SPEC.md A1b)', () => {
  it('every call carries settings.promptCacheTtl: 5m by default', async () => {
    assert.deepEqual((await runWith({})).options?.settings, { promptCacheTtl: '5m' });
  });

  it('the runner option cacheTtl sets it', async () => {
    const fake = fakeQuery();
    const runner = createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {}, cacheTtl: '1h' });
    await runner.run(request({}));
    assert.deepEqual(fake.calls[0]?.options?.settings, { promptCacheTtl: '1h' });
  });
});

describe('SDK runner — maxTurns (FAC-14)', () => {
  it('passes maxTurns to the SDK options only when set', async () => {
    assert.equal((await runWith({ maxTurns: 30 })).options?.maxTurns, 30);
    assert.equal((await runWith({})).options?.maxTurns, undefined);
  });

  it('maps an error_max_turns result to an error', async () => {
    const query = (async function* () {
      yield { type: 'result', subtype: 'error_max_turns', total_cost_usd: 0, modelUsage: {} };
    }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
    const result = await createSdkAgentRunner({ stepTimeoutMs: 60_000, query, env: {} }).run(request({ maxTurns: 1 }));
    assert.deepEqual(result, { kind: 'error', message: 'agent run ended with error_max_turns' });
  });
});

describe('SDK runner — remote MCP servers (spec §9.1)', () => {
  const paper = { name: 'paper', url: 'https://mcp.paper.design', steps: ['sketch' as const] };

  async function runRemote(step: string) {
    const fake = fakeQuery();
    await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {}, mcp: [paper] }).run(request({ step }));
    return fake.calls[0]?.options;
  }

  it('a listed step gets the server over HTTP, all its tools allowed', async () => {
    const options = await runRemote('sketch');
    assert.deepEqual(options?.mcpServers?.paper, { type: 'http', url: 'https://mcp.paper.design' });
    assert.ok(options?.mcpServers?.[FACTORY_SERVER], 'the factory server stays');
    assert.ok(options?.allowedTools?.includes(mcpServerRule('paper')));
    assert.equal(mcpServerRule('paper'), 'mcp__paper');
  });

  it('a step not listed gets neither the server nor its rule', async () => {
    const options = await runRemote('implement');
    assert.deepEqual(Object.keys(options?.mcpServers ?? {}), [FACTORY_SERVER]);
    assert.ok(!options?.allowedTools?.includes(mcpServerRule('paper')));
  });

  it('without mcp the options are as before', async () => {
    const { options } = await runWith({});
    assert.deepEqual(Object.keys(options?.mcpServers ?? {}), [FACTORY_SERVER]);
    assert.deepEqual(options?.allowedTools, ['Read', 'Glob', 'Grep', 'Write', 'Edit', ABORT_TOOL]);
  });
});

describe('SDK runner — write roots (EVAL_SPEC.md A6b)', () => {
  it('are resolved against cwd and passed to the SDK as additionalDirectories after the read roots', async () => {
    const { options } = await runWith({ readRoots: [CLONE], writeRoots: ['../draft'] });
    assert.deepEqual(options?.additionalDirectories, [CLONE, resolve(dir, '../draft')]);
  });

  it('the installed guard keeps the write tools in the write roots', async () => {
    const { options } = await runWith({ writeRoots: ['../draft'] });
    const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
    assert.ok(hook);
    const run = async (tool_name: string, tool_input: unknown): Promise<string | undefined> => {
      const out = (await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: 'x', cwd: dir } as HookInput, 't', {
        signal: new AbortController().signal,
      })) as { hookSpecificOutput?: { permissionDecision?: string } };
      return out.hookSpecificOutput?.permissionDecision;
    };
    assert.equal(await run('Write', { file_path: join(resolve(dir, '../draft'), 'spec.md'), content: '' }), undefined);
    assert.equal(await run('Write', { file_path: join(dir, '1.html'), content: '' }), 'deny');
    assert.equal(await run('Read', { file_path: join(resolve(dir, '../draft'), 'spec.md') }), undefined);
  });
});

describe('SDK runner — extra tools (spec §9)', () => {
  it('are registered on the factory server next to abort and allowed', async () => {
    const { result, options } = await runWith({ tools: [extraTool('preview'), extraTool('measure')] });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    assert.deepEqual(registeredTools(options).sort(), ['abort', 'measure', 'preview']);
    assert.ok(options?.allowedTools?.includes(factoryToolName('preview')));
    assert.ok(options?.allowedTools?.includes(factoryToolName('measure')));
    assert.ok(options?.allowedTools?.includes(ABORT_TOOL));
  });

  it('without extra tools only abort is registered', async () => {
    assert.deepEqual(registeredTools((await runWith({})).options), ['abort']);
  });

  it('an extra tool named abort is an error before any SDK call', async () => {
    const { result, calls } = await runWith({ tools: [extraTool('abort')] });
    assert.deepEqual(result, { kind: 'error', message: 'agent step sketch: extra tool name abort is taken' });
    assert.equal(calls.length, 0);
  });

  it('two extra tools with one name are an error before any SDK call', async () => {
    const { result, calls } = await runWith({ tools: [extraTool('preview'), extraTool('other'), extraTool('preview')] });
    assert.deepEqual(result, { kind: 'error', message: 'agent step sketch: extra tool name preview is taken' });
    assert.equal(calls.length, 0);
  });

  it('extra tools work with no-access steps too', async () => {
    const { result, options } = await runWith({ access: 'none', cwd: undefined, tools: [extraTool('preview')] });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    assert.deepEqual(options?.tools, []);
    assert.deepEqual(options?.allowedTools, [factoryToolName('preview'), ABORT_TOOL]);
  });
});

// ---- sessions, activity and usage detail (EVAL_SPEC.md A2) ----

/** A fake SDK `query` whose n-th call streams the n-th message list; it records its arguments. */
function streamingQuery(...streams: unknown[][]): FakeQuery {
  const calls: QueryArgs[] = [];
  const query = (async function* (args: QueryArgs) {
    calls.push(args);
    for (const message of streams.shift() ?? []) yield message;
  }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
  return { query, calls };
}

const SESSION = '0f8b3c1e-5a7d-4b2e-9c6f-1d2e3f4a5b6c';

const toolUse = (id: string, blocks: { name: string; input: Record<string, unknown> }[], session = SESSION) => ({
  type: 'assistant',
  session_id: session,
  message: {
    id,
    content: blocks.map((b, i) => ({ type: 'tool_use', id: `${id}-${i}`, name: b.name, input: b.input })),
    usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 5 },
  },
});

/** A success result; `session` null: the message carries no session id. */
const success = (structured_output: unknown, session: string | null = SESSION) => ({
  type: 'result',
  subtype: 'success',
  ...(session !== null ? { session_id: session } : {}),
  structured_output,
  total_cost_usd: 0.1,
  modelUsage: { m: { inputTokens: 40, cacheReadInputTokens: 600, cacheCreationInputTokens: 70, outputTokens: 9 } },
});

async function runSession(streams: unknown[][], overrides: Partial<AgentRequest<{ ok: boolean }>>) {
  const fake = streamingQuery(...streams);
  const usages: AgentUsage[] = [];
  const result = await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {} }).run(
    request({ onAttempt: (usage) => usages.push(usage), ...overrides }),
  );
  return { result, calls: fake.calls, usages };
}

describe('SDK runner — sessions (EVAL_SPEC.md A2)', () => {
  it('no session: persistSession false, no sessionId and no resume', async () => {
    const { options } = await runWith({});
    assert.equal(options?.persistSession, false);
    assert.equal(options?.sessionId, undefined);
    assert.equal(options?.resume, undefined);
  });

  it('session resume false: sessionId set, persistSession true, the system prompt passed', async () => {
    const { calls } = await runSession([[success({ ok: true })]], { session: { id: SESSION, resume: false } });
    const options = calls[0]?.options;
    assert.equal(options?.persistSession, true);
    assert.equal(options?.sessionId, SESSION);
    assert.equal(options?.resume, undefined);
    assert.equal(options?.systemPrompt, 'system');
  });

  it('session resume true: resume set, persistSession true, the system prompt passed', async () => {
    const { calls, usages } = await runSession([[success({ ok: true })]], { session: { id: SESSION, resume: true } });
    const options = calls[0]?.options;
    assert.equal(options?.persistSession, true);
    assert.equal(options?.resume, SESSION);
    assert.equal(options?.sessionId, undefined);
    assert.equal(options?.systemPrompt, 'system');
    assert.equal(usages[0]?.resumed, true);
  });

  it('a schema retry resumes the reported session with only the retry text', async () => {
    const { result, calls, usages } = await runSession([[success({ nonsense: 1 })], [success({ ok: true })]], {
      session: { id: SESSION, resume: false },
    });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.options?.resume, SESSION);
    assert.equal(calls[1]?.options?.sessionId, undefined);
    assert.equal(calls[1]?.options?.persistSession, true);
    const prompt = String(calls[1]?.prompt);
    assert.match(prompt, /^Your output was rejected because it did not match the required schema:\n[\s\S]+\nReturn an output that matches the schema\.$/);
    assert.ok(!prompt.includes('prompt\n'), prompt);
    assert.deepEqual(usages.map((u) => u.resumed), [false, true]);
  });

  it('a retry after an attempt that reported no session id runs as a new unnamed session with the full prompt', async () => {
    const { result, calls } = await runSession([[success({ nonsense: 1 }, null)], [success({ ok: true }, null)]], {
      session: { id: SESSION, resume: false },
    });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    const options = calls[1]?.options;
    assert.equal(options?.persistSession, false);
    assert.equal(options?.resume, undefined);
    assert.equal(options?.sessionId, undefined);
    assert.match(String(calls[1]?.prompt), /^prompt\n\nA previous answer to this request was rejected/);
  });

  it('a retry without a session keeps the full prompt', async () => {
    const { calls } = await runSession([[success({ nonsense: 1 })], [success({ ok: true })]], {});
    assert.equal(calls[1]?.options?.persistSession, false);
    assert.equal(calls[1]?.options?.resume, undefined);
    assert.match(String(calls[1]?.prompt), /^prompt\n\nA previous answer/);
  });
});

describe('SDK runner — session id, activity and usage detail (EVAL_SPEC.md A2)', () => {
  it('returns the reported session id and the tool activity of all attempts', async () => {
    const first = [
      toolUse('a', [{ name: 'Read', input: { file_path: 'src/a.ts' } }, { name: 'Grep', input: { pattern: 'foo', path: 'src' } }]),
      toolUse('b', [{ name: 'Read', input: { file_path: 'src/a.ts' } }, { name: 'Glob', input: { pattern: '**/*.ts' } }, { name: 'Bash', input: { command: 'ls' } }]),
      success({ nonsense: 1 }),
    ];
    const second = [toolUse('c', [{ name: 'Read', input: { file_path: 'src/b.ts' } }]), success({ ok: true })];
    const { result, usages } = await runSession([first, second], { session: { id: SESSION, resume: false } });
    assert.ok(result.kind === 'ok', JSON.stringify(result));
    assert.equal(result.sessionId, SESSION);
    assert.deepEqual(result.activity, {
      tools: { Read: 3, Grep: 1, Glob: 1, Bash: 1 },
      reads: ['src/a.ts', 'src/a.ts', 'src/b.ts'],
      searches: ['Grep foo in src', 'Glob **/*.ts'],
    });
    assert.deepEqual(usages.map((u) => [u.toolCalls, u.readCalls]), [[5, 2], [1, 1]]);
  });

  it('a call without session still reports the SDK session id; no tool use is an empty activity', async () => {
    const { result } = await runSession([[success({ ok: true }, 'other-id')]], {});
    assert.ok(result.kind === 'ok');
    assert.equal(result.sessionId, 'other-id');
    assert.deepEqual(result.activity, { tools: {}, reads: [], searches: [] });
  });

  it('malformed messages add no activity and do not throw', async () => {
    const odd = [{ type: 'assistant', message: { id: 'x', content: 'text', usage: { input_tokens: 1, output_tokens: 1 } } }, { type: 'assistant' }];
    const { result } = await runSession([[...odd, success({ ok: true })]], {});
    assert.ok(result.kind === 'ok', JSON.stringify(result));
    assert.deepEqual(result.activity, { tools: {}, reads: [], searches: [] });
  });

  it('onAttempt gets the input breakdown from the result message; tokensIn is its sum', async () => {
    const { usages } = await runSession([[toolUse('a', []), success({ ok: true })]], {});
    const usage = usages[0]!;
    assert.deepEqual([usage.uncachedIn, usage.cacheReadIn, usage.cacheWriteIn, usage.tokensIn, usage.tokensOut], [40, 600, 70, 710, 9]);
    assert.equal(usage.resumed, false);
  });

  it('without a result message the breakdown comes from the assistant messages', async () => {
    const stream = [toolUse('a', []), toolUse('a', []), toolUse('b', [])];
    const { usages } = await runSession([stream], {});
    const usage = usages[0]!;
    assert.deepEqual([usage.uncachedIn, usage.cacheReadIn, usage.cacheWriteIn, usage.tokensIn, usage.tokensOut], [20, 400, 60, 480, 10]);
    assert.equal(usage.costUsd, null);
  });
});

// ---- reader agents (SURVEY_SPEC.md §2) ----

describe('SDK runner — reader agents (SURVEY_SPEC.md §2.2)', () => {
  const hookOf = (options: Options | undefined): HookCallback => {
    const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
    assert.ok(hook, 'the guard hook is installed');
    return hook;
  };
  const fire = (hook: HookCallback, tool_name: string, tool_input: unknown, extra: Record<string, unknown> = {}) =>
    hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: 'x', cwd: dir, ...extra } as HookInput, 't', {
      signal: new AbortController().signal,
    }) as Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } }>;

  it('with readers: the Agent tool is offered and allowed, and agents.reader carries the read tools, the model and the reader prompt', async () => {
    const { result, options } = await runWith({ access: 'read', readers: { model: 'claude-haiku-5-5' } });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    assert.deepEqual(options?.tools, ['Read', 'Glob', 'Grep', 'Agent']);
    assert.deepEqual(options?.allowedTools, ['Read', 'Glob', 'Grep', 'Agent', ABORT_TOOL]);
    const reader = options?.agents?.[READER_AGENT];
    assert.ok(reader);
    assert.deepEqual(reader.tools, ['Read', 'Glob', 'Grep']);
    assert.equal(reader.model, 'claude-haiku-5-5');
    assert.match(reader.prompt, /read-only code reader/);
    assert.match(reader.prompt, /path:line/);
    assert.ok(reader.description.length > 0 && !reader.description.includes('\n'));
  });

  it('without readers: no Agent tool and no agents option', async () => {
    const { options } = await runWith({ access: 'read' });
    assert.deepEqual(options?.tools, ['Read', 'Glob', 'Grep']);
    assert.ok(!options?.allowedTools?.includes('Agent'));
    assert.equal(options?.agents, undefined);
  });

  it('readers without a working directory are an error before any SDK call', async () => {
    const { result, calls } = await runWith({ access: 'none', cwd: undefined, readers: { model: 'haiku' } });
    assert.deepEqual(result, { kind: 'error', message: 'agent step sketch: reader agents need a working directory' });
    assert.equal(calls.length, 0);
  });

  it('the hook runs a reader in the foreground: run_in_background false, no model, isolation or name', async () => {
    const hook = hookOf((await runWith({ access: 'read', readers: { model: 'haiku' } })).options);
    const out = await fire(hook, 'Agent', { subagent_type: 'reader', description: 'd', prompt: 'q', run_in_background: true, model: 'opus', isolation: 'worktree', name: 'r1' });
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'allow');
    assert.deepEqual(out.hookSpecificOutput?.updatedInput, { subagent_type: 'reader', description: 'd', prompt: 'q', run_in_background: false });
  });

  it('the hook refuses another agent type, naming the reader agent', async () => {
    const hook = hookOf((await runWith({ access: 'read', readers: { model: 'haiku' } })).options);
    for (const input of [{ subagent_type: 'general-purpose', prompt: 'q' }, { prompt: 'q' }]) {
      const out = await fire(hook, 'Agent', input);
      assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /`reader`/);
    }
  });

  it("a reader's Read outside cwd and the read roots is refused; inside a read root it is allowed", async () => {
    const hook = hookOf((await runWith({ access: 'read', readRoots: [CLONE], readers: { model: 'haiku' } })).options);
    const reader = { agent_id: 'a1', agent_type: 'reader' };
    assert.equal((await fire(hook, 'Read', { file_path: OUTSIDE }, reader)).hookSpecificOutput?.permissionDecision, 'deny');
    assert.deepEqual(await fire(hook, 'Read', { file_path: join(CLONE, 'src', 'a.ts') }, reader), {});
  });

  it('agentToolDecision: the decision for an Agent input', () => {
    assert.ok('deny' in agentToolDecision({ subagent_type: 'Explore' }));
    assert.ok('deny' in agentToolDecision(null));
    assert.deepEqual(agentToolDecision({ subagent_type: 'reader', prompt: 'q' }), { input: { subagent_type: 'reader', prompt: 'q', run_in_background: false } });
  });
});

describe('SDK runner — reader accounting (SURVEY_SPEC.md §2.3)', () => {
  const assistant = (id: string, parent: string | null, usage: [number, number, number, number], blocks: { name: string; input: Record<string, unknown> }[] = []) => ({
    type: 'assistant',
    session_id: SESSION,
    parent_tool_use_id: parent,
    message: {
      id,
      content: blocks.map((b, i) => ({ type: 'tool_use', id: `${id}-${i}`, name: b.name, input: b.input })),
      usage: { input_tokens: usage[0], cache_read_input_tokens: usage[1], cache_creation_input_tokens: usage[2], output_tokens: usage[3] },
    },
  });
  const result = (modelUsage: Record<string, unknown>) => ({
    type: 'result',
    subtype: 'success',
    session_id: SESSION,
    structured_output: { ok: true },
    total_cost_usd: 0.5,
    modelUsage,
  });

  it('start and end tokens are the main agent’s; readerCalls and readerCostUsd come from the Agent calls and the other models', async () => {
    const stream = [
      assistant('m1', null, [10, 1000, 0, 5], [{ name: 'Agent', input: { subagent_type: 'reader', prompt: 'q1' } }, { name: 'Agent', input: { subagent_type: 'reader', prompt: 'q2' } }]),
      assistant('r1', 'm1-0', [5, 0, 9000, 50], [{ name: 'Read', input: { file_path: 'src/a.ts' } }]),
      assistant('r2', 'm1-1', [5, 0, 7000, 60]),
      assistant('m2', null, [20, 2000, 100, 30]),
      result({
        'claude-opus-5-5': { inputTokens: 30, cacheReadInputTokens: 3000, cacheCreationInputTokens: 100, outputTokens: 35, costUSD: 0.4 },
        'claude-haiku-5-5': { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 16000, outputTokens: 110, costUSD: 0.1 },
      }),
    ];
    const { result: res, usages } = await runSession([stream], { access: 'read', model: 'opus', readers: { model: 'haiku' } });
    assert.ok(res.kind === 'ok', JSON.stringify(res));
    const usage = usages[0]!;
    assert.equal(usage.startTokens, 1010);
    assert.equal(usage.endTokens, 2150);
    // Token totals are every model's, as the result reports them.
    assert.equal(usage.tokensIn, 30 + 3000 + 100 + 10 + 16000);
    assert.equal(usage.tokensOut, 145);
    assert.equal(usage.readerCalls, 2);
    assert.equal(usage.toolCalls, 2);
    assert.equal(usage.readCalls, 0);
    assert.ok(Math.abs((usage.readerCostUsd ?? -1) - 0.1) < 1e-9);
    assert.equal(usage.costUsd, 0.5);
    assert.deepEqual(res.activity.delegated, { reads: ['src/a.ts'], searches: [] });
    assert.deepEqual(res.activity.tools, { Agent: 2 });
  });

  it('readerCostUsd is null without modelUsage, 0 with only the request model', async () => {
    const none = await runSession([[assistant('m1', null, [1, 1, 1, 1]), result({})]], {});
    assert.equal(none.usages[0]!.readerCostUsd, null);
    assert.equal(none.usages[0]!.readerCalls, 0);
    const own = await runSession([[result({ 'claude-sonnet-5-5': { inputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 1, costUSD: 0.2 } })]], {});
    assert.equal(own.usages[0]!.readerCostUsd, 0);
  });

  it('isModel and readerCost: an alias matches its full model id', () => {
    assert.ok(isModel('claude-opus-5-5', 'opus'));
    assert.ok(isModel('claude-haiku-5-5', 'claude-haiku-5-5'));
    assert.ok(!isModel('claude-haiku-5-5', 'opus'));
    assert.equal(readerCost(undefined, 'opus'), null);
    assert.equal(readerCost({ 'claude-opus-5-5': { costUSD: 1 }, 'claude-haiku-5-5': { costUSD: 0.25 } }, 'opus'), 0.25);
  });
});

describe('SDK runner — per-workflow MCP servers (FAC-37)', () => {
  const paper = { name: 'paper', url: 'https://mcp.paper.design', steps: [] as never[] };
  const workflowMcp = { solution: ['paper'], 'one-shot': ['paper'] };

  async function run(overrides: Partial<AgentRequest<{ ok: boolean }>>, withMap = true) {
    const fake = fakeQuery();
    await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {}, mcp: [paper], ...(withMap ? { workflowMcp } : {}) }).run(request(overrides));
    return fake.calls[0]?.options;
  }

  it('a call of an enabled workflow gets the server and its rule', async () => {
    const options = await run({ workflow: 'solution' });
    assert.deepEqual(options?.mcpServers?.paper, { type: 'http', url: 'https://mcp.paper.design' });
    assert.ok(options?.mcpServers?.[FACTORY_SERVER]);
    assert.ok(options?.allowedTools?.includes(mcpServerRule('paper')));
  });

  it('a call with no workflow, or a runner with no setting, gets none', async () => {
    for (const options of [await run({}), await run({ workflow: 'solution' }, false)]) {
      assert.deepEqual(Object.keys(options?.mcpServers ?? {}), [FACTORY_SERVER]);
      assert.deepEqual(options?.allowedTools, ['Read', 'Glob', 'Grep', 'Write', 'Edit', ABORT_TOOL]);
    }
  });

  it('workflows resolve independently', async () => {
    for (const [workflow, has] of [['solution', true], ['one-shot', true], ['investigate', false]] as const) {
      const options = await run({ workflow });
      assert.equal(options?.mcpServers?.paper !== undefined, has, workflow);
    }
  });

  it('a step-based server is still given once when the workflow also enables it', async () => {
    const fake = fakeQuery();
    await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: {}, mcp: [{ ...paper, steps: ['sketch'] }], workflowMcp }).run(request({ workflow: 'solution' }));
    assert.equal(fake.calls[0]?.options?.allowedTools?.filter((t) => t === 'mcp__paper').length, 1);
  });
});

describe('SDK runner — abort followed by a structured output (FAC-45)', () => {
  type Handler = (args: { reason: string }) => Promise<{ content: { text: string }[] }>;
  const abortHandler = (options: Options | undefined): Handler => {
    const server = options?.mcpServers?.[FACTORY_SERVER] as { instance?: { _registeredTools?: Record<string, { handler: Handler }> } } | undefined;
    const registered = server?.instance?._registeredTools?.['abort'];
    assert.ok(registered, 'abort is registered');
    return registered.handler;
  };
  const runAbortThen = async (structured: unknown) => {
    let reply = '';
    const query = (async function* (args: QueryArgs) {
      reply = (await abortHandler(args.options)({ reason: 'oops' })).content[0]!.text;
      yield { type: 'result', subtype: 'success', structured_output: structured, total_cost_usd: 0, modelUsage: {} };
    }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
    const result = await createSdkAgentRunner({ stepTimeoutMs: 60_000, query, env: {} }).run(request({}));
    return { result, reply };
  };

  it('a valid structured output after abort wins', async () => {
    const { result } = await runAbortThen({ ok: true });
    assert.equal(result.kind, 'ok', JSON.stringify(result));
    if (result.kind === 'ok') assert.deepEqual(result.output, { ok: true });
  });

  it('abort without structured output is still an abort', async () => {
    const { result } = await runAbortThen(undefined);
    assert.equal(result.kind, 'abort');
    if (result.kind === 'abort') assert.equal(result.reason, 'oops');
  });

  it('the abort reply says stop and that StructuredOutput replaces the abort', async () => {
    const { reply } = await runAbortThen(undefined);
    assert.match(reply, /Stop now/);
    assert.match(reply, /StructuredOutput/);
    assert.match(reply, /replaces the abort/);
  });
});

describe('SDK runner — escalate (FAC-57)', () => {
  type Handler = (args: { message: string }) => Promise<{ content: { text: string }[] }>;
  const handlerOf = (options: Options | undefined): Handler => {
    const server = options?.mcpServers?.[FACTORY_SERVER] as { instance?: { _registeredTools?: Record<string, { handler: Handler }> } } | undefined;
    const registered = server?.instance?._registeredTools?.['escalate'];
    assert.ok(registered, 'escalate is registered');
    return registered.handler;
  };
  const reply: EscalationAnswer = { kind: 'reply', text: 'Use the other file.' };

  /** A query that calls `escalate` once, then yields `structured`. */
  function escalating(structured: unknown, seen: { reply?: string; aborted?: boolean } = {}) {
    return (async function* (args: QueryArgs) {
      seen.reply = (await handlerOf(args.options)({ message: 'stuck' })).content[0]!.text;
      seen.aborted = args.options?.abortController?.signal.aborted;
      yield { type: 'result', subtype: 'success', structured_output: structured, total_cost_usd: 0, modelUsage: {} };
    }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
  }

  it('a request with escalate registers escalate and allows it, in place of abort; one without keeps abort', async () => {
    const withIt = await runWith({ escalate: async () => reply });
    assert.ok(registeredTools(withIt.options).includes('escalate'));
    assert.ok(!registeredTools(withIt.options).includes('abort'));
    assert.ok(withIt.options?.allowedTools?.includes(factoryToolName('escalate')));
    assert.ok(!withIt.options?.allowedTools?.includes(factoryToolName('abort')));
    const without = await runWith({});
    assert.ok(registeredTools(without.options).includes('abort'));
    assert.ok(!registeredTools(without.options).includes('escalate'));
  });

  it('the handler waits for the answer and returns its text to the agent', async () => {
    let release: (answer: EscalationAnswer) => void = () => undefined;
    const waiting = new Promise<EscalationAnswer>((resolve) => (release = resolve));
    const asked: string[] = [];
    const seen: { reply?: string } = {};
    const run = createSdkAgentRunner({ stepTimeoutMs: 60_000, query: escalating({ ok: true }, seen), env: {} }).run(
      request({ escalate: (message) => (asked.push(message), waiting) }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(asked, ['stuck']);
    assert.equal(seen.reply, undefined, 'the handler is still waiting');
    release(reply);
    const result = await run;
    assert.equal(result.kind, 'ok');
    assert.match(seen.reply ?? '', /The controller answered:\nUse the other file\.\nContinue the step with this\./);
  });

  it('an end answer stops the query and gives escalated with that result, without a schema retry', async () => {
    const seen: { aborted?: boolean } = {};
    const ending = { kind: 'abort', reason: 'controller aborted x' } as const;
    let queries = 0;
    const inner = escalating(undefined, seen);
    const query = ((args: QueryArgs) => (queries++, (inner as unknown as (a: QueryArgs) => unknown)(args))) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;
    const result = await createSdkAgentRunner({ stepTimeoutMs: 60_000, query, env: {} }).run(request({ escalate: async () => ({ kind: 'end', result: ending }) }));
    assert.deepEqual(result, { kind: 'escalated', result: ending });
    assert.equal(seen.aborted, true);
    assert.equal(queries, 1);
  });

  it('the step timer is paused while the escalation waits', async () => {
    const slow = async (): Promise<EscalationAnswer> => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return reply;
    };
    const result = await createSdkAgentRunner({ stepTimeoutMs: 80, query: escalating({ ok: true }), env: {} }).run(request({ escalate: slow }));
    assert.equal(result.kind, 'ok', JSON.stringify(result));
  });

  it('an extra tool named escalate is an error', async () => {
    const { result, calls } = await runWith({ tools: [extraTool('escalate')] });
    assert.equal(result.kind, 'error');
    assert.equal(calls.length, 0);
  });
});

describe('compact (FAC-47)', () => {
  const compactRequest = () => ({ sessionId: 'sess-1', model: 'sonnet', cwd: dir, system: 'system', transcriptPath: join(dir, 'compact', `${Math.random().toString(36).slice(2)}.jsonl`) });
  const queryOf = (messages: unknown[], calls: QueryArgs[] = []) =>
    (async function* (args: QueryArgs) {
      calls.push(args);
      for (const m of messages) yield m;
    }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>;

  it('resumes the session with /compact and is ok on a compact boundary', async () => {
    const calls: QueryArgs[] = [];
    const runner = createSdkAgentRunner({ stepTimeoutMs: 60_000, env: {}, query: queryOf([{ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 9 } }, { type: 'result', subtype: 'success' }], calls) });
    assert.deepEqual(await runner.compact?.(compactRequest()), { kind: 'ok' });
    assert.equal(calls[0]?.prompt, '/compact');
    assert.equal(calls[0]?.options?.resume, 'sess-1');
    assert.equal(calls[0]?.options?.persistSession, true);
  });

  it('is unavailable without a boundary, on an error result or on a throw', async () => {
    const none = createSdkAgentRunner({ stepTimeoutMs: 60_000, env: {}, query: queryOf([{ type: 'result', subtype: 'success' }]) });
    assert.equal((await none.compact?.(compactRequest()))?.kind, 'unavailable');
    const bad = createSdkAgentRunner({ stepTimeoutMs: 60_000, env: {}, query: queryOf([{ type: 'result', subtype: 'error_during_execution' }]) });
    assert.equal((await bad.compact?.(compactRequest()))?.kind, 'unavailable');
    const boom = createSdkAgentRunner({
      stepTimeoutMs: 60_000,
      env: {},
      query: (async function* () {
        throw new Error('no slash command');
      }) as unknown as NonNullable<SdkAgentRunnerOptions['query']>,
    });
    assert.equal((await boom.compact?.(compactRequest()))?.kind, 'unavailable');
  });
});

describe('shell guard for every step (FAC-62)', () => {
  it('refuses the GitHub CLI, push and remote without gitReadOnly', () => {
    for (const command of ['gh pr list', 'gh pr create --title x', 'git push origin x', 'git remote -v']) {
      assert.notEqual(deniedToolCall(CWD, 'Bash', { command }), undefined, command);
    }
  });

  it('the session guard refuses every shell merge route', async () => {
    const hook = createGuardHook(CWD, [CWD]);
    for (const command of [
      'gh pr merge 12',
      'gh pr merge 12 --auto',
      'gh api -X PUT repos/o/n/pulls/12/merge',
      "gh api graphql -f query='mutation{enablePullRequestAutoMerge(input:{pullRequestId:\"x\"}){clientMutationId}}'",
      'git push origin HEAD:main',
    ]) {
      const out = await hook(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 't1', session_id: 's', transcript_path: 'x', cwd: CWD } as HookInput,
        't1',
        { signal: new AbortController().signal },
      );
      assert.equal((out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny', command);
    }
  });

  it('the SDK env has no GitHub tokens or App variables, for a write step and a session', async () => {
    const base = { PATH: '/bin', GH_TOKEN: 't', GITHUB_TOKEN: 't', GITHUB_APP_ID: '1', GIT_CONFIG_COUNT: '1' };
    for (const step of ['implement', 'session'] as const) {
      const fake = fakeQuery();
      await createSdkAgentRunner({ stepTimeoutMs: 60_000, query: fake.query, env: base }).run(request({ step, access: 'write' }));
      const env = fake.calls[0]?.options?.env as Record<string, string | undefined> | undefined;
      assert.ok(env, step);
      for (const key of Object.keys(base).filter((k) => k !== 'PATH')) assert.equal(env[key], undefined, `${step} ${key}`);
    }
  });
});

describe('token budget (FAC-71)', () => {
  it('aborts the attempt once the assistant messages used more than the budget, and reports the session', async () => {
    // Each toolUse message is 245 tokens (10 + 200 + 30 in, 5 out); the same id counts once.
    const stream = [toolUse('a', []), toolUse('a', []), toolUse('b', []), toolUse('c', []), toolUse('d', []), success({ ok: true })];
    const { result, usages } = await runSession([stream], { tokenBudget: 500, session: { id: SESSION, resume: false } });
    assert.equal(result.kind, 'error');
    if (result.kind !== 'error') return;
    assert.equal(result.message, 'token budget of 500 exceeded (735 used)');
    assert.deepEqual(result.budget, { used: 735, limit: 500, sessionId: SESSION });
    assert.equal(usages.length, 1);
  });

  it('under the budget the call is ok', async () => {
    const { result } = await runSession([[toolUse('a', []), success({ ok: true })]], { tokenBudget: 500 });
    assert.equal(result.kind, 'ok');
  });

  it('without a budget nothing is limited', async () => {
    const { result } = await runSession([[toolUse('a', []), toolUse('b', []), toolUse('c', []), success({ ok: true })]], {});
    assert.equal(result.kind, 'ok');
  });
});
