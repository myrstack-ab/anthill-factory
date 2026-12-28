import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { z } from 'zod';
import type { FactoryConfig, ProjectConfig } from './config.js';
import type { Channel } from './channel/channel.js';
import type { TaskStore } from './tasks/store.js';
import type { RunDir } from './runs/rundir.js';
import type { AgentUsage, RunMetrics } from './metrics.js';
import type { WorkDir } from './work/workdir.js';
import type { RunOrder } from './work/order.js';

// ---- Tasks (spec §5) ----

export const TASK_TYPES = ['bug', 'feature', 'tweak'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = [
  'new',
  'triaged',
  'in-progress',
  'validation',
  'done',
  'blocked',
  'discarded',
  'waiting',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The `sketch` plan field (ROUTE_SPEC §2). */
export const SKETCH_PLANS = ['none', 'single', 'options'] as const;
export type SketchPlan = (typeof SKETCH_PLANS)[number];

/** The types of a change (FACTORY_SPEC §7.6); a change has one or more. */
export const CHANGE_TYPES = ['business-logic', 'fix', 'feature', 'non-functional', 'docs', 'ui', 'config', 'infra', 'model', 'api', 'integration', 'dependencies', 'other'] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];
/** The kinds of proof material (FACTORY_SPEC §7.6). */
export const PROOF_KINDS = ['screenshots', 'load-test', 'spec-change', 'feature-docs'] as const;
export type ProofKind = (typeof PROOF_KINDS)[number];
/** The change type each proof kind belongs to (FACTORY_SPEC §7.6). */
export const PROOF_KIND_TYPE: Readonly<Record<ProofKind, ChangeType>> = {
  screenshots: 'ui',
  'load-test': 'non-functional',
  'spec-change': 'business-logic',
  'feature-docs': 'feature',
};

/** The flows (FACTORY_SPEC §4.2): each is an ordered list of the step names it runs; `judge` picks one. */
export const FLOW_NAMES = ['one-shot', 'solution', 'investigate', 'revision', 'config-change'] as const;
export type FlowName = (typeof FLOW_NAMES)[number];
export const FLOWS: Readonly<Record<FlowName, readonly string[]>> = {
  'one-shot': ['judge', 'prepare', 'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report'],
  solution: [
    'judge', 'survey', 'ideation', 'intent-sign-off', 'plan', 'plan-sign-off', 'sketch', 'sketch-sign-off', 'prepare',
    'implement', 'classify', 'gates', 'prove', 'proof-report', 'review', 'open-pr', 'report',
  ],
  investigate: ['judge', 'investigate'],
  revision: ['judge', 'pr-checkout', 'revise', 'revision-checks', 'push-revision'],
  'config-change': ['judge', 'survey', 'prepare', 'configure', 'config-check', 'gates', 'review', 'open-pr', 'report'],
};
/** The flows that exist only in the factory's own project. */
export const FACTORY_ONLY_FLOWS: readonly FlowName[] = ['config-change'];
/** The only files the config-change flow may change. */
export const CONFIG_CHANGE_PATHS = ['projects/*.yml'] as const;
/** The step that writes the code of a flow, the target of rewinds from gates, prove and review. */
export function implementerOf(flow: FlowName | undefined): 'implement' | 'configure' {
  return flow === 'config-change' ? 'configure' : 'implement';
}
/** Whether a flow (a task with none recorded runs `solution`) has the named step. */
export function flowHasStep(flow: FlowName | undefined, step: string): boolean {
  return FLOWS[flow ?? 'solution'].includes(step);
}
/** How often a failed check sends a revision back to `revise` (FAC-24). */
export const REVISION_ROUNDS = 2;
/** The flow of a task with none recorded. */
export const DEFAULT_FLOW: FlowName = 'solution';

export interface SizeLimits {
  files: number;
  lines: number;
}
/** Size limits a flow raises the project's to; a flow not listed keeps the project's. */
export const FLOW_LIMITS: Partial<Record<FlowName, SizeLimits>> = { 'one-shot': { files: 20, lines: 400 }, solution: { files: 50, lines: 5000 } };

/** The size limits of a flow: the larger of the project's and the flow's, files and lines separately. */
export function flowLimits(flow: FlowName | undefined, limits: SizeLimits): SizeLimits {
  const raised = flow === undefined ? undefined : FLOW_LIMITS[flow];
  if (raised === undefined) return { files: limits.files, lines: limits.lines };
  return { files: Math.max(limits.files, raised.files), lines: Math.max(limits.lines, raised.lines) };
}

/**
 * The agent steps; each has a prompt file `src/prompts/<name>.md` and a model in `factory.yml`.
 * Here rather than in `agents/prompt.ts` so that `config.ts` can validate `mcp.<name>.steps`.
 */
/** The workflows a project may enable MCP servers for: the task flows and the thread request types that run a work agent. */
export const MCP_WORKFLOWS = [...FLOW_NAMES, 'question', 'debug', 'product-debug', 'session'] as const;
export type McpWorkflow = (typeof MCP_WORKFLOWS)[number];
export function isMcpWorkflow(value: string): value is McpWorkflow {
  return (MCP_WORKFLOWS as readonly string[]).includes(value);
}

export const AGENT_STEPS = ['extract', 'judge', 'survey', 'ideation', 'plan', 'sketch', 'sign-off', 'implement', 'classify', 'proof-report', 'configure', 'revise', 'review', 'investigate', 'controller', 'session', 'factory-debug', 'product-debug', 'overseer', 'escalation'] as const;
export type AgentStepName = (typeof AGENT_STEPS)[number];

/** The task-pipeline agents: they get `escalate` in place of `abort` (FAC-57). */
export const WORKER_STEPS: readonly AgentStepName[] = ['judge', 'survey', 'ideation', 'plan', 'sketch', 'sign-off', 'implement', 'classify', 'proof-report', 'configure', 'revise', 'review', 'investigate'];

/** The request types a controller follow-on may name (FACTORY_SPEC §4.2). */
export const REQUEST_TYPES = ['change', 'question', 'controller', 'debug', 'product-debug', 'session'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
/** The type of a request with no other follow-on. */
export const DEFAULT_REQUEST_TYPE: RequestType = 'change';
/** Each request type's thread-pipeline steps. */
export const SEQUENCES: Readonly<Record<RequestType, readonly string[]>> = {
  change: ['read-thread', 'controller', 'extract', 'file'],
  question: ['read-thread', 'controller', 'investigate'],
  controller: ['read-thread', 'controller'],
  debug: ['read-thread', 'controller', 'factory-debug'],
  'product-debug': ['read-thread', 'controller', 'product-debug'],
  session: ['read-thread', 'controller', 'session'],
};

export const CRITERION_METHODS = ['test', 'inspect', 'human'] as const;
export type CriterionMethod = (typeof CRITERION_METHODS)[number];

/** One acceptance criterion; rendered in the task file as `<n>. [<method>] <text>`. */
export interface Criterion {
  n: number;
  method: CriterionMethod;
  text: string;
}

export interface Task {
  id: string;
  title: string;
  type: TaskType;
  status: TaskStatus;
  /** `auto: yes` / `auto: no` in the file; undefined until `judge` has run. */
  auto?: boolean;
  /** Plan field `sketch` (ROUTE_SPEC §2); undefined while undecided. */
  sketch?: SketchPlan;
  /** The flow `judge` chose, or a person set; undefined while undecided. */
  flow?: FlowName;
  /** Plan field `signoff: yes` / `signoff: no` in the file (ROUTE_SPEC §2); undefined while undecided. */
  signoff?: boolean;
  /** Plan field `ideation: yes` / `ideation: no` (FAC-39): whether an ideation stage writes the intent; undefined while undecided. */
  ideation?: boolean;
  /** `unsupervised: yes`: no person signs anything off and the run goes straight to the pull request (FACTORY_SPEC §4.5). */
  unsupervised?: boolean;
  /** Ids of the tasks that must be finished (`done` or `discarded`) before this one starts on its own (FAC-30). */
  after?: string[];
  project: string;
  /** `slack:<channel>/<thread-ts>/<message-ts>` */
  source: string;
  /** The GitHub issue the task was imported from, `<owner>/<repo>#<number>` (FAC-35). */
  issue?: string;
  description: string;
  /**
   * Plan section entries without the leading `- `, e.g. `2026-12-16 sketch: options, signoff: yes — …`
   * (ROUTE_SPEC §2). Undefined when the task file has no Plan entries.
   */
  plan?: string[];
  acceptance: Criterion[];
  evidence: string;
  /** Log entries without the leading `- `, e.g. `2026-12-15T10:02:11Z filed by extract`. */
  log: string[];
}

// ---- Steps and runs (spec §4.1) ----

export type StepResult =
  | { kind: 'continue' }
  | {
      kind: 'stop';
      reason: string;
      /** The status the exit routine sets instead of `triaged` (ROUTE_SPEC §7). */
      status?: 'discarded' | 'validation' | 'blocked' | 'waiting';
    }
  | { kind: 'abort'; reason: string; detail?: string }
  | {
      kind: 'rewind';
      to: string;
      findings: string;
      /** false: a rewind a person asked for (a sketch revision); it neither counts against nor is stopped by `limits.rewinds`. */
      budget?: false;
    }
  | {
      kind: 'suspend';
      waitingFor: string;
      /** Slack ts of the message the step posted and waits for answers to (ROUTE_SPEC §7). */
      postedAt?: string;
      /** The sketch round the wait is about, when there is one. */
      round?: number;
    };

export interface Step {
  name: string;
  run(ctx: RunContext): Promise<StepResult>;
}

export interface RunEnding {
  kind: 'completed' | 'stopped' | 'aborted' | 'suspended';
  step: string;
  reason: string;
  detail?: string;
  /** A stopped run whose step asked for this status (`stop` with `status`); `blocked`: stopped by a controller request (FAC-28). */
  status?: 'discarded' | 'validation' | 'blocked' | 'waiting';
}

export interface RunContext {
  factory: FactoryConfig;
  project: ProjectConfig;
  channel: Channel;
  thread: { channel: string; threadTs: string };
  tasks: TaskStore;
  agents: AgentRunner;
  run: RunDir;
  /** Thread pipeline only: the ts of the message that triggered the run. */
  mentionTs?: string;
  /** Thread pipeline only: removes the task's queued or waiting job from the dispatcher; true when one was removed. Absent without a dispatcher. */
  cancelJob?: (taskId: string) => boolean;
  /** Thread pipeline only: set by a trigger rule; `controller` uses it without calling its agent. */
  workflow?: RequestType;
  /** Thread pipeline only: set by `controller`. */
  requestType?: RequestType;
  /** Task pipeline only. */
  task?: Task;
  /** Task pipeline only: the task's work directory `<home>/work/<ID>/` (ROUTE_SPEC §3). */
  work?: WorkDir;
  /** Task pipeline only: hands a worker agent's escalation to the controller and waits for its answer (FAC-57). */
  escalate?: (step: string, message: string) => Promise<EscalationAnswer>;
  /** Task pipeline only: aborts when a controller request stops the run (FAC-28). */
  signal?: AbortSignal;
  /** Task pipeline only: the standing order of the `controller` for this task (FACTORY_SPEC §4.2). */
  order?: RunOrder;
  /** Set by `prepare`. */
  workspace?: { path: string; branch: string; baseSha: string };
  /** Set by `prepare` when the worktree already holds an earlier run's code: how that run ended. */
  continued?: { run: number; findings: { from: string; text: string } };
  /** Set by the runner on rewind. */
  findings?: { from: string; text: string };
  rewinds: number;
  /** Set by the runner; what the run has used so far. */
  metrics?: RunMetrics;
}

// ---- Agents (spec §9) ----

/**
 * The built-in tools an agent gets (spec §9.1): `none` no tools; `read` Read, Glob, Grep; `files`
 * those plus Write and Edit; `write` those plus Bash. Every level but `none` needs `cwd`.
 */
export type AgentAccess = 'none' | 'read' | 'files' | 'write';

/**
 * An extra in-process tool for an agent, built with the SDK's `tool()`. Any input schema is
 * accepted: the handler's argument is typed `any`, so a tool with required fields fits the list
 * and the list still fits the SDK's `createSdkMcpServer({ tools })`.
 */
export type SdkTool = Omit<SdkMcpToolDefinition, 'handler'> & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, extra: unknown) => ReturnType<SdkMcpToolDefinition['handler']>;
};

