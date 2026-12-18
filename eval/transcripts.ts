import { readFile } from 'node:fs/promises';
import { AGENT_TOOL, bashReadPaths, SHELL_TOOLS } from '../src/agents/activity.js';
import { isModel } from '../src/agents/runner.js';

/**
 * Reader for agent transcripts: `<run dir>/agent-<step>.jsonl`, one Claude Agent SDK message as
 * JSON per line, appended by the agent runner. A transcript holds one or more **calls**: a call
 * starts at an SDK `system` `init` message (or at the start of the file) and ends at a `result`
 * message. The schema retry and a rewind within one run append further calls to the same file.
 * Reading never throws on content: malformed lines are skipped and counted.
 *
 * A call's tools, reads, searches, model and per-message usage are its main agent's: messages with a
 * `parent_tool_use_id` (a reader agent's, SURVEY_SPEC.md §2.3) are left out of them. The reader agents
 * a call started are counted in `readerCalls`; their cost is `readerCostUsd`.
 */

/** One file read: a `Read` tool use, or one file argument of a shell command that reads files (`bashReadPaths`). */
export interface TranscriptRead {
  /** The path as the agent passed it. */
  path: string;
  /** `Read`, or the shell tool (`Bash`, `PowerShell`). */
  via: string;
  /** Comparison key: slashes normalised, lower case, relative to the call's cwd when under it. */
  key: string;
  /** The tool_use id. */
  id: string;
  /** Character length of the tool result; 0 when no result was recorded. A shell command's result is split evenly over its files. */
  resultChars: number;
}

export interface CallUsage {
  /** uncachedIn + cacheReadIn + cacheWriteIn */
  tokensIn: number;
  tokensOut: number;
  uncachedIn: number;
  cacheReadIn: number;
  cacheWriteIn: number;
}

/** One model's usage in a call: an entry of the result message's `modelUsage`. */
export interface ModelUsage {
  model: string;
  uncachedIn: number;
  cacheReadIn: number;
  /** Cache writes with the 5-minute lifetime (`cacheCreationEphemeral5mInputTokens`). */
  cacheWrite5mIn: number;
  /** Cache writes with the 1-hour lifetime; all of `cacheCreationInputTokens` when the entry has no 5m/1h split. */
  cacheWrite1hIn: number;
  tokensOut: number;
  /** The SDK's `costUSD` for the model; null without one. */
  costUsd: number | null;
}

export interface TranscriptCall {
  /** 1-based position of the call in its file. */
  index: number;
  sessionId: string | null;
  cwd: string | null;
  /** True when the call ended with a `result` message. */
  complete: boolean;
  /** The result message's subtype, when there is one. */
  resultSubtype: string | null;
  /** tool_use blocks per tool name. */
  tools: Record<string, number>;
  toolCalls: number;
  /** `Read` calls plus shell commands that read at least one file (as the runner counts `readCalls`). */
  readCalls: number;
  reads: TranscriptRead[];
  /** `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`, in order. */
  searches: string[];
  /** Character length of each tool result, by tool_use id. */
  resultChars: Record<string, number>;
  usage: CallUsage;
  /** The result message's `total_cost_usd`; null without one. */
  costUsd: number | null;
  /** The result message's `duration_ms`; null without one. */
  durationMs: number | null;
  /** The model of the call: the init message's, else the first assistant message's; null when neither names one. */
  model: string | null;
  /** `cache_read_input_tokens` of the call's first model call (first assistant message with usage); 0 without one. */
  firstCacheReadIn: number;
  /** The result message's `modelUsage`, one entry per model; empty without a result. */
  models: ModelUsage[];
  /** Reader agents the main agent started: its `Agent` tool calls. */
  readerCalls: number;
  /**
   * The cost of the models other than the call's own in `modelUsage` (the reader agents'); 0 when
   * there is only the call's model, null without `modelUsage` or when the call's model is unknown and
   * there are several.
   */
  readerCostUsd: number | null;
}

export interface Transcript {
  calls: TranscriptCall[];
  /** Non-empty lines that were not a JSON object. */
  malformedLines: number;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Normalises a path for comparison: forward slashes, lower case, no trailing slash. */
export function normalisePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

/** The comparison key of a file path: normalised and made relative to `cwd` when under it. */
export function pathKey(path: string, cwd: string | null): string {
  const p = normalisePath(path);
  if (cwd !== null) {
    const base = normalisePath(cwd);
    if (base !== '' && p.startsWith(`${base}/`)) return p.slice(base.length + 1);
  }
  return p.replace(/^\.\//, '');
}

function resultLength(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const block of content) {
      if (isObject(block) && typeof block.text === 'string') n += block.text.length;
      else if (typeof block === 'string') n += block.length;
    }
    return n;
  }
  return 0;
}

