import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { HookCallback, HookInput, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import {
  ABORT_TOOL,
  createGuardHook,
  createSdkAgentRunner,
  deniedToolCall,
  FACTORY_SERVER,
  factoryToolName,
  READ_TOOLS,
  toolsFor,
} from '../../src/agents/runner.js';
import type { SdkAgentRunnerOptions } from '../../src/agents/runner.js';
import type { AgentRequest, SdkTool } from '../../src/types.js';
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
