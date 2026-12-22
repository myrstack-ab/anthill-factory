import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import type { AcceptKind } from '../config.js';
import { exec } from '../exec.js';
import { chromiumAvailable } from '../render/render.js';
import { createDetachedWorktree, git, removeWorktree, repoPath, revParse } from '../git/workspace.js';
import { implementerOf } from '../types.js';
import type { RunContext, Step, StepResult, Task } from '../types.js';
import { readIntentSlot } from '../work/slots.js';
import { requireTaskAndWorkspace } from './gates.js';

// ---- Agent outputs ----

/** The `accept-plan` agent's answer: user-level scenarios written from the intent and the criteria alone. */
export const acceptPlanSchema = z.object({
  scenarios: z.array(
    z.object({
      id: z.string().describe('Short id, S1, S2, …'),
      title: z.string(),
      // Plain numbers: an integer type adds numeric bounds to the JSON Schema sent to the SDK.
      criteria: z.array(z.number()).describe('Numbers of the acceptance criteria the scenario exercises.'),
      setup: z.string().describe('What must exist before the steps: data, files, a started program.'),
      steps: z.array(z.string()).describe('What the user does, in order, in their own terms.'),
      expected: z.string().describe('What the user observes when the task is done right.'),
    }),
  ),
  notes: z.string().describe('Anything the tester needs to know, or why some intent cannot be exercised as a user.'),
});
export type AcceptPlanOutput = z.infer<typeof acceptPlanSchema>;

export const ACCEPT_VERDICTS = ['pass', 'fail', 'blocked'] as const;
export type AcceptVerdict = (typeof ACCEPT_VERDICTS)[number];

/** The `accept` agent's answer: one result per planned scenario. */
export const acceptResultSchema = z.object({
  scenarios: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(ACCEPT_VERDICTS),
      observed: z.string().describe('What actually happened, concretely (output, status, page text).'),
      evidence: z.array(z.string()).describe('Paths of the evidence files under the evidence directory, and short quotes.'),
    }),
  ),
  summary: z.string(),
});
export type AcceptResultOutput = z.infer<typeof acceptResultSchema>;

// ---- Artifacts ----

/** The `accept-plan` artifact; a rewind reuses it, so the bar does not move after the code is seen. */
export interface AcceptPlanArtifact {
  scenarios: AcceptPlanOutput['scenarios'];
  notes: string;
  /** `<run>/acceptance-plan.md` */
  file: string;
}

export interface AcceptScenarioResult {
  id: string;
  title: string;
  criteria: number[];
  steps: string[];
  expected: string;
  verdict: AcceptVerdict;
  observed: string;
  evidence: string[];
}

/** The `accept` artifact (FACTORY_SPEC §7.6). */
export interface AcceptArtifact {
  /** `skipped`: the project turned the step off. */
  verdict: AcceptVerdict | 'skipped';
  kind?: AcceptKind;
  /** Why the step skipped, or why the whole test is blocked; absent otherwise. */
  reason?: string;
  scenarios: AcceptScenarioResult[];
  summary: string;
  /** Absolute path of the evidence directory. */
  evidenceDir?: string;
  /** The program the step started from `accept.start`, when there is one. */
  server?: { command: string; url?: string; port: number; ready: boolean; log: string };
  /** What the step tidied after the agent: processes it killed, changes it dropped. */
  cleanup: string[];
}

/** Findings prefix of a failed acceptance test. */
export const ACCEPT_FAILED = 'acceptance test failed';
/** The reason of a test with no scenario. */
export const ACCEPT_NO_SCENARIOS = 'the plan has no scenario';
/** Observed text of a planned scenario the tester did not report. */
export const ACCEPT_NOT_REPORTED = 'not reported by the tester';

/**
 * Merges the plan with the tester's results and decides the overall verdict: `fail` when any
 * scenario failed, else `blocked` when any is blocked or unreported (or there is none), else `pass`.
 */
export function acceptVerdict(
  plan: AcceptPlanOutput['scenarios'],
  results: AcceptResultOutput['scenarios'],
): { verdict: AcceptVerdict; scenarios: AcceptScenarioResult[] } {
  const scenarios = plan.map((s): AcceptScenarioResult => {
    const r = results.find((x) => x.id.trim() === s.id.trim());
    return {
      id: s.id,
      title: s.title,
      criteria: s.criteria,
      steps: s.steps,
      expected: s.expected,
      verdict: r?.verdict ?? 'blocked',
      observed: r?.observed ?? ACCEPT_NOT_REPORTED,
      evidence: r?.evidence ?? [],
    };
  });
  if (scenarios.length === 0) return { verdict: 'blocked', scenarios };
  if (scenarios.some((s) => s.verdict === 'fail')) return { verdict: 'fail', scenarios };
  if (scenarios.some((s) => s.verdict === 'blocked')) return { verdict: 'blocked', scenarios };
  return { verdict: 'pass', scenarios };
}

