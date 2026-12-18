import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionStrategy } from '../src/config.js';
import type { RunEnding } from '../src/types.js';
import { failedChecksIn } from './faults.js';
import type { CacheTtl, Scenario } from './scenarios.js';
import { distinctReads, readTranscript } from './transcripts.js';
import type { ModelUsage, Transcript } from './transcripts.js';

// The case result (EVAL_SPEC.md B6): built from each run's metrics.json, run.json and agent
// transcripts. `buildCaseResult` is pure; `readRunData` reads a case's run directories.

export interface StepTotals {
  calls: number;
  resumed: number;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  uncachedIn: number;
  cacheReadIn: number;
  cacheWriteIn: number;
  toolCalls: number;
  readCalls: number;
  distinctReads: number;
  /** Reads of a file already read by an earlier call of the same step. */
  rereads: number;
  durationMs: number;
}

export interface PerCall {
  step: string;
  run: number;
  /** 1-based position among the case's calls of the step. */
  attempt: number;
  resumed: boolean;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  readCalls: number;
  /** Reader agents the call started (SURVEY_SPEC.md §2.3). */
  readerCalls: number;
  /** The reader agents' cost; null when the transcript does not tell it. */
  readerCostUsd: number | null;
  rereads: number;
  /** Cache-read input tokens of the call's first model call. */
  firstCacheReadIn: number;
  model: string;
  /** The call's per-model usage with the SDK's cost (the result message's `modelUsage`); the report fits prices to it. */
  models: ModelUsage[];
}

export interface FinalVerification {
  build: boolean;
  test: boolean;
  checks: Record<string, boolean>;
}

export interface CaseResult {
  scenario: string;
  strategy: SessionStrategy;
  cacheTtl: CacheTtl;
  /** The patch applied on top of the fixture's base commit (`self.patch` for `self`); null for none. */
  fixturePatch: string | null;
  repeat: number;
  startedAt: string;
  endedAt: string;
  wallMs: number;
  ending: RunEnding['kind'] | 'none';
  endingStep: string;
  endingReason: string;
  /** Task pipeline runs (1 + suspensions resumed). */
  runs: number;
  planRounds: number;
  implementAttempts: number;
  /** Rewinds into `implement`; organic: its findings name no hidden check. */
  rewinds: { from: string; organic: boolean }[];
  faultsTriggered: string[];
  faultsNotTriggered: string[];
  final: FinalVerification;
  totals: { costUsd: number; costComplete: boolean; tokensIn: number; tokensOut: number; uncachedIn: number; cacheReadIn: number; cacheWriteIn: number; durationMs: number };
  steps: Record<string, StepTotals>;
  perCall: PerCall[];
  harnessError?: string;
}

/** What one run directory holds, as read from disk; every part may be missing. */
export interface RunData {
  n: number;
  metrics: unknown;
  timeline: unknown;
  /** `round` of the run's `plan` artifact; null without one. */
  planRound: number | null;
  /** Agent transcripts by step name (`agent-<step>.jsonl`). */
  transcripts: Record<string, Transcript>;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Reads `<home>/runs/<taskId>/<n>/` for every n, in order. */
export async function readRunData(home: string, taskId: string): Promise<RunData[]> {
  const base = join(home, 'runs', taskId);
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const runs: RunData[] = [];
  for (const n of names.filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b)) {
    const dir = join(base, String(n));
    const files = await readdir(dir).catch(() => [] as string[]);
    const transcripts: Record<string, Transcript> = {};
    for (const file of files) {
      const match = /^agent-(.+)\.jsonl$/.exec(file);
      if (match !== null) transcripts[match[1]!] = await readTranscript(join(dir, file));
    }
    const plan = await readJson(join(dir, 'plan.json'));
    runs.push({
      n,
      metrics: await readJson(join(dir, 'metrics.json')),
      timeline: await readJson(join(dir, 'run.json')),
      planRound: isObject(plan) && typeof plan.round === 'number' ? plan.round : null,
      transcripts,
    });
  }
  return runs;
}

function emptyStep(): StepTotals {
  return { calls: 0, resumed: 0, costUsd: 0, tokensIn: 0, tokensOut: 0, uncachedIn: 0, cacheReadIn: 0, cacheWriteIn: 0, toolCalls: 0, readCalls: 0, distinctReads: 0, rereads: 0, durationMs: 0 };
}

export interface CaseInput {
  scenario: Scenario;
  strategy: SessionStrategy;
  cacheTtl: CacheTtl;
  fixturePatch: string | null;
  repeat: number;
  startedAt: string;
  endedAt: string;
  /** The ending of every pipeline run, in order. */
  endings: RunEnding[];
  runs: RunData[];
  final: FinalVerification;
  harnessError?: string;
}

