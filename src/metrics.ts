import { processLog } from './log.js';
import type { RunContext, RunEnding } from './types.js';

// The per-run metrics facade (spec §4.4): the one place run metrics are recorded. It writes a file
// per run; it is an interim stand-in for OpenTelemetry, which can replace it behind this interface.

/** What one agent run (one attempt at a step's request) used. Token counts include cached input. */
export interface AgentUsage {
  /** 1, or 2 for the retry after an output that failed the schema. */
  attempt: number;
  /** The input context of the first model call; null when the model reported no usage. */
  startTokens: number | null;
  /** The context after the last model call: its input plus its output; null as above. */
  endTokens: number | null;
  /** All input tokens: `uncachedIn + cacheReadIn + cacheWriteIn`. */
  tokensIn: number;
  /** Input tokens neither read from nor written to the prompt cache (`input_tokens`). */
  uncachedIn: number;
  /** Input tokens read from the prompt cache (`cache_read_input_tokens`). */
  cacheReadIn: number;
  /** Input tokens written to the prompt cache (`cache_creation_input_tokens`). */
  cacheWriteIn: number;
  tokensOut: number;
  /** The SDK's cost estimate; null when the agent run ended without reporting one (a timeout, a crash). */
  costUsd: number | null;
  /** Tool calls the agent made in this attempt, every tool counted. */
  toolCalls: number;
  /** `Read` calls the agent made in this attempt. */
  readCalls: number;
  /** True when the attempt continued an earlier agent session (SDK `resume`). */
  resumed: boolean;
  /** Reader agents the main agent started in this attempt: its `Agent` tool calls (SURVEY_SPEC.md §2.3). */
  readerCalls: number;
  /**
   * The readers' share of `costUsd`: the SDK's cost of every model other than the request's; null
   * when the attempt reported no per-model usage.
   */
  readerCostUsd: number | null;
}

/** One step of a run, all its executions together. */
export interface StepMetrics {
  step: string;
  /** Start of the first execution, UTC ISO. */
  startedAt: string;
  /** End of the last execution; null while the step runs. */
  endedAt: string | null;
  /** Time spent in the step, summed over its executions. */
  durationMs: number;
  executions: number;
  /** Rewinds into the step plus schema-validation retries of its agent. */
  retries: number;
  /** `startTokens` of the first agent run and `endTokens` of the last; null for a step without an agent. */
  startTokens: number | null;
  endTokens: number | null;
  tokensIn: number;
  uncachedIn: number;
  cacheReadIn: number;
  cacheWriteIn: number;
  tokensOut: number;
  costUsd: number;
  toolCalls: number;
  readCalls: number;
  /** Reader agents started, summed over the agent runs. */
  readerCalls: number;
  /** The readers' cost, summed over the agent runs (a run without one counts 0). */
  readerCostUsd: number;
  agentRuns: AgentUsage[];
}

export interface MetricsSnapshot {
  steps: StepMetrics[];
  /** The whole run: `durationMs` is wall-clock time; without `costComplete`, `costUsd` is a lower bound. */
  totals: Pick<StepMetrics, 'durationMs' | 'retries' | 'tokensIn' | 'tokensOut' | 'costUsd'> & { startedAt: string; endedAt: string; costComplete: boolean };
}

export interface RunMetrics {
  startStep(step: string): void;
  endStep(step: string): void;
  recordRewind(step: string): void;
  recordAgent(step: string, usage: AgentUsage): void;
  snapshot(): MetricsSnapshot;
}

