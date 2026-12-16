import { createRunMetrics, writeMetrics, type RunMetrics } from '../metrics.js';
import type { RunContext, RunEnding, Step, StepResult } from '../types.js';

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/**
 * Runs the steps in order (spec §4.1) and returns how the run ended. Every
 * executed step adds one entry to the run directory's timeline (`run.json`).
 *
 * - `continue` moves to the next step; after the last step the run is `completed`.
 * - `stop`, `abort` and `suspend` end the run.
 * - `rewind` re-enters at the named step (at or before the current one) with
 *   `ctx.findings` set and `ctx.rewinds` incremented. With the budget
 *   (`project.limits.rewinds`) used up it is an abort carrying the findings;
 *   so is a target that names no such step.
 * - A step that throws is an abort with reason `harness error in <step>`.
 *
 * `ctx.findings` is cleared once the rewind's target step has run.
 * The run's metrics are in `ctx.metrics` and, however the run ends, in `metrics.json` (spec §4.4).
 */
export async function runPipeline(steps: Step[], ctx: RunContext): Promise<RunEnding> {
  const metrics = createRunMetrics();
  ctx.metrics = metrics;
  let ending: RunEnding | undefined;
  try {
    ending = await runSteps(steps, ctx, metrics);
    return ending;
  } finally {
    await writeMetrics(ctx, metrics, ending?.kind ?? 'aborted');
  }
}

async function runSteps(steps: Step[], ctx: RunContext, metrics: RunMetrics): Promise<RunEnding> {
  let index = 0;
  let last = '';
  let findingsFor = -1;

  while (index < steps.length) {
    const step = steps[index]!;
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
      } else if (ctx.rewinds >= ctx.project.limits.rewinds) {
        result = {
          kind: 'abort',
          reason: `rewind limit reached (${ctx.project.limits.rewinds}) at ${step.name}`,
          detail: findings,
        };
      }
    }

    await ctx.run.appendTimeline({ step: step.name, result, startedAt, ms: Math.round(performance.now() - t0) });

    switch (result.kind) {
      case 'continue':
        index += 1;
        break;
      case 'rewind':
        ctx.findings = { from: step.name, text: result.findings };
        ctx.rewinds += 1;
        metrics.recordRewind(result.to);
        findingsFor = target;
        index = target;
        break;
      case 'stop':
        return { kind: 'stopped', step: step.name, reason: result.reason };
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
