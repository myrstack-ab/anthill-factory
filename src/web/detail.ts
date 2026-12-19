/** Reads one task's file and run directories for the detail page. It never writes. */
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FactoryConfig } from '../config.js';
import { isRunLive } from '../runs/diagnosis.js';
import { openRunDir } from '../runs/rundir.js';
import { createTaskStore } from '../tasks/store.js';
import type { RunEnding } from '../types.js';
import type { LogEvent, RunDetail, TaskDetail, TaskFields } from './api.js';
import { classify } from './overview.js';

/** The only ids that reach a path: `<prefix>-<n>`. */
export const TASK_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

function logEvent(text: string): LogEvent {
  const m = /^(\S+)\s+(.*)$/.exec(text);
  if (m !== null && !Number.isNaN(Date.parse(m[1]!))) return { at: m[1]!, text: m[2]! };
  return { text };
}

async function readRun(home: string, id: string, run: number, newest: boolean, live: boolean): Promise<RunDetail> {
  const path = join(home, 'runs', id, String(run));
  try {
    const dir = await openRunDir(path);
    const timeline = (await dir.timeline()).map((e) => {
      const r = e.result as unknown as Record<string, unknown>;
      const reason = [r.reason, r.findings, r.waitingFor].find((v) => typeof v === 'string');
      return {
        step: e.step,
        result: e.result.kind,
        ...(reason === undefined ? {} : { reason: reason as string }),
        startedAt: e.startedAt,
        ms: e.ms,
      };
    });
    const out: RunDetail = { run, state: 'crashed', timeline, artifacts: [] };
    if (await dir.has('ending')) {
      const ending = await dir.read<RunEnding>('ending');
      out.state = ending.kind;
      out.step = ending.step;
      out.reason = ending.reason;
      if (ending.detail !== undefined) out.detail = ending.detail;
    } else if (newest && live) {
      out.state = 'running';
    } else {
      const last = timeline.at(-1);
      out.step = last?.step ?? 'start';
      out.reason = last === undefined ? 'the factory stopped before a step finished' : `the factory stopped after the step ${last.step}`;
    }
    if (await dir.has('pr')) {
      const pr = await dir.read<{ url?: unknown }>('pr');
      if (typeof pr.url === 'string') out.prUrl = pr.url;
    }
    if (await dir.has('workspace')) {
      const ws = await dir.read<{ branch?: unknown; baseSha?: unknown }>('workspace');
      if (typeof ws.branch === 'string') out.branch = ws.branch;
      if (typeof ws.baseSha === 'string') out.baseSha = ws.baseSha;
    }
    if (await dir.has('metrics')) {
      const totals = (await dir.read<{ totals?: { costUsd?: unknown; durationMs?: unknown } }>('metrics')).totals;
      if (typeof totals?.costUsd === 'number') out.costUsd = totals.costUsd;
      if (typeof totals?.durationMs === 'number') out.durationMs = totals.durationMs;
    }
    out.artifacts = (await readdir(path))
      .filter((n) => n.endsWith('.json') && n !== 'run.json')
      .map((n) => n.slice(0, -5))
      .sort();
    return out;
  } catch {
    return { run, state: 'unreadable', timeline: [], artifacts: [] };
  }
}

/** The task's detail, or undefined when the id is malformed or the task file does not exist. */
export async function readTaskDetail(
  factory: Pick<FactoryConfig, 'home' | 'taskPrefix'>,
  id: string,
  now: () => Date = () => new Date(),
): Promise<TaskDetail | undefined> {
  if (!TASK_ID.test(id)) return undefined;
  const { home } = factory;
  if (!existsSync(join(home, 'tasks', `${id}.md`))) return undefined;
  const summary = await classify(factory, id);
  let task: TaskFields | undefined;
  try {
    const t = await createTaskStore(home, factory.taskPrefix).read(id);
    task = {
      id: t.id,
      title: t.title,
      type: t.type,
      status: t.status,
      ...(t.auto === undefined ? {} : { auto: t.auto }),
      ...(t.flow === undefined ? {} : { flow: t.flow }),
      ...(t.sketch === undefined ? {} : { sketch: t.sketch }),
      ...(t.signoff === undefined ? {} : { signoff: t.signoff }),
      ...(t.ideation === undefined ? {} : { ideation: t.ideation }),
      ...(t.unsupervised === undefined ? {} : { unsupervised: t.unsupervised }),
      ...(t.after === undefined ? {} : { after: t.after }),
      project: t.project,
      source: t.source,
      ...(t.issue === undefined ? {} : { issue: t.issue }),
      description: t.description,
      plan: t.plan ?? [],
      acceptance: t.acceptance.map((c) => ({ n: c.n, method: c.method, text: c.text })),
      evidence: t.evidence,
      log: t.log.map(logEvent),
    };
  } catch {
    task = undefined;
  }
  const runs: RunDetail[] = [];
  const base = join(home, 'runs', id);
  if (existsSync(base)) {
    const numbers = (await readdir(base)).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => b - a);
    const live = numbers.length > 0 && (await isRunLive(home, id).catch(() => false));
    for (const [i, n] of numbers.entries()) runs.push(await readRun(home, id, n, i === 0, live));
  }
  return { generatedAt: now().toISOString(), summary, ...(task === undefined ? {} : { task }), runs };
}
