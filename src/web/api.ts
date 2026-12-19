/** The JSON contract of the dashboard API (`GET /api/v1/overview`). Types only: the browser code imports it too. */

export type TaskState =
  | 'running' | 'queued' | 'waiting' | 'blocked' | 'refused'
  | 'crashed' | 'dry-run' | 'inconsistent' | 'unreadable'
  | 'pr-open' | 'done' | 'discarded';

export interface TaskOverview {
  id: string;
  title: string;
  project?: string;
  type?: 'bug' | 'feature' | 'tweak';
  state: TaskState;
  /** Set = the task is flagged as needing action. */
  attention?: { reason: string; action: string };
  /** Latest run number. */
  run?: number;
  /** Running: the current step (inferred); otherwise where the last run ended. */
  step?: string;
  /** Position of `step` in the task's flow, when listed. */
  progress?: { at: number; of: number };
  /** ISO timestamp. */
  updatedAt?: string;
  /** https only. */
  threadUrl?: string;
  prUrl?: string;
}

export interface Overview {
  generatedAt: string;
  ongoing: TaskOverview[];
  completed: TaskOverview[];
}

export interface ApiError {
  error: string;
}

/** One line of a task's log; `at` is the ISO time when the line starts with one. */
export interface LogEvent {
  at?: string;
  text: string;
}

export interface RunTimelineEntry {
  step: string;
  /** The `StepResult` kind. */
  result: string;
  reason?: string;
  startedAt: string;
  ms: number;
}

export interface RunDetail {
  run: number;
  state: 'running' | 'completed' | 'stopped' | 'aborted' | 'suspended' | 'crashed' | 'unreadable';
  step?: string;
  reason?: string;
  detail?: string;
  timeline: RunTimelineEntry[];
  prUrl?: string;
  branch?: string;
  baseSha?: string;
  costUsd?: number;
  durationMs?: number;
  /** Names of the run's `*.json` artifacts, minus `run.json`. */
  artifacts: string[];
}

/** The parsed task file. */
export interface TaskFields {
  id: string;
  title: string;
  type: 'bug' | 'feature' | 'tweak';
  status: string;
  auto?: boolean;
  flow?: string;
  sketch?: string;
  signoff?: boolean;
  ideation?: boolean;
  unsupervised?: boolean;
  after?: string[];
  project: string;
  source: string;
  issue?: string;
  description: string;
  plan: string[];
  acceptance: { n: number; method: string; text: string }[];
  evidence: string;
  log: LogEvent[];
}

/** `GET /api/v1/tasks/:id` */
export interface TaskDetail {
  generatedAt: string;
  summary: TaskOverview;
  /** Absent when the task file exists but cannot be parsed. */
  task?: TaskFields;
  /** Newest first. */
  runs: RunDetail[];
}
