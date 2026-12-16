import type { z } from 'zod';
import type { FactoryConfig, ProjectConfig } from './config.js';
import type { Channel } from './channel/channel.js';
import type { TaskStore } from './tasks/store.js';
import type { RunDir } from './runs/rundir.js';
import type { AgentUsage, RunMetrics } from './metrics.js';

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
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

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
  project: string;
  /** `slack:<channel>/<thread-ts>/<message-ts>` */
  source: string;
  description: string;
  acceptance: Criterion[];
  evidence: string;
  /** Log entries without the leading `- `, e.g. `2026-12-15T10:02:11Z filed by extract`. */
  log: string[];
}

// ---- Steps and runs (spec §4.1) ----

export type StepResult =
  | { kind: 'continue' }
  | { kind: 'stop'; reason: string }
  | { kind: 'abort'; reason: string; detail?: string }
  | { kind: 'rewind'; to: string; findings: string }
  | { kind: 'suspend'; waitingFor: string };

export interface Step {
  name: string;
  run(ctx: RunContext): Promise<StepResult>;
}

export interface RunEnding {
  kind: 'completed' | 'stopped' | 'aborted' | 'suspended';
  step: string;
  reason: string;
  detail?: string;
}

export interface RunContext {
  factory: FactoryConfig;
  project: ProjectConfig;
  channel: Channel;
  thread: { channel: string; threadTs: string };
  tasks: TaskStore;
  agents: AgentRunner;
  run: RunDir;
  /** Task pipeline only. */
  task?: Task;
  /** Set by `prepare`. */
  workspace?: { path: string; branch: string; baseSha: string };
  /** Set by the runner on rewind. */
  findings?: { from: string; text: string };
  rewinds: number;
  /** Set by the runner; what the run has used so far. */
  metrics?: RunMetrics;
}

// ---- Agents (spec §9) ----

export type AgentAccess = 'none' | 'read' | 'write';

export interface AgentRequest<T> {
  step: string;
  system: string;
  prompt: string;
  access: AgentAccess;
  cwd?: string;
  schema: z.ZodType<T>;
  model: string;
  transcriptPath: string;
  /** Called after each attempt with what it used, however it ended. */
  onAttempt?: (usage: AgentUsage) => void;
}

export type AgentResult<T> =
  | { kind: 'ok'; output: T; costUsd: number }
  | { kind: 'abort'; reason: string }
  | { kind: 'error'; message: string };

export interface AgentRunner {
  run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>;
}
