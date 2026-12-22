import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { ChannelFile, PostOptions, ThreadMessage, ThreadRef } from '../src/channel/channel.js';
import { createConsoleChannel } from '../src/channel/console.js';
import type { ConsoleChannel } from '../src/channel/console.js';
import type { FactoryConfig, ProjectConfig } from '../src/config.js';
import { branchName, createWorktree, ensureClone, worktreePath } from '../src/git/workspace.js';
import type { Workspace } from '../src/git/workspace.js';
import { createTaskRunDir, openRunDir } from '../src/runs/rundir.js';
import type { PullRequestInfo, PullRequestReader } from '../src/git/github.js';
import { createTaskStore } from '../src/tasks/store.js';
import type { TaskStore } from '../src/tasks/store.js';
import type { PipelineDeps } from '../src/pipeline/task.js';
import type { ReviewArtifact } from '../src/report.js';
import type { ExtractedRequest } from '../src/steps/extract.js';
import type { AgentActivity, AgentRequest, AgentResult, AgentRunner, CriterionMethod, FlowName, RunContext, SketchPlan, Task } from '../src/types.js';
import { parseSpecSlot, renderSpecSlot } from '../src/work/slots.js';
import { makeTmpDir, removeTmpDir } from './tmp.js';

// Git configuration for every git process this test process starts, directly or
// through the code under test (`exec` merges its env over `process.env`): a
// fixed identity, no line-ending conversion (line counts stay exact on
// Windows), no signing, no prompts.
const GIT_CONFIG: [string, string][] = [
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['user.name', 'Factory Test'],
  ['user.email', 'factory-test@localhost'],
  ['commit.gpgsign', 'false'],
  ['advice.detachedHead', 'false'],
];
process.env['GIT_CONFIG_COUNT'] = String(GIT_CONFIG.length);
GIT_CONFIG.forEach(([key, value], index) => {
  process.env[`GIT_CONFIG_KEY_${index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${index}`] = value;
});
process.env['GIT_TERMINAL_PROMPT'] = '0';