/** Records one run's metrics in memory. `now` is the clock in epoch ms. */
export function createRunMetrics(now: () => number = Date.now): RunMetrics {
  interface Entry { first: number; opened?: number | undefined; last: number; ms: number; executions: number; retries: number; agentRuns: AgentUsage[] }
  const entries = new Map<string, Entry>();
  const runStart = now();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const sum = <T>(items: T[], value: (item: T) => number): number => items.reduce((total, item) => total + value(item), 0);
  const entry = (step: string): Entry => {
    const found = entries.get(step) ?? { first: now(), last: now(), ms: 0, executions: 0, retries: 0, agentRuns: [] };
    entries.set(step, found);
    return found;
  };

  return {
    startStep(step) {
      const e = entry(step);
      e.opened = now();
      e.executions += 1;
    },
    endStep(step) {
      const e = entry(step);
      e.last = now();
      e.ms += e.last - (e.opened ?? e.last);
      e.opened = undefined;
    },
    recordRewind(step) {
      entry(step).retries += 1;
    },
    recordAgent(step, usage) {
      const e = entry(step);
      e.agentRuns.push(usage);
      if (usage.attempt > 1) e.retries += 1;
    },
    snapshot() {
      const end = now();
      const steps = [...entries].map(([step, e]): StepMetrics => ({
        step,
        startedAt: iso(e.first),
        endedAt: e.opened === undefined ? iso(e.last) : null,
        durationMs: e.ms + (e.opened === undefined ? 0 : end - e.opened),
        executions: e.executions,
        retries: e.retries,
        startTokens: e.agentRuns[0]?.startTokens ?? null,
        endTokens: e.agentRuns.at(-1)?.endTokens ?? null,
        tokensIn: sum(e.agentRuns, (run) => run.tokensIn),
        uncachedIn: sum(e.agentRuns, (run) => run.uncachedIn),
        cacheReadIn: sum(e.agentRuns, (run) => run.cacheReadIn),
        cacheWriteIn: sum(e.agentRuns, (run) => run.cacheWriteIn),
        tokensOut: sum(e.agentRuns, (run) => run.tokensOut),
        costUsd: sum(e.agentRuns, (run) => run.costUsd ?? 0),
        toolCalls: sum(e.agentRuns, (run) => run.toolCalls),
        readCalls: sum(e.agentRuns, (run) => run.readCalls),
        readerCalls: sum(e.agentRuns, (run) => run.readerCalls ?? 0),
        readerCostUsd: sum(e.agentRuns, (run) => run.readerCostUsd ?? 0),
        agentRuns: [...e.agentRuns],
      }));
      const totals = {
        startedAt: iso(runStart),
        endedAt: iso(end),
        durationMs: end - runStart,
        retries: sum(steps, (s) => s.retries),
        tokensIn: sum(steps, (s) => s.tokensIn),
        tokensOut: sum(steps, (s) => s.tokensOut),
        costUsd: sum(steps, (s) => s.costUsd),
        costComplete: steps.every((s) => s.agentRuns.every((run) => run.costUsd !== null)),
      };
      return { steps, totals };
    },
  };
}

/** Writes the run's `metrics.json`. A failure is logged and never fails the run. */
export async function writeMetrics(ctx: RunContext, metrics: RunMetrics, ending: RunEnding['kind']): Promise<void> {
  try {
    const about = { taskId: ctx.task?.id ?? null, type: ctx.task?.type ?? null, project: ctx.project.name, ending };
    await ctx.run.write('metrics', { ...about, ...metrics.snapshot() });
  } catch (err) {
    processLog().error(`metrics not written: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 3600) return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** The metrics lines appended to the message concluding a run; empty without metrics. A step still running is left out. */
export function metricsSummary(metrics: RunMetrics | undefined): string {
  if (metrics === undefined) return '';
  const { steps, totals } = metrics.snapshot();
  const count = (n: number): string => n.toLocaleString('en-US');
  const retries = (n: number): string => `${n} ${n === 1 ? 'retry' : 'retries'}`;
  const tokens = `${count(totals.tokensIn + totals.tokensOut)} tokens (${count(totals.tokensIn)} in, ${count(totals.tokensOut)} out)`;
  const cost = `${totals.costComplete ? 'approx.' : 'at least'} $${totals.costUsd.toFixed(2)}`;
  const perStep = steps
    .filter((s) => s.endedAt !== null)
    .map((s) => `${s.step} ${duration(s.durationMs)}${s.retries > 0 ? ` (${retries(s.retries)})` : ''}`);
  return `\nRun metrics: ${duration(totals.durationMs)}, ${tokens}, ${cost}, ${retries(totals.retries)}\nSteps: ${perStep.join(', ')}`;
}