/** The case result of EVAL_SPEC.md B6. */
export function buildCaseResult(input: CaseInput): CaseResult {
  const steps: Record<string, StepTotals> = {};
  const step = (name: string): StepTotals => (steps[name] ??= emptyStep());
  const totals = { costUsd: 0, costComplete: true, tokensIn: 0, tokensOut: 0, uncachedIn: 0, cacheReadIn: 0, cacheWriteIn: 0, durationMs: 0 };
  const rewinds: CaseResult['rewinds'] = [];
  const triggered: string[] = [];
  const perCall: PerCall[] = [];
  const everRead = new Map<string, Set<string>>();
  const callCount = new Map<string, number>();
  let planRounds = 0;
  let implementAttempts = 0;

  for (const run of input.runs) {
    // ---- metrics.json ----
    const metrics = isObject(run.metrics) ? run.metrics : {};
    const resumedByStep = new Map<string, boolean[]>();
    for (const s of arr(metrics.steps)) {
      if (!isObject(s) || typeof s.step !== 'string') continue;
      const t = step(s.step);
      const agentRuns = arr(s.agentRuns).filter(isObject);
      t.calls += agentRuns.length;
      t.resumed += agentRuns.filter((r) => r.resumed === true).length;
      t.costUsd += num(s.costUsd);
      t.tokensIn += num(s.tokensIn);
      t.tokensOut += num(s.tokensOut);
      t.uncachedIn += num(s.uncachedIn);
      t.cacheReadIn += num(s.cacheReadIn);
      t.cacheWriteIn += num(s.cacheWriteIn);
      t.toolCalls += num(s.toolCalls);
      t.readCalls += num(s.readCalls);
      t.durationMs += num(s.durationMs);
      totals.uncachedIn += num(s.uncachedIn);
      totals.cacheReadIn += num(s.cacheReadIn);
      totals.cacheWriteIn += num(s.cacheWriteIn);
      resumedByStep.set(s.step, agentRuns.map((r) => r.resumed === true));
      if (s.step === 'implement') implementAttempts += agentRuns.filter((r) => num(r.attempt) <= 1).length;
    }
    const runTotals = isObject(metrics.totals) ? metrics.totals : {};
    totals.costUsd += num(runTotals.costUsd);
    totals.tokensIn += num(runTotals.tokensIn);
    totals.tokensOut += num(runTotals.tokensOut);
    totals.durationMs += num(runTotals.durationMs);
    if (runTotals.costComplete === false || !isObject(run.metrics)) totals.costComplete = false;
    if (run.planRound !== null) planRounds = Math.max(planRounds, run.planRound);

    // ---- run.json: rewinds into implement, and aborts carrying findings ----
    const stepOrder: string[] = [];
    for (const entry of arr(run.timeline)) {
      if (!isObject(entry) || !isObject(entry.result)) continue;
      const from = typeof entry.step === 'string' ? entry.step : '?';
      if (!stepOrder.includes(from)) stepOrder.push(from);
      const result = entry.result;
      const text = typeof result.findings === 'string' ? result.findings : typeof result.detail === 'string' ? result.detail : '';
      for (const id of failedChecksIn(text)) if (!triggered.includes(id)) triggered.push(id);
      if (result.kind === 'rewind' && result.to === 'implement') rewinds.push({ from, organic: failedChecksIn(text).length === 0 });
    }

    // ---- transcripts: reads and per-call detail ----
    const names = Object.keys(run.transcripts).sort((a, b) => rank(stepOrder, a) - rank(stepOrder, b) || a.localeCompare(b));
    for (const name of names) {
      const calls = run.transcripts[name]!.calls;
      const seen = everRead.get(name) ?? new Set<string>();
      everRead.set(name, seen);
      const resumedFlags = resumedByStep.get(name);
      const aligned = resumedFlags !== undefined && resumedFlags.length === calls.length;
      calls.forEach((call, i) => {
        const rereads = call.reads.filter((r) => seen.has(r.key)).length;
        const attempt = (callCount.get(name) ?? 0) + 1;
        callCount.set(name, attempt);
        const earlierSession = perCall.some((p) => p.step === name && call.sessionId !== null && sessions.get(p) === call.sessionId);
        const record: PerCall = {
          step: name,
          run: run.n,
          attempt,
          resumed: aligned ? resumedFlags[i]! : earlierSession,
          costUsd: call.costUsd ?? 0,
          tokensIn: call.usage.tokensIn,
          tokensOut: call.usage.tokensOut,
          readCalls: call.readCalls,
          readerCalls: call.readerCalls,
          readerCostUsd: call.readerCostUsd,
          rereads,
          firstCacheReadIn: call.firstCacheReadIn,
          model: call.model ?? '',
          models: call.models,
        };
        sessions.set(record, call.sessionId);
        perCall.push(record);
        step(name).rereads += rereads;
        for (const key of distinctReads(call)) seen.add(key);
      });
    }
  }
  for (const [name, seen] of everRead) step(name).distinctReads = seen.size;

  const last = input.endings.at(-1);
  const result: CaseResult = {
    scenario: input.scenario.id,
    strategy: input.strategy,
    cacheTtl: input.cacheTtl,
    fixturePatch: input.fixturePatch,
    repeat: input.repeat,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    wallMs: Math.max(0, Date.parse(input.endedAt) - Date.parse(input.startedAt)),
    ending: last?.kind ?? 'none',
    endingStep: last?.step ?? '',
    endingReason: last?.reason ?? '',
    runs: input.endings.length,
    planRounds,
    implementAttempts,
    rewinds,
    faultsTriggered: triggered,
    faultsNotTriggered: input.scenario.checks.map((c) => c.id).filter((id) => !triggered.includes(id)),
    final: input.final,
    totals,
    steps,
    perCall,
  };
  if (input.harnessError !== undefined) result.harnessError = input.harnessError;
  return result;
}

/** Session ids of the per-call records built so far (kept off the record itself). */
const sessions = new WeakMap<PerCall, string | null>();

function rank(order: string[], name: string): number {
  const i = order.indexOf(name);
  return i < 0 ? order.length : i;
}