/** The findings a failed acceptance test sends back to the implementer: each failed scenario, expected and observed. */
export function acceptFindings(artifact: AcceptArtifact): string {
  const lines = artifact.scenarios
    .filter((s) => s.verdict === 'fail')
    .map((s) => {
      const steps = s.steps.map((step, i) => `${i + 1}. ${oneLine(step, 300)}`).join(' ');
      return `- ${s.id} ${oneLine(s.title, 200)}: steps: ${steps} — expected: ${oneLine(s.expected, 400)} — observed: ${oneLine(s.observed, 600)}`;
    });
  const ids = artifact.scenarios.filter((s) => s.verdict === 'fail').map((s) => s.id);
  return [`${ACCEPT_FAILED}${ids.length > 0 ? `: ${ids.join(', ')}` : ''}`, ...lines].join('\n');
}

/** The acceptance plan as markdown, `<run>/acceptance-plan.md`. */
export function renderAcceptPlan(task: Pick<Task, 'id' | 'title'>, plan: AcceptPlanOutput): string {
  const out = [`# Acceptance plan — ${task.id}: ${oneLine(task.title)}`, '', 'Written from the intent and the acceptance criteria only, before the tester saw the change.', ''];
  for (const s of plan.scenarios) {
    out.push(`## ${s.id}. ${oneLine(s.title)}`, '');
    out.push(`Criteria: ${s.criteria.length > 0 ? s.criteria.join(', ') : 'none'}`, '');
    if (s.setup.trim() !== '') out.push(`Setup: ${s.setup.trim()}`, '');
    s.steps.forEach((step, i) => out.push(`${i + 1}. ${step.trim()}`));
    out.push('', `Expected: ${s.expected.trim()}`, '');
  }
  if (plan.scenarios.length === 0) out.push('No scenarios.', '');
  if (plan.notes.trim() !== '') out.push('## Notes', '', plan.notes.trim(), '');
  return out.join('\n');
}

// ---- Programs the step starts and stops ----

/** A free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Replaces `{port}` in a command or URL. */
export function withPort(text: string, port: number): string {
  return text.replace(/\{port\}/g, String(port));
}

interface Started {
  child: ChildProcess;
  exited: Promise<void>;
}

function startDetached(command: string, cwd: string, env: Record<string, string>, logFile: string): Started {
  const fd = openSync(logFile, 'a');
  const child = spawn(command, { shell: true, cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const exited = new Promise<void>((resolve) => {
    child.on('exit', () => resolve());
    child.on('error', () => resolve());
  });
  return { child, exited };
}

/** Waits until `url` answers any HTTP response, the program exits, or the time is up. */
async function waitReady(url: string | undefined, started: Started, timeoutMs: number): Promise<boolean> {
  let gone = false;
  void started.exited.then(() => (gone = true));
  const deadline = Date.now() + timeoutMs;
  if (url === undefined) {
    await new Promise((r) => setTimeout(r, Math.min(2000, timeoutMs)));
    return !gone;
  }
  while (Date.now() < deadline && !gone) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return false;
}

/** Stops a started program's whole process group: TERM, then KILL after a grace. */
async function stopGroup(started: Started): Promise<void> {
  const pid = started.child.pid;
  if (pid === undefined || started.child.exitCode !== null) return;
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      // already gone
    }
  };
  signal('SIGTERM');
  await Promise.race([started.exited, new Promise((r) => setTimeout(r, 3000))]);
  signal('SIGKILL');
}

/** Pids of the processes whose working directory is one of `roots` or below; never this process. */
export async function processesUnder(roots: readonly string[]): Promise<number[]> {
  const inside = (path: string): boolean => roots.some((root) => path === root || path.startsWith(`${root}/`));
  const found: number[] = [];
  if (process.platform === 'linux') {
    for (const name of await readdir('/proc').catch(() => [] as string[])) {
      if (!/^\d+$/.test(name)) continue;
      const cwd = await readlink(`/proc/${name}/cwd`).catch(() => undefined);
      if (cwd !== undefined && inside(cwd)) found.push(Number(name));
    }
  } else if (process.platform !== 'win32') {
    const listed = await exec('lsof -n -d cwd -Fpn', { cwd: tmpdir(), timeoutMs: 15_000 });
    let pid = 0;
    for (const line of listed.output.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n') && pid > 0 && inside(line.slice(1))) found.push(pid);
    }
  }
  return [...new Set(found)].filter((pid) => pid !== process.pid && pid !== process.ppid);
}

