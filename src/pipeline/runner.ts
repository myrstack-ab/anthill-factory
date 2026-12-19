import { createRunMetrics, writeMetrics, type RunMetrics } from '../metrics.js';
import type { RunContext, RunEnding, Step, StepResult } from '../types.js';
import { clearSuspended, readSuspended, writeSuspended } from '../work/workdir.js';

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/** The step before which a run may suspend (ROUTE_SPEC §7): no worktree outlives a run. */
export const SUSPEND_LIMIT_STEP = 'prepare';
export const SUSPEND_AFTER_PREPARE = 'suspend after prepare';

export interface RunPipelineOptions {
  /** The name of the step to start at; the steps before it are skipped. Default: the first step. */
  startAt?: string;
  /** Whether a step runs; evaluated just before each step. Default: every step. A step it excludes is not run and gets no timeline entry. */
  includes?: (step: Step) => boolean;
  /** Returns the reason when a stop is requested (FAC-28); asked before and after each step. */
  stopRequested?: () => Promise<string | undefined>;
}

/**
 * Runs the steps in order (spec §4.1) and returns how the run ended. Every
 * executed step adds one entry to the run directory's timeline (`run.json`).
 *
 * - `options.startAt` names the first step to run; the steps before it are
 *   skipped. A name that matches no step ends the run as aborted at that name
 *   with reason `unknown start step: <name>`, no step run.
 * - `options.includes` is asked before each step; an excluded step is skipped, and a `suspended.json`
 *   naming it is deleted.
 * - `continue` moves to the next step; after the last step the run is `completed`.
 * - `stop`, `abort` and `suspend` end the run. A `stop` carrying `status` ends
 *   the run with that `status` on the ending.
 * - `suspend` from the step named `prepare` or any later step becomes an abort
 *   with reason `suspend after prepare` (ROUTE_SPEC §7); the timeline records the abort.
 *   With `ctx.work` set, an accepted `suspend` writes `<work>/suspended.json`
 *   `{ step, waitingFor, postedAt?, round? }`; a step named in an existing
 *   `suspended.json` that returns anything else deletes it.
 * - `rewind` re-enters at the named step (at or before the current one) with
 *   `ctx.findings` set and `ctx.rewinds` incremented. With the budget
 *   (`project.limits.rewinds`) used up it is an abort carrying the findings;
 *   so is a target that names no such step.
 * - A step that throws is an abort with reason `harness error in <step>`; so
 *   is a failure to write or delete `suspended.json`.
 *
 * `ctx.findings` is cleared once the rewind's target step has run.
 * The run's metrics are in `ctx.metrics` and, however the run ends, in `metrics.json` (spec §4.4).
 */
export async function runPipeline(steps: Step[], ctx: RunContext, options: RunPipelineOptions = {}): Promise<RunEnding> {
  const metrics = createRunMetrics();
  ctx.metrics = metrics;
  let ending: RunEnding | undefined;
  try {
    ending = await runSteps(steps, ctx, metrics, options);
    return ending;
  } finally {
    await writeMetrics(ctx, metrics, ending?.kind ?? 'aborted');
  }
}

async function runSteps(steps: Step[], ctx: RunContext, metrics: RunMetrics, options: RunPipelineOptions): Promise<RunEnding> {
  let index = 0;
  if (options.startAt !== undefined) {
    index = steps.findIndex((s) => s.name === options.startAt);
    if (index < 0) return { kind: 'aborted', step: options.startAt, reason: `unknown start step: ${options.startAt}` };
  }
  const suspendLimit = steps.findIndex((s) => s.name === SUSPEND_LIMIT_STEP);
  let last = '';
  let findingsFor = -1;

  while (index < steps.length) {
    const step = steps[index]!;
    if (options.includes !== undefined && !options.includes(step)) {
      if (ctx.work !== undefined) {
        try {
          if ((await readSuspended(ctx.work))?.step === step.name) await clearSuspended(ctx.work);
        } catch (err) {
          return { kind: 'aborted', step: step.name, reason: `harness error in ${step.name}`, detail: errorText(err) };
        }
      }
      index += 1;
      continue;
    }
    if (options.stopRequested !== undefined) {
      const reason = await options.stopRequested();
      if (reason !== undefined) return { kind: 'stopped', step: step.name, reason, status: 'blocked' };
    }
    last = step.name;
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    metrics.startStep(step.name);

    let result: StepResult;
    try {
      result = await step.run(ctx);
    } catch (err) {
      result = { kind: 'abort', reason: `harness error in ${step.name}`, detail: errorText(err) };
    }

    if (options.stopRequested !== undefined) {
      const reason = await options.stopRequested();
      const finished =
        (result.kind === 'continue' && index === steps.length - 1) ||
        (result.kind === 'stop' && (result.status === 'discarded' || result.status === 'validation'));
      if (reason !== undefined && !finished) result = { kind: 'stop', reason, status: 'blocked' };
    }

    metrics.endStep(step.name);
    if (index === findingsFor) {
      delete ctx.findings;
      findingsFor = -1;
    }

    let target = -1;
    if (result.kind === 'rewind') {
      const { to, findings } = result;
      target = steps.findIndex((s) => s.name === to);
      if (target < 0 || target > index) {
        result = { kind: 'abort', reason: `unknown rewind target: ${to}`, detail: findings };
      } else if (result.budget !== false && ctx.rewinds >= ctx.project.limits.rewinds) {
        result = {
          kind: 'abort',
          reason: `rewind limit reached (${ctx.project.limits.rewinds}) at ${step.name}`,
          detail: findings,
        };
      }
    }

    if (result.kind === 'suspend' && suspendLimit >= 0 && index >= suspendLimit) {
      result = { kind: 'abort', reason: SUSPEND_AFTER_PREPARE, detail: `waiting for: ${result.waitingFor}` };
    }

    if (ctx.work !== undefined) {
      const work = ctx.work;
      try {
        if (result.kind === 'suspend') {
          await writeSuspended(work, {
            step: step.name,
            waitingFor: result.waitingFor,
            ...(result.postedAt !== undefined ? { postedAt: result.postedAt } : {}),
            ...(result.round !== undefined ? { round: result.round } : {}),
          });
        } else if ((await readSuspended(work))?.step === step.name) {
          await clearSuspended(work);
        }
      } catch (err) {
        result = { kind: 'abort', reason: `harness error in ${step.name}`, detail: errorText(err) };
      }
    }

    await ctx.run.appendTimeline({ step: step.name, result, startedAt, ms: Math.round(performance.now() - t0) });

    switch (result.kind) {
      case 'continue':
        index += 1;
        break;
      case 'rewind':
        ctx.findings = { from: step.name, text: result.findings };
        if (result.budget !== false) ctx.rewinds += 1;
        metrics.recordRewind(result.to);
        findingsFor = target;
        index = target;
        break;
      case 'stop':
        return {
          kind: 'stopped',
          step: step.name,
          reason: result.reason,
          ...(result.status !== undefined ? { status: result.status } : {}),
        };
      case 'suspend':
        return { kind: 'suspended', step: step.name, reason: result.waitingFor };
      case 'abort':
        return {
          kind: 'aborted',
          step: step.name,
          reason: result.reason,
          ...(result.detail !== undefined ? { detail: result.detail } : {}),
        };
    }
  }

  return { kind: 'completed', step: last, reason: 'completed' };
}