interface Builder {
  call: TranscriptCall;
  seenToolUses: Set<string>;
  usageById: Map<string, { uncached: number; read: number; write: number; output: number }>;
  modelUsage: CallUsage | null;
  hasContent: boolean;
}

function newBuilder(index: number): Builder {
  return {
    call: {
      index,
      sessionId: null,
      cwd: null,
      complete: false,
      resultSubtype: null,
      tools: {},
      toolCalls: 0,
      reads: [],
      searches: [],
      resultChars: {},
      usage: { tokensIn: 0, tokensOut: 0, uncachedIn: 0, cacheReadIn: 0, cacheWriteIn: 0 },
      costUsd: null,
      durationMs: null,
      model: null,
      firstCacheReadIn: 0,
      readCalls: 0,
      models: [],
      readerCalls: 0,
      readerCostUsd: null,
    },
    seenToolUses: new Set(),
    usageById: new Map(),
    modelUsage: null,
    hasContent: false,
  };
}

/** The `modelUsage` entry of the call's own model: the only one, the one named `model`, or one matching it as an alias. */
function ownModel(models: readonly ModelUsage[], model: string | null): ModelUsage | undefined {
  if (models.length === 1) return models[0];
  if (model === null) return undefined;
  return models.find((m) => m.model === model) ?? models.find((m) => isModel(m.model, model) || isModel(model, m.model));
}

function finish(b: Builder): TranscriptCall {
  const call = b.call;
  call.readerCalls = call.tools[AGENT_TOOL] ?? 0;
  const own = ownModel(call.models, call.model);
  if (call.models.length > 0 && own !== undefined) {
    call.readerCostUsd = call.models.filter((m) => m !== own).reduce((sum, m) => sum + (m.costUsd ?? 0), 0);
  }
  if (call.models.length > 1 && own !== undefined && own.uncachedIn + own.cacheReadIn + own.cacheWrite5mIn + own.cacheWrite1hIn > 0) {
    // Several models: the reader agents' usage is not the main agent's context.
    const cacheWriteIn = own.cacheWrite5mIn + own.cacheWrite1hIn;
    call.usage = {
      tokensIn: own.uncachedIn + own.cacheReadIn + cacheWriteIn,
      tokensOut: own.tokensOut,
      uncachedIn: own.uncachedIn,
      cacheReadIn: own.cacheReadIn,
      cacheWriteIn,
    };
  } else if (b.modelUsage !== null && b.modelUsage.tokensIn > 0) {
    call.usage = b.modelUsage;
  } else {
    const u = { tokensIn: 0, tokensOut: 0, uncachedIn: 0, cacheReadIn: 0, cacheWriteIn: 0 };
    for (const m of b.usageById.values()) {
      u.uncachedIn += m.uncached;
      u.cacheReadIn += m.read;
      u.cacheWriteIn += m.write;
      u.tokensOut += m.output;
    }
    u.tokensIn = u.uncachedIn + u.cacheReadIn + u.cacheWriteIn;
    call.usage = u;
  }
  const perId = new Map<string, number>();
  for (const read of call.reads) perId.set(read.id, (perId.get(read.id) ?? 0) + 1);
  for (const read of call.reads) read.resultChars = Math.round((call.resultChars[read.id] ?? 0) / (perId.get(read.id) ?? 1));
  return call;
}

function observeAssistant(b: Builder, message: Json): void {
  const inner = message.message;
  if (!isObject(inner)) return;
  const id = str(inner.id);
  const usage = inner.usage;
  if (b.call.model === null) b.call.model = str(inner.model);
  if (id !== null && isObject(usage)) {
    const uncached = num(usage.input_tokens);
    const read = num(usage.cache_read_input_tokens);
    const write = num(usage.cache_creation_input_tokens);
    // A message the SDK made up itself (an API error) reports zero usage.
    if (uncached + read + write > 0) {
      if (b.usageById.size === 0) b.call.firstCacheReadIn = read;
      b.usageById.set(id, { uncached, read, write, output: num(usage.output_tokens) });
    }
  }
  if (!Array.isArray(inner.content)) return;
  for (const block of inner.content) {
    if (!isObject(block) || block.type !== 'tool_use') continue;
    const toolId = str(block.id) ?? `#${b.seenToolUses.size}`;
    if (b.seenToolUses.has(toolId)) continue;
    b.seenToolUses.add(toolId);
    const name = str(block.name) ?? '?';
    b.call.tools[name] = (b.call.tools[name] ?? 0) + 1;
    b.call.toolCalls += 1;
    const input = isObject(block.input) ? block.input : {};
    if (name === 'Read') {
      b.call.readCalls += 1;
      const path = str(input.file_path);
      if (path !== null) b.call.reads.push({ path, via: name, key: pathKey(path, b.call.cwd), id: toolId, resultChars: 0 });
    } else if (SHELL_TOOLS.includes(name)) {
      const command = str(input.command);
      const paths = command === null ? [] : bashReadPaths(command);
      if (paths.length > 0) b.call.readCalls += 1;
      for (const path of paths) b.call.reads.push({ path, via: name, key: pathKey(path, b.call.cwd), id: toolId, resultChars: 0 });
    } else if (name === 'Grep' || name === 'Glob') {
      const pattern = str(input.pattern) ?? '';
      const path = str(input.path);
      b.call.searches.push(`${name} ${pattern}${path !== null ? ` in ${path}` : ''}`);
    }
  }
}