/** How the controller answered a worker's escalation (FAC-57). */
export type EscalationAnswer =
  | { kind: 'reply'; text: string }
  | { kind: 'end'; result: StepResult };

export interface AgentRequest<T> {
  step: string;
  /** The workflow the call runs in; selects the project's per-workflow MCP servers. */
  workflow?: McpWorkflow;
  system: string;
  prompt: string;
  access: AgentAccess;
  cwd?: string;
  /** Extra directories the read tools (Read, Glob, Grep) may reach besides `cwd`; write tools stay inside `cwd`. */
  readRoots?: string[];
  /**
   * The directories the write tools (Write, Edit, NotebookEdit) may reach, instead of `cwd`; the read
   * tools may reach them too.
   */
  writeRoots?: string[];
  /** Extra in-process tools, registered on the `factory` MCP server next to `abort` and allowed. */
  tools?: SdkTool[];
  schema: z.ZodType<T>;
  model: string;
  transcriptPath: string;
  /** Wall-clock budget of the call; default the runner's own. */
  timeoutMs?: number;
  /** Called after each attempt with what it used, however it ended. */
  onAttempt?: (usage: AgentUsage) => void;
  /** Run in a named session. `resume: false` starts session `id`; `resume: true` continues it. */
  session?: { id: string; resume: boolean };
  /** Lets the agent delegate reading to read-only subagents (SURVEY_SPEC.md §2). Needs `cwd`. */
  readers?: { model: string };
  /** The shell may run only read-only git commands (FAC-24). */
  gitReadOnly?: boolean;
  /** Most model turns before the SDK ends the run with `error_max_turns`. */
  maxTurns?: number;
  /** Gives the agent an `escalate` tool in place of `abort`; the call waits for the answer (FAC-57). */
  escalate?: (message: string) => Promise<EscalationAnswer>;
  /** Ends the call as an error `stopped by request` when it aborts (FAC-28). */
  signal?: AbortSignal;
  /** Halts the call once its assistant messages used more tokens (in + out) than this; the result is an error with `budget` (FAC-71). */
  tokenBudget?: number;
}

