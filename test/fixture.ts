import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { createConsoleChannel } from '../src/channel/console.js';
import type { ConsoleChannel } from '../src/channel/console.js';
import type { ProjectConfig } from '../src/config.js';
import { branchName, createWorktree, ensureClone, worktreePath } from '../src/git/workspace.js';
import type { Workspace } from '../src/git/workspace.js';
import { createTaskRunDir } from '../src/runs/rundir.js';
import { createTaskStore } from '../src/tasks/store.js';
import type { TaskStore } from '../src/tasks/store.js';
import type { CriterionMethod, RunContext, Task } from '../src/types.js';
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
    });
    task = await fx.tasks.setAcceptance(created.id, options.criteria ?? DEFAULT_CRITERIA);
  }
  const run = await createTaskRunDir(fx.home, task.id);
  return {
    factory: {
      home: fx.home,
      taskPrefix: 'FAC',
      slack: { channels: {} },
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