function observeUser(b: Builder, message: Json): void {
  const inner = message.message;
  if (!isObject(inner) || !Array.isArray(inner.content)) return;
  for (const block of inner.content) {
    if (!isObject(block) || block.type !== 'tool_result') continue;
    const id = str(block.tool_use_id);
    if (id === null) continue;
    b.call.resultChars[id] = (b.call.resultChars[id] ?? 0) + resultLength(block.content);
  }
}

function observeResult(b: Builder, message: Json): void {
  b.call.complete = true;
  b.call.resultSubtype = str(message.subtype);
  b.call.costUsd = typeof message.total_cost_usd === 'number' ? message.total_cost_usd : null;
  b.call.durationMs = typeof message.duration_ms === 'number' ? message.duration_ms : null;
  if (isObject(message.modelUsage)) {
    const u = { tokensIn: 0, tokensOut: 0, uncachedIn: 0, cacheReadIn: 0, cacheWriteIn: 0 };
    for (const [model, m] of Object.entries(message.modelUsage)) {
      if (!isObject(m)) continue;
      const write = num(m.cacheCreationInputTokens);
      const split = typeof m.cacheCreationEphemeral5mInputTokens === 'number' || typeof m.cacheCreationEphemeral1hInputTokens === 'number';
      const write5m = split ? num(m.cacheCreationEphemeral5mInputTokens) : 0;
      b.call.models.push({
        model,
        uncachedIn: num(m.inputTokens),
        cacheReadIn: num(m.cacheReadInputTokens),
        cacheWrite5mIn: write5m,
        cacheWrite1hIn: split ? num(m.cacheCreationEphemeral1hInputTokens) : write,
        tokensOut: num(m.outputTokens),
        costUsd: typeof m.costUSD === 'number' ? m.costUSD : null,
      });
      u.uncachedIn += num(m.inputTokens);
      u.cacheReadIn += num(m.cacheReadInputTokens);
      u.cacheWriteIn += num(m.cacheCreationInputTokens);
      u.tokensOut += num(m.outputTokens);
    }
    u.tokensIn = u.uncachedIn + u.cacheReadIn + u.cacheWriteIn;
    b.modelUsage = u;
  }
}

/** Parses transcript text into calls. Never throws. */
export function parseTranscript(text: string): Transcript {
  const calls: TranscriptCall[] = [];
  let malformedLines = 0;
  let current: Builder | null = null;

  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isObject(message)) {
      malformedLines += 1;
      continue;
    }
    try {
      const isInit = message.type === 'system' && message.subtype === 'init';
      // An init opens a new call; an unfinished call before it is closed as incomplete.
      if (current !== null && (current.call.complete || (isInit && current.hasContent))) {
        calls.push(finish(current));
        current = null;
      }
      current ??= newBuilder(calls.length + 1);
      current.hasContent = true;
      const sessionId = str(message.session_id);
      if (sessionId !== null && current.call.sessionId === null) current.call.sessionId = sessionId;
      if (isInit) {
        current.call.cwd = str(message.cwd) ?? current.call.cwd;
        current.call.model = str(message.model) ?? current.call.model;
      }
      // A reader agent's message: its usage is in the result's `modelUsage`, its reads are not the call's.
      else if (typeof message.parent_tool_use_id === 'string' && message.parent_tool_use_id !== '') continue;
      else if (message.type === 'assistant') observeAssistant(current, message);
      else if (message.type === 'user') observeUser(current, message);
      else if (message.type === 'result') observeResult(current, message);
    } catch {
      malformedLines += 1;
    }
  }
  if (current !== null) calls.push(finish(current));
  return { calls, malformedLines };
}

/** Reads a transcript file; a missing or unreadable file is an empty transcript. */
export async function readTranscript(path: string): Promise<Transcript> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { calls: [], malformedLines: 0 };
  }
  return parseTranscript(text);
}

/** Distinct read keys of a call, in order of first read. */
export function distinctReads(call: TranscriptCall): string[] {
  return [...new Set(call.reads.map((r) => r.key))];
}