/** Runs `git <args>` without a shell and returns its trimmed stdout; throws on a non-zero exit. */
export function gitOut(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A path with forward slashes, lower-cased: for comparing paths git printed with paths Node built. */
export function normPath(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}

// ---- The fake project ----

export const GREET_SOURCE = "module.exports = function greet() {\n  return 'hello';\n};\n";

/** Three lines; passes at the base commit. */
export const GREET_TEST =
  "const assert = require('node:assert');\nconst greet = require('../src/greet.js');\nassert.equal(typeof greet(), 'string');\n";

/** Runs every `*.test.js` under `tests/`; prints `ok <file>` or `not ok <file>: <message>`; exits 1 when one failed. */
const RUN_TESTS = `const fs = require('node:fs');
const path = require('node:path');
function walk(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.name.endsWith('.test.js')) found.push(full);
  }
  return found.sort();
}
let failed = 0;
for (const file of walk(path.join(__dirname, 'tests'))) {
  try {
    require(file);
    console.log('ok ' + path.basename(file));
  } catch (err) {
    failed += 1;
    console.log('not ok ' + path.basename(file) + ': ' + String(err && err.message).split('\\n')[0]);
  }
}
process.exit(failed === 0 ? 0 : 1);
`;

/** `node check.js <marker>`: exits 1 when a file named <marker> exists in the working directory. */
const CHECK = `const fs = require('node:fs');
const marker = process.argv[2];
if (fs.existsSync(marker)) {
  console.log(marker + ' present');
  process.exit(1);
}
console.log('ok ' + marker);
`;

/** `node noisy.js <lines> <exit code>`: prints `out-1` … `out-<lines>`, then exits with the code. */
const NOISY = `const lines = Number(process.argv[2]);
for (let i = 1; i <= lines; i += 1) console.log('out-' + i);
process.exitCode = Number(process.argv[3]);
`;

/** `node sleep.js <ms>`: stays alive for that long. */
const SLEEP = 'setTimeout(function () {}, Number(process.argv[2]));\n';

/** The files of the fake project's first commit. */
export const ORIGIN_FILES: Record<string, string> = {
  'README.md': '# fake project\n',
  'src/greet.js': GREET_SOURCE,
  'tests/greet.test.js': GREET_TEST,
  'run-tests.js': RUN_TESTS,
  'check.js': CHECK,
  'noisy.js': NOISY,
  'sleep.js': SLEEP,
  '.github/workflows/ci.yml': 'name: ci\n',
};

/** Commands of the fake project; each passes at the base commit. */
export const COMMANDS = {
  /** Fails when the change contains a file `FAIL_BUILD`. */
  build: 'node check.js FAIL_BUILD',
  /** Fails when the change contains a file `FAIL_LINT`. */
  lint: 'node check.js FAIL_LINT',
  /** Fails when a `tests/**` `.test.js` file throws. */
  test: 'node run-tests.js',
} as const;

/** A command that exits with `code` after printing `lines` lines `out-<i>`. */
export function noisyCommand(lines: number, code: number): string {
  return `node noisy.js ${lines} ${code}`;
}

/** A command that outlives any test timeout. */
export const SLEEP_COMMAND = 'node sleep.js 60000';

/**
 * A command that counts its executions in `counterFile` and exits 1 on its
 * first `failures` executions, 0 afterwards. It prints `attempt <n>`. Give it
 * a counter file outside the worktree (the fixture root, the parent of the
 * temp repo): a file in the working directory would become part of the change.
 * The same file must not be shared by two commands.
 */
export function countingCommand(counterFile: string, failures: number): string {
  const code =
    "const fs=require('node:fs');const f=process.argv[1];" +
    "const n=fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0;" +
    "fs.writeFileSync(f,String(n+1));console.log('attempt '+(n+1));" +
    `process.exit(Math.min(1,Math.max(0,${failures}-n)))`;
  return `node -e "${code}" "${counterFile.replace(/\\/g, '/')}"`;
}

/** How many times a `countingCommand` over `counterFile` has run. */
export function executions(counterFile: string): number {
  return existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
}

/** The fake project config; `overrides` replace whole top-level keys. */
export function fakeProject(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'fake',
    repo: 'owner/fake',
    base: 'main',
    stack: 'A tiny node project used by the factory tests.',
    commands: { ...COMMANDS },
    tests: ['**/*.test.js'],
    protected: ['.github/**', '**/.env*', 'package-lock.json'],
    limits: { files: 5, lines: 50, rewinds: 2, stepTimeoutMinutes: 1 },
    ...overrides,
  };
}

// ---- Files and changes ----

export interface Change {
  /** Repository-relative path (forward slashes) → new content. */
  write?: Record<string, string>;
  /** Repository-relative paths to delete. */
  remove?: string[];
}

