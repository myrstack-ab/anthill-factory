import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import type { AgentDefinition, HookCallback, HookJSONOutput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { CacheTtl, RemoteMcpServer } from '../config.js';
import type { AgentUsage } from '../metrics.js';
import { AGENT_TOOL, collectActivity, emptyActivity } from './activity.js';
import { loadSystemPrompt } from './prompt.js';
import type { AgentAccess, AgentRequest, AgentResult, AgentRunner, McpWorkflow, SdkTool, StepResult } from '../types.js';

export { AGENT_TOOL, bashReadPaths, collectActivity, emptyActivity } from './activity.js';

/** The name of the in-process MCP server that carries `abort` and a request's extra tools. */
export const FACTORY_SERVER = 'factory';

/** The SDK name of an in-process tool on the factory server: `mcp__factory__<name>`. */
export function factoryToolName(name: string): string {
  return `mcp__${FACTORY_SERVER}__${name}`;
}

/** The in-process tool an agent calls to give up, as the SDK names it. */
export const ABORT_TOOL = factoryToolName('abort');
export const ESCALATE_TOOL = factoryToolName('escalate');
export const ABORT_REPLY =
  'Abort recorded. Stop now. If you called abort by mistake and can complete the step, call StructuredOutput with your result instead; a valid result replaces the abort.';

/** The built-in tools that only read files; the guard lets them reach the read roots. */
export const READ_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];
const FILE_TOOLS = [...READ_TOOLS, 'Write', 'Edit'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write', 'Bash'];

/** The built-in tools an access level grants (spec §9.1). */
export function toolsFor(access: AgentAccess): string[] {
  switch (access) {
    case 'none':
      return [];
    case 'read':
      return [...READ_TOOLS];
    case 'files':
      return [...FILE_TOOLS];
    case 'write':
      return [...WRITE_TOOLS];
  }
}

/** The JSON Schema handed to the SDK: the zod schema without the `$schema` key, which the SDK rejects. */
export function outputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dropped, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/**
 * The agent's environment: the given one without `GH_TOKEN`, `GITHUB_TOKEN`, the GitHub App variables and
 * git's environment config (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`), any letter case.
 */
export function agentEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper === 'GH_TOKEN' || upper === 'GITHUB_TOKEN' || upper.startsWith('GITHUB_APP_')) continue;
    if (upper === 'GIT_CONFIG_COUNT' || upper.startsWith('GIT_CONFIG_KEY_') || upper.startsWith('GIT_CONFIG_VALUE_')) continue;
    out[key] = value;
  }
  return out;
}

const GH_COMMAND = /(^|[^\w.-])gh(\.exe)?(?=$|[\s;&|)"'`])/i;
const GIT_PUSH_OR_REMOTE = /(^|[^\w.-])git(\.exe)?["']?(?=\s)[^\n;&|]*?[\s"'=](push|remote)(?=$|[\s;&|)"'`])/i;

/**
 * Why a shell command is refused, or undefined when it may run. Refused: any
 * command line that runs `gh`, and any `git` invocation carrying the word
 * `push` or `remote`. The match is on the command text and errs towards
 * refusing (`git log --grep remote` is refused too).
 */
export function deniedShellCommand(command: string): string | undefined {
  if (GH_COMMAND.test(command)) return 'the gh command is not available to this step';
  if (GIT_PUSH_OR_REMOTE.test(command)) return 'git push and git remote are not available to this step';
  return undefined;
}

/** The git subcommands a read-only step may run (FAC-24). */
export const GIT_READ_COMMANDS: readonly string[] = [
  'status', 'diff', 'log', 'show', 'blame', 'ls-files', 'grep', 'rev-parse', 'merge-base', 'cat-file', 'shortlog', 'describe',
];

const GIT_WORD = /(^|[^\w.\/-])git(\.exe)?(?=\s|$)/gi;

/**
 * Why a command line is refused for a step with read-only git (FAC-24), or undefined when it may run.
 * Every `git` on the line is checked: a global option before the subcommand (`-C`, `-c`, `--git-dir`,
 * any `-…`) is refused, and so is any subcommand outside `GIT_READ_COMMANDS`. It is a text rule that
 * errs towards refusing, not a sandbox.
 */
export function deniedGitWrite(command: string): string | undefined {
  for (const match of command.matchAll(GIT_WORD)) {
    const rest = command.slice(match.index + match[0].length);
    const segment = rest.split(/[;&|\n)`]/)[0] ?? '';
    const first = (segment.trim().split(/\s+/)[0] ?? '').replace(/^["']+|["']+$/g, '');
    if (first === '') continue;
    if (first.startsWith('-')) return `git options before the subcommand (${first}) are not available to this step`;
    if (!GIT_READ_COMMANDS.includes(first)) {
      return `git ${first} is not available to this step; only ${GIT_READ_COMMANDS.join(', ')} may run`;
    }
  }
  return undefined;
}