/** Kills what the tester left running in the worktree or the scratch directories. */
async function killLeftovers(roots: readonly string[]): Promise<number[]> {
  const pids = await processesUnder(roots);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  return pids;
}

/** Puts the worktree back at the commit gates made: drops commits, edits and new files the tester left. */
async function restoreWorktree(path: string, head: string): Promise<string[]> {
  const notes: string[] = [];
  const now = await revParse(path, 'HEAD');
  if (now !== head) {
    await git(path, `reset --hard ${head}`);
    notes.push(`the tester moved HEAD to ${now.slice(0, 12)}; reset to ${head.slice(0, 12)}`);
  }
  const status = (await git(path, 'status --porcelain')).trim();
  if (status !== '') {
    await git(path, 'reset --hard');
    await git(path, 'clean -fd');
    notes.push(`dropped what the tester left in the worktree: ${oneLine(status.split('\n').map((l) => l.slice(3)).join(', '), 300)}`);
  }
  return notes;
}

/** The directory of the factory's own Playwright package, for the tester's scripts. */
function playwrightDir(): string {
  try {
    return dirname(createRequire(import.meta.url).resolve('playwright/package.json'));
  } catch {
    return '(Playwright is not installed with the factory)';
  }
}

/** What the tester is told about a browser: Playwright's script setup when headless Chromium launches, else that there is none. */
export function browserText(playwright: string, available: boolean): string {
  return available
    ? `Playwright with headless Chromium is installed with the factory at \`${playwright}\`. Write a CommonJS script in the scratch directory (\`const { chromium } = require('${playwright}');\`) and run it with \`node\`. Save screenshots to the evidence directory.`
    : 'None: headless Chromium does not start on this machine. Test over HTTP (curl, or fetch in a node script) and read the HTML; say in the summary that no browser was used. Do not mark a scenario blocked only because there is no browser if its steps can be done over HTTP.';
}

// ---- The step ----

/**
 * The evidence directory of this execution: `<root>/<n>`, one per round (a rewind runs the step
 * again), so a failed round's evidence and `result.json` stay beside the round that passed.
 */
export async function nextEvidenceDir(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  const rounds = (await readdir(root)).filter((name) => /^\d+$/.test(name)).map(Number);
  const dir = join(root, String(rounds.length > 0 ? Math.max(...rounds) + 1 : 1));
  await mkdir(dir, { recursive: true });
  return dir;
}

/** The worktree `accept-plan` reads: the base commit, so the planner never sees the change. */
export function acceptBaseWorktreePath(workspacePath: string): string {
  return `${workspacePath}-accept-base`;
}

async function planScenarios(ctx: RunContext, task: Task, workspace: NonNullable<RunContext['workspace']>, taskText: string): Promise<{ ok: true; plan: AcceptPlanArtifact } | { ok: false; result: StepResult }> {
  if (await ctx.run.has('accept-plan')) return { ok: true, plan: await ctx.run.read<AcceptPlanArtifact>('accept-plan') };
  const repo = repoPath(ctx.factory.home, ctx.project.name);
  const basePath = acceptBaseWorktreePath(workspace.path);
  let called;
  try {
    await createDetachedWorktree(repo, basePath, workspace.baseSha);
    called = await callAgent(ctx, {
      step: 'accept-plan',
      access: 'read',
      cwd: basePath,
      schema: acceptPlanSchema,
      vars: {
        ...projectVars(ctx.project, task.flow),
        task: taskText,
        criteria: criteriaBlock(task),
      },
    });
  } finally {
    await removeWorktree(repo, basePath);
  }
  if (!called.ok) return called;
  const file = join(ctx.run.path, 'acceptance-plan.md');
  await writeFile(file, renderAcceptPlan(task, called.output), 'utf8');
  const plan: AcceptPlanArtifact = { scenarios: called.output.scenarios, notes: called.output.notes, file };
  await ctx.run.write('accept-plan', plan);
  return { ok: true, plan };
}

/**
 * The `accept` step (FACTORY_SPEC §7.6): an acceptance test of the task's intent, run as a user.
 * `accept-plan` writes user-level scenarios from the intent and the criteria, reading only the base
 * commit, never the change; a rewind reuses them. The step then starts `accept.start` when
 * configured and the `accept` agent builds and uses the project in the worktree — the CLI, HTTP or
 * a browser — saving evidence under `<run>/accept/`. Afterwards the step stops what was started,
 * kills what was left running and restores the worktree. `fail` rewinds to the implementer with
 * the failed scenarios; `blocked` and `pass` continue, the verdict reported to review and the PR.
 */
