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