/** True when `target` (absolute, or relative to `cwd`) is `cwd` or lies below it. */
export function isInside(cwd: string, target: string): boolean {
  const rel = relative(resolve(cwd), resolve(cwd, target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** True when `target` (absolute, or relative to `cwd`) is inside one of `roots` (relative roots resolve against `cwd`). */
function isInsideAny(cwd: string, roots: readonly string[], target: string): boolean {
  const absolute = resolve(cwd, target);
  return roots.some((root) => isInside(resolve(cwd, root), absolute));
}

/** The built-in tools that write files; with `writeRoots` the guard keeps them inside those. */
export const WRITE_FILE_TOOLS: readonly string[] = ['Write', 'Edit', 'NotebookEdit'];

/**
 * Why a tool call is refused, or undefined when it may proceed. Shell commands
 * are checked with `deniedShellCommand`. File-tool paths (`file_path`, `path`,
 * `notebook_path`, a rooted `Glob` pattern) must stay inside `cwd`; for the
 * read tools (`Read`, `Glob`, `Grep`) inside `cwd`, one of `readRoots` or one of
 * `writeRoots`. With `writeRoots`, the write tools (`Write`, `Edit`,
 * `NotebookEdit`) must stay inside one of them instead of `cwd`. A `Glob`
 * pattern that climbs with `..` is refused.
 */
export function deniedToolCall(
  cwd: string,
  toolName: string,
  input: unknown,
  readRoots: readonly string[] = [],
  writeRoots: readonly string[] = [],
  options: { gitReadOnly?: boolean } = {},
): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const fields = input as Record<string, unknown>;
  if (typeof fields.command === 'string') {
    const reason = deniedShellCommand(fields.command) ?? (options.gitReadOnly === true ? deniedGitWrite(fields.command) : undefined);
    if (reason !== undefined) return reason;
  }
  let roots: string[];
  let where: string;
  let what: string;
  if (READ_TOOLS.includes(toolName) && readRoots.length + writeRoots.length > 0) {
    roots = [cwd, ...readRoots, ...writeRoots];
    where = `this step reads only inside ${roots.join(', ')}`;
    what = 'the working directory and the read roots';
  } else if (WRITE_FILE_TOOLS.includes(toolName) && writeRoots.length > 0) {
    roots = [...writeRoots];
    where = `this step writes only inside ${roots.join(', ')}`;
    what = 'the write roots';
  } else {
    roots = [cwd];
    where = `this step works only inside ${cwd}`;
    what = 'the working directory';
  }
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const value = fields[key];
    if (typeof value === 'string' && !isInsideAny(cwd, roots, value)) {
      return `${key} is outside ${what}; ${where}`;
    }
  }
  if (toolName === 'Glob' && typeof fields.pattern === 'string') {
    const pattern = fields.pattern;
    const climbs = /(^|[\\/])\.\.([\\/]|$)/.test(pattern);
    const rooted = isAbsolute(pattern) || /^[\\/]/.test(pattern);
    if (climbs || (rooted && !isInsideAny(cwd, roots, pattern.replace(/[*?[{].*$/, '')))) {
      return `pattern reaches outside ${what}; ${where}`;
    }
  }
  return undefined;
}

/** The name of the reader subagent definition (SURVEY_SPEC.md §2.2). */
export const READER_AGENT = 'reader';

/** The first paragraph of a text, on one line. */
function firstParagraph(text: string): string {
  return (text.trim().split(/\n\s*\n/)[0] ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * The reader subagent (SURVEY_SPEC.md §2.2): its description is the first paragraph of
 * `src/prompts/reader.md`, its system prompt that file's system text, its tools the read tools, its
 * model `model`.
 */
export async function readerAgent(model: string): Promise<AgentDefinition> {
  const prompt = await loadSystemPrompt('reader');
  return { description: firstParagraph(prompt), prompt, tools: [...READ_TOOLS], model };
}

/** The `Agent` tool input fields the hook removes: a reader runs on the configured model, in place, unnamed. */
const DROPPED_AGENT_FIELDS: readonly string[] = ['model', 'isolation', 'name'];

/**
 * What the hook does with an `Agent` tool call (SURVEY_SPEC.md §2.2): refuses a `subagent_type` other
 * than `reader` (`deny` with the reason), otherwise runs it in the foreground — `run_in_background:
 * false`, without `model`, `isolation` and `name` — so the call reports one result per attempt.
 */
export function agentToolDecision(input: unknown): { deny: string } | { input: Record<string, unknown> } {
  const fields = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  if (fields.subagent_type !== READER_AGENT) {
    const asked = typeof fields.subagent_type === 'string' ? `\`${fields.subagent_type}\`` : 'no agent type';
    return { deny: `the only agent available is \`${READER_AGENT}\` (subagent_type "${READER_AGENT}"), not ${asked}` };
  }
  const updated: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) if (!DROPPED_AGENT_FIELDS.includes(key)) updated[key] = value;
  updated.run_in_background = false;
  return { input: updated };
}

function denyOutput(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Refused by the factory harness: ${reason}.`,
    },
  };
}

/**
 * A PreToolUse hook that refuses the tool calls `deniedToolCall` names; it never throws. It fires for
 * the tool calls of reader agents too, which get the same rules. With `readers`, an `Agent` call is
 * decided by `agentToolDecision`.
 */
export function createGuardHook(
  cwd: string,
  readRoots: readonly string[] = [],
  writeRoots: readonly string[] = [],
  options: { readers?: boolean; gitReadOnly?: boolean } = {},
): HookCallback {
  return async (input) => {
    try {
      if (input.hook_event_name !== 'PreToolUse') return {};
      if (options.readers === true && input.tool_name === AGENT_TOOL) {
        const decision = agentToolDecision(input.tool_input);
        if ('deny' in decision) return denyOutput(decision.deny);
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: decision.input } };
      }
      const reason = deniedToolCall(cwd, input.tool_name, input.tool_input, readRoots, writeRoots, { gitReadOnly: options.gitReadOnly === true });
      return reason === undefined ? {} : denyOutput(reason);
    } catch (err) {
      return denyOutput(`the tool call could not be checked (${err instanceof Error ? err.message : String(err)})`);
    }
  };
}

export interface SdkAgentRunnerOptions {
  /** Wall-clock budget of one `run` call, both attempts included (`limits.step-timeout-minutes`). */
  stepTimeoutMs: number;
  /** Base environment of the agent process. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The SDK entry point. Default the real `query`. */
  query?: typeof query;
  /** The prompt cache lifetime of every call (`agents.cache-ttl`), SDK `settings.promptCacheTtl`. Default `5m`. */
  cacheTtl?: CacheTtl;
  /** Remote MCP servers (`mcp` in factory.yml); a call gets those whose `steps` list its step. Default none. */
  mcp?: readonly RemoteMcpServer[];
  /** The project's `mcp`: server names of `mcp` per workflow; default none. */
  workflowMcp?: Readonly<Partial<Record<McpWorkflow, readonly string[]>>>;
}

/** The SDK permission rule that allows every tool of MCP server `name`. */
export function mcpServerRule(name: string): string {
  return `mcp__${name}`;
}

type Attempt =
  | { kind: 'output'; value: unknown; costUsd: number }
  | { kind: 'invalid'; message: string; costUsd: number }
  | { kind: 'abort'; reason: string }
  | { kind: 'escalated'; result: StepResult }
  | { kind: 'budget' }
  | { kind: 'error'; message: string };

/** Tokens (in + out) per assistant message id over the attempts of a call (FAC-71). */
interface BudgetCount {
  calls: Map<string, number>;
}

const budgetUsed = (count: BudgetCount): number => [...count.calls.values()].reduce((sum, n) => sum + n, 0);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface InputSplit {
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

const inputOf = (split: InputSplit): number => split.uncached + split.cacheRead + split.cacheWrite;

/**
 * True when a `modelUsage` key names the request's model: the same name, or the full id of an alias
 * (`claude-opus-5-5` for `opus`).
 */
export function isModel(key: string, model: string): boolean {
  return key === model || key.startsWith(`${model}-`) || key.includes(`-${model}-`) || key.endsWith(`-${model}`);
}

/**
 * The readers' cost in a result's `modelUsage` (SURVEY_SPEC.md §2.3): the `costUSD` of every model
 * other than `model`; null when there is no entry.
 */
export function readerCost(modelUsage: Readonly<Record<string, { costUSD?: number }>> | undefined, model: string): number | null {
  const entries = Object.entries(modelUsage ?? {});
  if (entries.length === 0) return null;
  return entries.filter(([key]) => !isModel(key, model)).reduce((sum, [, usage]) => sum + (typeof usage.costUSD === 'number' ? usage.costUSD : 0), 0);
}

/**
 * Reads token usage and cost off the SDK messages of one attempt. The result message carries the
 * totals, readers included; an attempt that ends without one is counted from its assistant messages.
 * `startTokens` and `endTokens` are the main agent's context: messages with a `parent_tool_use_id`
 * (a reader's) are left out of them. It never throws.
 */
function createUsageMeter(model: string): {
  observe(message: SDKMessage): void;
  usage(attempt: number, activity: { toolCalls: number; readCalls: number; readerCalls: number; resumed: boolean }): AgentUsage;
} {
  // Keyed by message id: the SDK repeats a model call's usage on every content block it delivers.
  const calls = new Map<string, InputSplit>();
  const mainCalls = new Map<string, InputSplit>();
  let totals: InputSplit[] = [];
  let costUsd: number | null = null;
  let readerCostUsd: number | null = null;
  return {
    observe(message) {
      try {
        if (message.type === 'assistant') {
          const { id, usage } = message.message;
          const split = {
            uncached: usage.input_tokens,
            cacheRead: usage.cache_read_input_tokens ?? 0,
            cacheWrite: usage.cache_creation_input_tokens ?? 0,
            output: usage.output_tokens,
          };
          // A message the SDK made up itself (an API error) reports zero usage.
          if (inputOf(split) > 0) {
            calls.set(id, split);
            if (typeof message.parent_tool_use_id !== 'string' || message.parent_tool_use_id === '') mainCalls.set(id, split);
          }
        } else if (message.type === 'result') {
          costUsd = message.total_cost_usd;
          const models = Object.values(message.modelUsage);
          totals = models.map((m) => ({ uncached: m.inputTokens, cacheRead: m.cacheReadInputTokens, cacheWrite: m.cacheCreationInputTokens, output: m.outputTokens }));
          readerCostUsd = readerCost(message.modelUsage, model);
        }
      } catch {
        // A message without the expected usage fields goes unmeasured.
      }
    },
    usage(attempt, activity) {
      const all = [...calls.values()];
      const seen = [...mainCalls.values()];
      const last = seen.at(-1);
      const counted = totals.some((t) => inputOf(t) > 0) ? totals : all;
      const total = (value: (split: InputSplit) => number): number => counted.reduce((sum, split) => sum + value(split), 0);
      return {
        attempt,
        startTokens: seen[0] === undefined ? null : inputOf(seen[0]),
        endTokens: last === undefined ? null : inputOf(last) + last.output,
        tokensIn: total(inputOf),
        uncachedIn: total((split) => split.uncached),
        cacheReadIn: total((split) => split.cacheRead),
        cacheWriteIn: total((split) => split.cacheWrite),
        tokensOut: total((split) => split.output),
        costUsd,
        ...activity,
        readerCostUsd,
      };
    },
  };
}

/** The `session_id` an SDK message carries, or undefined. */
function sessionIdOf(message: unknown): string | undefined {
  const id = (message as { session_id?: unknown } | null)?.session_id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** The prompt of a schema retry that resumes the session of the rejected attempt (spec §9.1). */
export function sessionRetryPrompt(invalid: string): string {
  return `Your output was rejected because it did not match the required schema:\n${invalid}\nReturn an output that matches the schema.`;
}

/**
 * `AgentRunner` on the Claude Agent SDK (spec §9.1).
 *
 * - Built-in tools follow the access level. The in-process `factory` server
 *   carries `abort` and the request's extra `tools`, all allowed.
 * - Each remote MCP server of `mcp` whose `steps` list the request's step is added as an HTTP
 *   server, all its tools allowed (`mcp__<name>`). Its sign-in is Claude Code's: OAuth tokens kept
 *   for the server's name and URL by an interactive `claude` login of the same OS user.
 * - `read`, `files` and `write` access need `cwd`. A PreToolUse hook keeps
 *   file tools inside it — the read tools may also reach `readRoots` and
 *   `writeRoots`; with `writeRoots` the write tools reach only those; both are
 *   passed to the SDK as additional directories — and, for the shell,
 *   refuses `gh`, `git push` and `git remote`. This is a rule, not a sandbox.
 * - The agent's environment has no `GH_TOKEN` / `GITHUB_TOKEN`.
 * - Every call runs with `settings: { promptCacheTtl }` from `cacheTtl`.
 * - With `readers` (SURVEY_SPEC.md §2.2) the agent also gets the `Agent` tool and the SDK option
 *   `agents: { reader }` (`readerAgent`); the hook runs `reader` calls in the foreground and refuses
 *   other agent types, and applies its path rules to the readers' tool calls too. Readers need `cwd`.
 * - Every SDK message is appended to `transcriptPath` as one JSON line.
 * - A valid output after a call to `abort` wins; without one the call is an abort. An output that
 *   fails the schema is retried once, then is an error. Exceeding the timeout is an error.
 * - A request with `escalate` gets an `escalate` tool in place of `abort`: the handler waits for
 *   `escalate(message)` with the step's timer paused. A `reply` goes back to the agent; an `end`
 *   stops the query and the call returns `escalated` with that result (FAC-57).
 * - `onAttempt` gets the tokens and cost of every attempt, failed ones included.
 * - Without `session` the SDK keeps no session (`persistSession: false`). With `session` it does;
 *   `resume: false` starts session `id` (SDK `sessionId`), `resume: true` continues it (SDK
 *   `resume`). A schema retry of a request with `session` resumes the session the first attempt
 *   reported with only the retry text; when it reported none, the retry runs as a new unnamed
 *   session with the full prompt plus the retry text, as without `session`.
 * - An `ok` result carries the `session_id` the SDK reported and the call's tool activity.
 */
export function createSdkAgentRunner(options: SdkAgentRunnerOptions): AgentRunner {
  const runQuery = options.query ?? query;

  async function attempt<T>(
    req: AgentRequest<T>,
    prompt: string,
    session: AgentRequest<T>['session'],
    deadline: number,
    observe: (message: SDKMessage) => void,
    count: BudgetCount,
  ): Promise<Attempt> {
    if (req.signal?.aborted === true) return { kind: 'error', message: STOPPED_MESSAGE };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { kind: 'error', message: timeoutMessage(req.timeoutMs ?? options.stepTimeoutMs) };

    let aborted: { reason: string } | undefined;
    let ended: StepResult | undefined;
    let timedOut = false;
    let overBudget = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerDue = Date.now() + remaining;
    const arm = (ms: number): void => {
      timerDue = Date.now() + ms;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ms);
    };
    const escalate = req.escalate;
    const extraTools = req.tools ?? [];
    const factory = createSdkMcpServer({
      name: FACTORY_SERVER,
      version: '1.0.0',
      tools: [
        ...extraTools,
        escalate !== undefined
          ? tool(
              'escalate',
              'Send the controller a message when you cannot proceed: describe the problem and why you cannot go on. The call waits for the controller, which answers with directions or ends the run.',
              { message: z.string() },
              async (args) => {
                const left = Math.max(timerDue - Date.now(), 1);
                clearTimeout(timer);
                const answer = await escalate(args.message);
                if (!timedOut && !stopped) arm(left);
                if (answer.kind === 'reply') {
                  return { content: [{ type: 'text', text: `The controller answered:\n${answer.text}\nContinue the step with this.` }] };
                }
                ended = answer.result;
                controller.abort();
                return { content: [{ type: 'text', text: 'The controller ended this run. Stop now.' }] };
              },
            )
          : tool(
              'abort',
              'Give up on this step. Call it when the step cannot be completed; give the reason in one or two sentences.',
              { reason: z.string() },
              async (args) => {
                aborted = { reason: args.reason };
                return { content: [{ type: 'text', text: ABORT_REPLY }] };
              },
            ),
      ],
    });

    arm(remaining);
    let stopped = false;
    const onStop = (): void => {
      stopped = true;
      controller.abort();
    };
    req.signal?.addEventListener('abort', onStop);

    let stderrTail = '';
    const tools = [...toolsFor(req.access), ...(req.readers !== undefined ? [AGENT_TOOL] : [])];
    const enabled = req.workflow === undefined ? [] : (options.workflowMcp?.[req.workflow] ?? []);
    const remote = (options.mcp ?? []).filter((server) => (server.steps as readonly string[]).includes(req.step) || enabled.includes(server.name));
    const sdkOptions: Options = {
      abortController: controller,
      tools,
      allowedTools: [
        ...tools,
        ...extraTools.map((extra) => factoryToolName(extra.name)),
        ...(escalate !== undefined ? [ESCALATE_TOOL] : [ABORT_TOOL]),
        ...remote.map((server) => mcpServerRule(server.name)),
      ],
      mcpServers: {
        [FACTORY_SERVER]: factory,
        ...Object.fromEntries(remote.map((server) => [server.name, { type: 'http' as const, url: server.url }])),
      },
      permissionMode: 'dontAsk',
      settingSources: [],
      settings: { promptCacheTtl: options.cacheTtl ?? '5m' },
      persistSession: session !== undefined,
      systemPrompt: req.system,
      model: req.model,
      env: agentEnv(options.env),
      outputFormat: { type: 'json_schema', schema: outputJsonSchema(req.schema) },
      ...(req.maxTurns !== undefined ? { maxTurns: req.maxTurns } : {}),
      stderr: (data: string) => {
        stderrTail = (stderrTail + data).slice(-2000);
      },
    };
    if (req.readers !== undefined) sdkOptions.agents = { [READER_AGENT]: await readerAgent(req.readers.model) };
    if (session !== undefined) {
      if (session.resume) sdkOptions.resume = session.id;
      else sdkOptions.sessionId = session.id;
    }
    if (req.cwd !== undefined) {
      const readRoots = (req.readRoots ?? []).map((root) => resolve(req.cwd!, root));
      const writeRoots = (req.writeRoots ?? []).map((root) => resolve(req.cwd!, root));
      sdkOptions.cwd = req.cwd;
      if (readRoots.length + writeRoots.length > 0) sdkOptions.additionalDirectories = [...readRoots, ...writeRoots];
      const guard = createGuardHook(req.cwd, readRoots, writeRoots, { readers: req.readers !== undefined, gitReadOnly: req.gitReadOnly === true });
      sdkOptions.hooks = { PreToolUse: [{ hooks: [guard] }] };
    }

    let outcome: Attempt | undefined;
    try {
      for await (const message of runQuery({ prompt, options: sdkOptions })) {
        observe(message);
        await appendFile(req.transcriptPath, `${JSON.stringify(message)}\n`, 'utf8');
        if (req.tokenBudget !== undefined && message.type === 'assistant' && !overBudget) {
          try {
            const { id, usage } = message.message;
            const tokens = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + usage.output_tokens;
            if (tokens > 0) count.calls.set(id, tokens);
          } catch {
            // A message without usage is not counted.
          }
          if (budgetUsed(count) > req.tokenBudget) {
            overBudget = true;
            controller.abort();
            break;
          }
        }
        if (message.type !== 'result') continue;
        if (message.subtype === 'success') {
          outcome = { kind: 'output', value: message.structured_output, costUsd: message.total_cost_usd };
        } else if (message.subtype === 'error_max_structured_output_retries') {
          outcome = { kind: 'invalid', message: 'the agent produced no output matching the schema', costUsd: message.total_cost_usd };
        } else {
          outcome = { kind: 'error', message: `agent run ended with ${message.subtype}` };
        }
      }
    } catch (err) {
      if (aborted === undefined && ended === undefined && !timedOut && !stopped && !overBudget) {
        const tail = stderrTail.trim();
        return { kind: 'error', message: `agent run failed: ${errorMessage(err)}${tail ? `\n${tail}` : ''}` };
      }
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onStop);
    }

    if (stopped) return { kind: 'error', message: STOPPED_MESSAGE };
    if (overBudget) return { kind: 'budget' };
    if (ended !== undefined) return { kind: 'escalated', result: ended };
    if (aborted !== undefined) {
      if (outcome?.kind === 'output' && outcome.value !== undefined && outcome.value !== null) return outcome;
      return { kind: 'abort', reason: aborted.reason };
    }
    if (timedOut) return { kind: 'error', message: timeoutMessage(req.timeoutMs ?? options.stepTimeoutMs) };
    return outcome ?? { kind: 'error', message: 'agent run ended without a result message' };
  }

  return {
    async compact(req) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.stepTimeoutMs);
      let boundary = false;
      let failure: string | undefined;
      try {
        await mkdir(dirname(req.transcriptPath), { recursive: true });
        const compactOptions: Options = {
          abortController: controller,
          tools: [],
          permissionMode: 'dontAsk',
          settingSources: [],
          settings: { promptCacheTtl: options.cacheTtl ?? '5m' },
          persistSession: true,
          resume: req.sessionId,
          systemPrompt: req.system,
          model: req.model,
          env: agentEnv(options.env),
          cwd: req.cwd,
        };
        for await (const message of runQuery({ prompt: '/compact', options: compactOptions })) {
          await appendFile(req.transcriptPath, `${JSON.stringify(message)}\n`, 'utf8');
          if (message.type === 'system' && message.subtype === 'compact_boundary') boundary = true;
          if (message.type === 'result' && message.subtype !== 'success') failure = `compaction ended with ${message.subtype}`;
        }
      } catch (err) {
        return { kind: 'unavailable', message: `compaction failed: ${errorMessage(err)}` };
      } finally {
        clearTimeout(timer);
      }
      if (failure !== undefined) return { kind: 'unavailable', message: failure };
      return boundary ? { kind: 'ok' } : { kind: 'unavailable', message: 'compaction wrote no compact boundary' };
    },
    async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      if (req.access !== 'none' && req.cwd === undefined) {
        return { kind: 'error', message: `agent step ${req.step}: ${req.access} access needs a working directory` };
      }
      if (req.readers !== undefined && req.cwd === undefined) {
        return { kind: 'error', message: `agent step ${req.step}: reader agents need a working directory` };
      }
      const extraNames = (req.tools ?? []).map((extra) => extra.name);
      const clash = extraNames.find((name, index) => name === 'abort' || name === 'escalate' || extraNames.indexOf(name) !== index);
      if (clash !== undefined) {
        return { kind: 'error', message: `agent step ${req.step}: extra tool name ${clash} is taken` };
      }
      try {
        await mkdir(dirname(req.transcriptPath), { recursive: true });
      } catch (err) {
        return { kind: 'error', message: `cannot create the transcript directory: ${errorMessage(err)}` };
      }

      const deadline = Date.now() + (req.timeoutMs ?? options.stepTimeoutMs);
      let costUsd = 0;
      let prompt = req.prompt;
      let session = req.session;
      let invalid = '';
      let sessionId: string | undefined;
      const activity = emptyActivity();
      const count: BudgetCount = { calls: new Map() };

      for (let n = 1; n <= 2; n++) {
        const meter = createUsageMeter(req.model);
        let reported: string | undefined;
        const counts = { toolCalls: 0, readCalls: 0, readerCalls: 0 };
        const observe = (message: SDKMessage): void => {
          meter.observe(message);
          reported = sessionIdOf(message) ?? reported;
          const added = collectActivity(activity, message);
          counts.toolCalls += added.toolCalls;
          counts.readCalls += added.readCalls;
          counts.readerCalls += added.readerCalls;
        };
        const result = await attempt(req, prompt, session, deadline, observe, count);
        if (reported !== undefined) sessionId = reported;
        req.onAttempt?.(meter.usage(n, { ...counts, resumed: session?.resume === true }));
        if (result.kind === 'budget') {
          const used = budgetUsed(count);
          const limit = req.tokenBudget ?? 0;
          return { kind: 'error', message: `token budget of ${limit} exceeded (${used} used)`, budget: { used, limit, ...(sessionId !== undefined ? { sessionId } : {}) } };
        }
        if (result.kind === 'abort' || result.kind === 'error' || result.kind === 'escalated') return result;
        costUsd += result.costUsd;
        if (result.kind === 'output') {
          const parsed = req.schema.safeParse(result.value);
          if (parsed.success) return { kind: 'ok', output: parsed.data, costUsd, ...(sessionId !== undefined ? { sessionId } : {}), activity };
          invalid = z.prettifyError(parsed.error);
        } else {
          invalid = result.message;
        }
        if (session !== undefined && reported !== undefined) {
          session = { id: reported, resume: true };
          prompt = sessionRetryPrompt(invalid);
        } else {
          session = undefined;
          prompt = `${req.prompt}\n\nA previous answer to this request was rejected because its output did not match the required schema:\n${invalid}\nReturn an output that matches the schema.`;
        }
      }
      return { kind: 'error', message: `agent output failed validation twice: ${invalid}` };
    },
  };
}

const STOPPED_MESSAGE = 'stopped by request';

function timeoutMessage(timeoutMs: number): string {
  const minutes = Math.round((timeoutMs / 60_000) * 100) / 100;
  return `agent step timed out after ${minutes} minutes`;
}