/**
 * The tool calls of one agent call, collected from its `tool_use` blocks over all attempts (spec §9.1).
 * `tools`, `reads` and `searches` are the main agent's: blocks of messages without a
 * `parent_tool_use_id`.
 */
export interface AgentActivity {
  /** Count of the main agent's tool_use blocks per tool name, over all attempts. */
  tools: Record<string, number>;
  /**
   * Files the agent read, in call order, duplicates kept, as the agent passed them: `Read`
   * file_path values, plus the file arguments of shell commands that read files (`bashReadPaths`).
   */
  reads: string[];
  /** `Grep` and `Glob` calls as `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`, in order. */
  searches: string[];
  /**
   * The reads and searches of the reader agents the call delegated to (SURVEY_SPEC.md §2.3), by the
   * same rules; present once a reader used a tool.
   */
  delegated?: { reads: string[]; searches: string[] };
}

export type AgentResult<T> =
  | {
      kind: 'ok';
      output: T;
      costUsd: number;
      /** The `session_id` the SDK reported; absent when it reported none. */
      sessionId?: string;
      activity: AgentActivity;
    }
  | { kind: 'abort'; reason: string }
  | { kind: 'escalated'; result: StepResult }
  | { kind: 'error'; message: string; budget?: { used: number; limit: number; sessionId?: string } };

export interface AgentRunner {
  run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>;
  /**
   * Compacts the context of a session (FAC-47). Absent on a runner that cannot; `unavailable`
   * when it tried and could not. The caller then starts a new session.
   */
  compact?(req: { sessionId: string; model: string; cwd: string; system: string; transcriptPath: string }): Promise<{ kind: 'ok' } | { kind: 'unavailable'; message: string }>;
}