/** Writes and deletes files in a directory (a worktree or the origin checkout). */
export async function applyChange(dir: string, change: Change): Promise<void> {
  for (const [path, content] of Object.entries(change.write ?? {})) {
    const target = join(dir, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  for (const path of change.remove ?? []) {
    await rm(join(dir, ...path.split('/')), { force: true });
  }
}

/** `src/greet.js` after the change the default task asks for. */
export const WORLD_SOURCE = GREET_SOURCE.replace("'hello'", "'hello, world'");

/** Three lines; fails at the base commit, passes with `WORLD_SOURCE`. */
export const WORLD_TEST =
  "const assert = require('node:assert');\nconst greet = require('../src/greet.js');\nassert.equal(greet(), 'hello, world');\n";

/**
 * A change that passes every gate and the proof: 2 files, 5 lines added +
 * removed (1 + 1 in the source, 3 in the new test).
 */
export const GOOD_CHANGE: Change = {
  write: { 'src/greet.js': WORLD_SOURCE, 'tests/world.test.js': WORLD_TEST },
};

/** `count` lines `<prefix> <i>`, each newline-terminated. */
export function lines(count: number, prefix = 'line'): string {
  let text = '';
  for (let i = 1; i <= count; i += 1) text += `${prefix} ${i}\n`;
  return text;
}

// ---- Fixture ----

export interface Fixture {
  /** The temporary directory holding everything below. */
  root: string;
  /** The "remote": a git repository with a `main` branch holding the fake project. */
  origin: string;
  /** The factory home (`tasks/`, `runs/`, `repos/`, `worktrees/`). */
  home: string;
  tasks: TaskStore;
  channel: ConsoleChannel;
  /** The lines the console channel printed. */
  out: string[];
  cleanup(): Promise<void>;
}

/** A temp directory with a local "remote" repository of the fake project and an empty factory home. */
export async function makeFixture(label: string): Promise<Fixture> {
  const root = await makeTmpDir(label);
  const origin = join(root, 'origin');
  const home = join(root, 'home');
  await mkdir(origin, { recursive: true });
  await mkdir(home, { recursive: true });
  gitOut(origin, ['init', '-b', 'main']);
  await applyChange(origin, { write: ORIGIN_FILES });
  gitOut(origin, ['add', '-A']);
  gitOut(origin, ['commit', '-m', 'Initial commit']);

  const out: string[] = [];
  return {
    root,
    origin,
    home,
    tasks: createTaskStore(home, 'FAC'),
    channel: createConsoleChannel(join(root, 'thread.json'), (line) => out.push(line)),
    out,
    cleanup: () => removeTmpDir(root),
  };
}

/** Commits a change on the origin's `main`; returns the new commit sha. */
export async function commitToOrigin(fx: Fixture, change: Change, message: string): Promise<string> {
  await applyChange(fx.origin, change);
  gitOut(fx.origin, ['add', '-A']);
  gitOut(fx.origin, ['commit', '-m', message]);
  return gitOut(fx.origin, ['rev-parse', 'HEAD']);
}

/** The sha of the origin's `main`. */
export function originHead(fx: Fixture): string {
  return gitOut(fx.origin, ['rev-parse', 'main']);
}

export interface NewRunOptions {
  project?: ProjectConfig;
  title?: string;
  /** Acceptance criteria written to the task; default one `test` and one `human` criterion. */
  criteria?: { method: CriterionMethod; text: string }[];
  /** Start another run of this existing task instead of creating a task. */
  taskId?: string;
  /** The flow recorded on the created task. */
  flow?: FlowName;
}

export type TaskRunContext = RunContext & { task: Task };

export const DEFAULT_CRITERIA: { method: CriterionMethod; text: string }[] = [
  { method: 'test', text: 'greet() returns the new greeting.' },
  { method: 'human', text: 'The greeting reads naturally.' },
];

/**
 * A task (created unless `taskId` is given) with a fresh run directory
 * `<home>/runs/<ID>/<n>` and a run context around them. `dryRun` is always
 * true; no workspace is set.
 */
export async function newRun(fx: Fixture, options: NewRunOptions = {}): Promise<TaskRunContext> {
  const project = options.project ?? fakeProject();
  let task: Task;
  if (options.taskId !== undefined) {
    task = await fx.tasks.read(options.taskId);
  } else {
    const created = await fx.tasks.create({
      title: options.title ?? 'Greet the whole world',
      type: 'tweak',
      project: project.name,
      source: 'slack:C0123ABCD/1734251000.001200/1734251033.004500',
      description: 'The greeting should address the whole world.',
      status: 'triaged',
      ...(options.flow !== undefined ? { flow: options.flow } : {}),
    });
    task = await fx.tasks.setAcceptance(created.id, options.criteria ?? DEFAULT_CRITERIA);
  }
  const run = await createTaskRunDir(fx.home, task.id);
  return {
    factory: {
      home: fx.home,
      taskPrefix: 'FAC',
      slack: { channels: {}, triggers: [] },
      models: { extract: 'm', judge: 'm', implement: 'm', review: 'm' },
      dryRun: true,
    },
    project,
    channel: fx.channel,
    thread: { channel: 'C0123ABCD', threadTs: '1734251000.001200' },
    tasks: fx.tasks,
    agents: {} as RunContext['agents'],
    run,
    task,
    rewinds: 0,
  };
}

/**
 * What `prepare` does without the baseline: clones the origin into the factory
 * home (or fetches), creates the run's worktree and branch, sets `ctx.workspace`.
 */
export async function addWorkspace(fx: Fixture, ctx: TaskRunContext): Promise<Workspace> {
  const repo = await ensureClone({ home: fx.home, project: ctx.project.name, repo: ctx.project.repo, remote: fx.origin });
  const n = Number(basename(ctx.run.path));
  const workspace = await createWorktree({
    repo,
    path: worktreePath(fx.home, ctx.task.id, n),
    branch: branchName(ctx.task.id, ctx.task.title, n),
    base: ctx.project.base,
  });
  ctx.workspace = workspace;
  return workspace;
}

// ---- Pipelines with a scripted agent runner ----

/** The thread every pipeline test runs on; its ts is the ts of the first message. */
export const THREAD: ThreadRef = { channel: 'C0123ABCD', threadTs: '1734251000.001200' };

/** Message timestamps of the test thread, in order. `TS1` is the thread ts. */
export const TS1 = '1734251000.001200';
export const TS2 = '1734251033.004500';
export const TS3 = '1734251090.007700';

/** A ts that no message of the test thread has. */
export const TS_UNKNOWN = '1700000000.000001';

/** A factory config over the fixture's home: dry-run, one distinct model name per agent step. */
export function factoryConfig(fx: Fixture): FactoryConfig {
  return {
    home: fx.home,
    taskPrefix: 'FAC',
    slack: { channels: {}, triggers: [] },
    models: { extract: 'model-extract', judge: 'model-judge', implement: 'model-implement', review: 'model-review' },
    dryRun: true,
  };
}

/** Writes the JSON thread file the fixture's console channel reads. */
export async function writeThread(fx: Fixture, messages: ThreadMessage[]): Promise<void> {
  await writeFile(join(fx.root, 'thread.json'), JSON.stringify(messages, null, 2), 'utf8');
}

/** A one-message thread asking for the default change. */
export function defaultThread(): ThreadMessage[] {
  return [{ ts: TS1, user: 'U1', text: 'The greeting should address the whole world, not just say hello.' }];
}

/** The texts posted to the console channel, in order. */
export function postTexts(fx: Fixture): string[] {
  return fx.channel.posts.map((post) => post.text);
}

export type AnyAgentRequest = AgentRequest<unknown>;
export type AnyAgentResult = AgentResult<unknown>;

/** One scripted answer: a result, or a function that acts on the request (writes files) and returns one. */
export type AgentScript = AnyAgentResult | ((req: AnyAgentRequest) => AnyAgentResult | Promise<AnyAgentResult>);

/**
 * A fake `AgentRunner`: answers each request with the next result queued for
 * its step name and records every request. A request for a step with an empty
 * queue throws, so an unexpected agent call surfaces as a harness error.
 */
export interface ScriptedAgents extends AgentRunner {
  /** Every request received, in order. */
  calls: AnyAgentRequest[];
  /** Appends answers to the queue of a step. */
  queue(step: string, ...scripts: AgentScript[]): ScriptedAgents;
  /** The requests received for one step, in order. */
  callsTo(step: string): AnyAgentRequest[];
  /** The step names of the requests received, in order. */
  order(): string[];
  /** Queued answers of a step not yet consumed. */
  remaining(step: string): number;
}

export function scriptedAgents(): ScriptedAgents {
  const queues = new Map<string, AgentScript[]>();
  const calls: AnyAgentRequest[] = [];
  const agents: ScriptedAgents = {
    calls,
    queue(step, ...scripts) {
      const queue = queues.get(step) ?? [];
      queue.push(...scripts);
      queues.set(step, queue);
      return agents;
    },
    callsTo: (step) => calls.filter((call) => call.step === step),
    order: () => calls.map((call) => call.step),
    remaining: (step) => queues.get(step)?.length ?? 0,
    async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      const request = req as unknown as AnyAgentRequest;
      // An unqueued controller call answers `done` with the follow-on `change` and is left out of `calls`: tests that do not care about the controller stay as they are.
      if (req.step === 'controller' && !queues.get('controller')?.length) return followOn('change', 'default') as AgentResult<T>;
      // Likewise an unqueued survey call writes `SURVEY_BRIEF`: tests that do not care about the brief stay as they are.
      if (req.step === 'survey' && !queues.get('survey')?.length) return surveyed() as AgentResult<T>;
      // Likewise unqueued acceptance calls plan one scenario and pass it: tests that do not care about the acceptance test stay as they are.
      if (req.step === 'accept-plan' && !queues.get('accept-plan')?.length) return acceptPlanned() as AgentResult<T>;
      if (req.step === 'accept' && !queues.get('accept')?.length) return accepted() as AgentResult<T>;
      calls.push(request);
      const next = queues.get(req.step)?.shift();
      if (next === undefined) throw new Error(`scripted agents: no result queued for step ${req.step}`);
      const result = typeof next === 'function' ? await next(request) : next;
      return result as AgentResult<T>;
    },
  };
  return agents;
}

/** The default acceptance plan: one scenario covering criterion 1. */
export const ACCEPT_PLAN = {
  scenarios: [{ id: 'S1', title: 'Run the greeting', criteria: [1], setup: 'None.', steps: ['node -e "console.log(require(\'./src/greet.js\')())"'], expected: 'It prints hello, world.' }],
  notes: '',
};

/** The `accept-plan` agent's answer: `ACCEPT_PLAN`, or the given scenarios. */
export function acceptPlanned(scenarios: unknown[] = ACCEPT_PLAN.scenarios, notes = ''): AnyAgentResult {
  return okResult({ scenarios, notes });
}

/** The `accept` agent's answer: every given scenario id with one verdict. */
export function accepted(verdict: 'pass' | 'fail' | 'blocked' = 'pass', ids: string[] = ['S1'], observed = 'It printed hello, world.'): AnyAgentResult {
  return okResult({ scenarios: ids.map((id) => ({ id, verdict, observed, evidence: [] })), summary: `Dry acceptance: ${verdict}.` });
}

/** A marker only the brief carries. */
export const BRIEF_MARKER = 'BRIEF-MARKER-c41a';

/** A brief that passes the harness checks (SURVEY_SPEC.md §3.3): every section, short. */
export const SURVEY_BRIEF = [
  '## Overview',
  `greet() in src/greet.js:1-3 returns the greeting. ${BRIEF_MARKER}`,
  '## Files',
  '- `src/greet.js` — the greeting',
  '## Interfaces',
  '`module.exports = function greet()` src/greet.js:1',
  '## Data',
  'None.',
  '## Tests',
  '- `tests/greet.test.js` — asserts greet() returns a string; run with `node run-tests.js`',
  '## Conventions',
  'CommonJS modules, src/greet.js:1',
  '## Docs',
  '- `README.md` — title only',
  '## Gaps',
  'None.',
].join('\n');

/** The `survey` agent's answer: `{ brief, note }`, a quiet note by default. */
export function surveyed(brief = SURVEY_BRIEF, note = ''): AnyAgentResult {
  return okResult({ brief, note }, 0);
}

/** The `controller` agent's answer when it only hands the request on to a follow-on workflow. */
export function followOn(workflow: string, reply = 'test'): AnyAgentResult {
  return okResult({ outcome: 'done', reply, then: workflow });
}

/** An agent `ok` result, with no tool activity and no session id. */
export function okResult(output: unknown, costUsd = 0.01): AnyAgentResult {
  return { kind: 'ok', output, costUsd, activity: { tools: {}, reads: [], searches: [] } };
}

export const DEFAULT_TITLE = 'Greet the whole world';
export const DEFAULT_DESCRIPTION = 'The greeting should address the whole world. DESCRIPTION-MARKER-5d1e';

/** One extracted request; default the change the fake project's `GOOD_CHANGE` implements. */
export function request(sourceTs: string, overrides: Partial<ExtractedRequest> = {}): ExtractedRequest {
  return { sourceTs, title: DEFAULT_TITLE, type: 'tweak', description: DEFAULT_DESCRIPTION, ...overrides };
}

/** The `extract` agent's answer. */
export function extracted(...requests: ExtractedRequest[]): AnyAgentResult {
  return okResult({ requests });
}

/** The `judge` agent's answer; with `description`, the answer revises the task's description. */
export function judged(
  auto: boolean,
  criteria: { method: CriterionMethod; text: string }[] = DEFAULT_CRITERIA,
  reason = auto ? 'A one-line change with a test.' : 'The request does not say which greeting is meant.',
  description?: string,
): AnyAgentResult {
  return okResult({ auto, reason, criteria, ...(description !== undefined ? { description } : {}) });
}

/** The plan reason `judgedRoute` answers with unless told otherwise. */
export const ROUTE_REASON = 'The change alters what a user sees. ROUTE-REASON-MARKER-41c2';

/** The `judge` agent's answer with the route decided: `plan` is `{ sketch, reason }` (FACTORY_SPEC §4.5). */
export function judgedRoute(
  plan: { sketch: SketchPlan; reason?: string },
  auto = true,
  criteria: { method: CriterionMethod; text: string }[] = DEFAULT_CRITERIA,
): AnyAgentResult {
  return okResult({
    auto,
    reason: auto ? 'A one-line change with a test.' : 'The request does not say which greeting is meant.',
    criteria,
    plan: { sketch: plan.sketch, reason: plan.reason ?? ROUTE_REASON },
  });
}

/** The sign-off reason `planned` answers with unless told otherwise. */
export const SIGNOFF_REASON = 'The change is routine. SIGNOFF-REASON-MARKER-9b17';

/** A marker only the spec's summary carries. */
export const SPEC_SUMMARY = 'Return the whole-world greeting from greet(). SPEC-SUMMARY-MARKER-3e8d';

/** What `planned` writes besides the spec fields, and what its result carries. */
export interface PlannedExtra {
  /** The `note` it returns; default empty (the log line then reads `plan: round <k>`). */
  note?: string;
  sessionId?: string;
  activity?: AgentActivity;
}

/**
 * The `plan` agent's answer (FACTORY_SPEC §4.5, EVAL_SPEC.md A6b): writes a spec for the default
 * change into the draft file (the request's first write root, `spec.md`), keeping its title and
 * round line, whole fields replaced by `overrides`; returns `{ signoff, note }`.
 */
export function planned(
  signoff: { needed: boolean; reason?: string } = { needed: false },
  overrides: Partial<{
    summary: string;
    design: string;
    changes: { path: string; intent: string }[];
    implications: string;
    risks: string;
    alternatives: string;
    testing: string;
  }> = {},
  extra: PlannedExtra = {},
): AgentScript {
  return async (req) => {
    const root = req.writeRoots?.[0];
    if (root === undefined) throw new Error('planned: the plan request has no write root');
    const file = join(root, 'spec.md');
    const draft = parseSpecSlot(await readFile(file, 'utf8'));
    const id = /^# Spec — (.+)$/m.exec(draft.text)?.[1] ?? '';
    await writeFile(
      file,
      renderSpecSlot({
        id,
        round: draft.round ?? 1,
        summary: SPEC_SUMMARY,
        design: 'Change the string literal in src/greet.js.',
        changes: [
          { path: 'src/greet.js', intent: 'return the new greeting' },
          { path: 'tests/world.test.js', intent: 'assert the new greeting' },
        ],
        implications: 'Every caller of greet() sees the new text.',
        risks: 'A caller comparing the old text breaks; none found.',
        alternatives: 'none',
        testing: 'tests/world.test.js asserts the exact greeting.',
        ...overrides,
      }),
      'utf8',
    );
    const result = okResult({ signoff: { needed: signoff.needed, reason: signoff.reason ?? SIGNOFF_REASON }, note: extra.note ?? '' });
    return {
      ...result,
      ...(extra.sessionId !== undefined ? { sessionId: extra.sessionId } : {}),
      ...(extra.activity !== undefined ? { activity: extra.activity } : {}),
    } as AnyAgentResult;
  };
}

/**
 * A reason of more than 600 characters in ten sentences on one line. The first
 * sentence ends with `<marker>-START`, the last with `<marker>-END`, so a
 * reason cut anywhere loses a marker. It holds only letters, digits, spaces,
 * `.`, `,` and `-`: safe as arguments of a shell command.
 */
export function longReason(marker: string): string {
  return [
    `This cannot be done within the rules of the run ${marker}-START.`,
    'The request names three different greetings and does not say which of them the change is about.',
    'The first candidate lives in the source module, the second in the README, the third in a test.',
    'Changing all three would touch more files than the size limit of the project allows.',
    'Changing only one of them would leave the other two contradicting the new text.',
    'The thread gives no hint which reading the requester had in mind.',
    'A guess would produce a pull request that somebody has to reject and explain.',
    'The cheaper path is a short answer in the thread that names the greeting meant.',
    'With that answer the change is one line and one test.',
    `Until then somebody who knows the product has to decide ${marker}-END.`,
  ].join(' ');
}

/** The task's log entries without their timestamps, in order. */
export function logTexts(task: Pick<Task, 'log'>): string[] {
  return task.log.map((entry) => entry.replace(/^\S+ /, ''));
}

/** A marker only the implementer's summary carries. */
export const SUMMARY_MARKER = 'IMPLEMENTER-SUMMARY-MARKER-7f3a';

/**
 * A fake `implement` agent: applies the change to the worktree it is given
 * (`req.cwd`), leaves it uncommitted and returns a summary.
 */
export function implementing(change: Change, summary = `Changed the greeting. ${SUMMARY_MARKER}`): AgentScript {
  return async (req) => {
    if (req.cwd === undefined) throw new Error('fake implement: the request has no cwd');
    await applyChange(req.cwd, change);
    return okResult({ summary });
  };
}

/** A review of `DEFAULT_CRITERIA` that passes: the `test` criterion met, the `human` one left to a person. */
export const PASSING_REVIEW: ReviewArtifact = {
  criteria: [
    { n: 1, verdict: 'met', evidence: 'tests/world.test.js' },
    { n: 2, verdict: 'cannot-tell', evidence: 'src/greet.js', manualSteps: 'Run the program and read the greeting aloud.' },
  ],
  scopeFindings: [],
  summary: 'The greeting now addresses the world; a test covers it.',
};

/** The `review` agent's answer: `PASSING_REVIEW` with whole top-level keys replaced. */
export function reviewed(overrides: Partial<ReviewArtifact> = {}): AnyAgentResult {
  return okResult({ ...PASSING_REVIEW, ...overrides });
}

/** A new test file's content that passes at the base commit too: it does not exercise the change. */
export const VACUOUS_TEST = GREET_TEST;

/** Pipeline dependencies over the fixture: dry-run, the console channel, the local "remote". */
export function pipelineDeps(fx: Fixture, agents: AgentRunner, project: ProjectConfig = fakeProject()): PipelineDeps {
  return { factory: factoryConfig(fx), project, channel: fx.channel, agents, tasks: fx.tasks, remote: fx.origin };
}

/**
 * The contents of the data blocks with a label in a rendered prompt: the text
 * between `=====BEGIN <label> <id>=====` and the `=====END <label> <id>=====`
 * line carrying the same id.
 */
export function dataBlocks(text: string, label: string): string[] {
  const pattern = new RegExp(`^=====BEGIN ${label} (\\S+)=====\\n([\\s\\S]*?)\\n=====END ${label} \\1=====$`, 'gm');
  return [...text.matchAll(pattern)].map((match) => match[2] ?? '');
}

/** A rendered prompt with every data block (begin line to matching end line) cut out. */
export function withoutDataBlocks(text: string): string {
  return text.replace(/^=====BEGIN (\S+) (\S+)=====\n[\s\S]*?\n=====END \1 \2=====$/gm, '');
}

/** True when a rendered text still holds a `{{name}}` placeholder. */
export function hasPlaceholder(text: string): boolean {
  return /\{\{\s*[A-Za-z][\w-]*\s*\}\}/.test(text);
}

// ---- Thread timestamps and a recording channel ----

/** A Slack ts `seconds` (may be fractional, to the microsecond) later than `ts`. */
export function tsPlus(ts: string, seconds: number): string {
  const [s = '0', f = '0'] = ts.split('.');
  const micros = BigInt(s) * 1_000_000n + BigInt((f + '000000').slice(0, 6)) + BigInt(Math.round(seconds * 1_000_000));
  return `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;
}

/** Appends messages to the JSON thread file of the fixture's console channel. */
export async function appendThread(fx: Fixture, ...messages: ThreadMessage[]): Promise<void> {
  const file = join(fx.root, 'thread.json');
  const current = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as ThreadMessage[]) : [];
  await writeThread(fx, [...current, ...messages]);
}

/** One message a `RecordingChannel` sent, with the options it was sent with. */
export interface SentMessage {
  kind: 'post' | 'postFiles';
  text: string;
  files?: ChannelFile[];
  options?: PostOptions;
  ts: string;
}

/** The fixture's console channel, also recording the `PostOptions` of every post (the console ignores them). */
export interface RecordingChannel extends ConsoleChannel {
  sent: SentMessage[];
  /** Calls of `update`: the message ts and its new text. */
  updates: { ts: string; text: string }[];
}

export function recordingChannel(inner: ConsoleChannel): RecordingChannel {
  const sent: SentMessage[] = [];
  const updates: { ts: string; text: string }[] = [];
  return {
    ...inner,
    sent,
    updates,
    async update(_thread, ts, text) {
      updates.push({ ts, text });
    },
    async post(thread, text, options) {
      const { ts } = await inner.post(thread, text, options);
      sent.push({ kind: 'post', text, ...(options !== undefined ? { options } : {}), ts });
      return { ts };
    },
    async postFiles(thread, text, files, options) {
      const { ts } = await inner.postFiles(thread, text, files, options);
      sent.push({ kind: 'postFiles', text, files: files.map((f) => ({ ...f })), ...(options !== undefined ? { options } : {}), ts });
      return { ts };
    },
  };
}

// ---- Revision flow (FAC-24) ----

export const PR_URL = 'https://github.com/owner/fake/pull/7';

/** The `revise` agent's answer. */
export function revised(summary = 'Addressed the comments.'): AnyAgentResult {
  return okResult({ summary });
}

/** A fake `PullRequestReader`: an open pull request of `branch`, with two comments. */
export function fakePullRequest(branch: string, overrides: Partial<PullRequestInfo> = {}): PullRequestReader {
  return async () => ({
    number: 7,
    url: PR_URL,
    state: 'OPEN',
    title: 'FAC-1: Greet the whole world',
    body: 'PR-BODY-MARKER the report',
    headRefName: branch,
    headSha: 'unused',
    baseRefName: 'main',
    isCrossRepository: false,
    comments: [
      { kind: 'comment', author: 'alice', date: '2026-12-18', body: 'COMMENT-ONE please rename' },
      { kind: 'inline', author: 'bob', date: '2026-12-18', body: 'COMMENT-TWO here', location: 'src/greet.js:2' },
    ],
    ...overrides,
  });
}

/**
 * Makes the task's pull request: a branch `branch` in the origin with `change` committed on top of
 * `main`, and a `pr` artifact of run 1. Returns the branch name.
 */
export async function openPrBranch(fx: Fixture, task: Task, change: Change, branch = branchName(task.id, task.title, 1)): Promise<string> {
  gitOut(fx.origin, ['checkout', '-q', '-b', branch, 'main']);
  await applyChange(fx.origin, change);
  gitOut(fx.origin, ['add', '-A']);
  gitOut(fx.origin, ['commit', '-q', '-m', 'the pull request change']);
  gitOut(fx.origin, ['checkout', '-q', 'main']);
  const run = await openRunDir(join(fx.home, 'runs', task.id, '1'));
  await run.write('pr', { url: PR_URL });
  return branch;
}