export const acceptStep: Step = {
  name: 'accept',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'accept');
    const config = ctx.project.accept;
    if (config?.enabled === false) {
      const artifact: AcceptArtifact = { verdict: 'skipped', kind: config.kind, reason: 'turned off in the project config (accept.enabled: false)', scenarios: [], summary: '', cleanup: [] };
      await ctx.run.write('accept', artifact);
      return { kind: 'continue' };
    }

    const intent = ctx.work !== undefined ? await readIntentSlot(ctx.work) : undefined;
    const taskText = taskBlock(task, intent !== undefined ? { intent: intent.body } : {});
    const planned = await planScenarios(ctx, task, workspace, taskText);
    if (!planned.ok) return planned.result;
    const plan = planned.plan;
    const kind = config?.kind;

    if (plan.scenarios.length === 0) {
      const artifact: AcceptArtifact = { verdict: 'blocked', ...(kind ? { kind } : {}), reason: `${ACCEPT_NO_SCENARIOS}${plan.notes.trim() ? `: ${oneLine(plan.notes)}` : ''}`, scenarios: [], summary: '', cleanup: [] };
      await ctx.run.write('accept', artifact);
      return { kind: 'continue' };
    }

    const evidenceDir = await nextEvidenceDir(join(ctx.run.path, 'accept'));
    const scratch = await mkdtemp(join(tmpdir(), `accept-${task.id}-`));
    const head = await revParse(workspace.path, 'HEAD');
    const cleanup: string[] = [];
    let started: Started | undefined;
    let server: AcceptArtifact['server'];
    let called;
    try {
      if (config?.start !== undefined) {
        const port = await freePort();
        const command = withPort(config.start, port);
        const url = config.url !== undefined ? withPort(config.url, port) : undefined;
        const log = join(evidenceDir, 'server.log');
        started = startDetached(command, workspace.path, { PORT: String(port) }, log);
        const ready = await waitReady(url, started, config.readyTimeoutSeconds * 1000);
        server = { command, ...(url !== undefined ? { url } : {}), port, ready, log };
      } else if (config?.url !== undefined) {
        const port = await freePort();
        server = { command: '', url: withPort(config.url, port), port, ready: false, log: '' };
      }
      const serverText =
        server === undefined || server.command === ''
          ? `The factory started nothing. Start what you need yourself${server?.url ? ` (free port: ${server.port}; URL ${server.url})` : ''}, in the background, and stop it before you answer.`
          : server.ready
            ? `The factory started \`${server.command}\` in the worktree (PORT=${server.port})${server.url ? `; it answers at ${server.url}` : ''}. Its output goes to ${server.log}. Do not stop it; the factory does.`
            : `The factory started \`${server.command}\` (PORT=${server.port}) but it did not become ready${server.url ? ` at ${server.url}` : ''} within ${config?.readyTimeoutSeconds ?? 0} seconds. Its output is in ${server.log}: read it to tell a broken change (fail) from a missing environment (blocked).`;

      called = await callAgent(ctx, {
        step: 'accept',
        access: 'write',
        cwd: workspace.path,
        writeRoots: [evidenceDir, scratch],
        gitReadOnly: true,
        schema: acceptResultSchema,
        vars: {
          ...projectVars(ctx.project, task.flow),
          task: taskText,
          criteria: criteriaBlock(task),
          plan: dataBlock('acceptance-plan', JSON.stringify(plan.scenarios, null, 2)),
          planNotes: plan.notes.trim() === '' ? 'None.' : dataBlock('plan-notes', plan.notes.trim()),
          worktree: workspace.path,
          evidenceDir,
          scratch,
          server: serverText,
          browser: browserText(playwrightDir(), await chromiumAvailable()),
        },
      });
    } finally {
      if (started !== undefined) await stopGroup(started);
      const killed = await killLeftovers([workspace.path, scratch, evidenceDir]);
      if (killed.length > 0) cleanup.push(`killed ${killed.length} process(es) left running: ${killed.join(', ')}`);
      cleanup.push(...(await restoreWorktree(workspace.path, head)));
      await rm(scratch, { recursive: true, force: true });
    }
    if (!called.ok) return called.result;

    const { verdict, scenarios } = acceptVerdict(plan.scenarios, called.output.scenarios);
    const artifact: AcceptArtifact = {
      verdict,
      ...(kind ? { kind } : {}),
      scenarios,
      summary: called.output.summary,
      evidenceDir,
      ...(server !== undefined && server.command !== '' ? { server } : {}),
      cleanup,
    };
    await ctx.run.write('accept', artifact);
    await writeFile(join(evidenceDir, 'result.json'), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
    if (verdict === 'fail') return { kind: 'rewind', to: implementerOf(task.flow), findings: acceptFindings(artifact) };
    return { kind: 'continue' };
  },
};

/** The evidence directory relative to the factory home, for the report. */
export function evidenceRelPath(home: string, dir: string): string {
  return relative(home, dir).replace(/\\/g, '/');
}
