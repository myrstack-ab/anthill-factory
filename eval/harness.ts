import { appendFileSync, existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { createSdkAgentRunner } from '../src/agents/runner.js';
import type { ThreadMessage } from '../src/channel/channel.js';
import { createConsoleChannel } from '../src/channel/console.js';
import { loadFactoryConfig, loadProjectConfig } from '../src/config.js';
import type { CacheTtl, FactoryConfig, ProjectConfig, SessionStrategy } from '../src/config.js';
import { exec } from '../src/exec.js';
import { createDetachedWorktree, git, removeWorktree, repoPath } from '../src/git/workspace.js';
import { createTaskPipeline, taskSteps } from '../src/pipeline/task.js';
import { CONSOLE_CHANNEL_ID } from '../src/retry.js';
import { createTaskStore } from '../src/tasks/store.js';
import type { AgentRunner, RunEnding, Step } from '../src/types.js';
import { createWorkDir, readSuspended } from '../src/work/workdir.js';
import { createDryAgents } from './dry-agents.js';
import { evalRoundStep, hiddenCommand, runChecks, TSC, TYPE_ROOTS, writeRound } from './faults.js';
import { buildCaseResult, readRunData } from './results.js';
import type { CaseResult, FinalVerification } from './results.js';
import { EVAL_DIR, FACTORY_ROOT, REVISION_ROUNDS, rewindsFor, SELF_COMMIT } from './scenarios.js';
import type { Scenario } from './scenarios.js';

// One eval case (EVAL_SPEC.md B4): its own home, origin, config and thread; the task filed
// directly; the task pipeline with `eval-round` before `gates`, resumed with the scripted sign-off
// answers; a final verification of the task branch; `result.json`.

/** The user the scripted sign-off answers are posted as. */
export const EVAL_USER = 'U0EVALUSER';
/** A case stops with a harness error after this many task pipeline runs. */
export const MAX_RUNS = 6;
/** The model of each agent step unless `--models` overrides it (EVAL_SPEC.md B2). */
export const DEFAULT_EVAL_MODELS: Readonly<Record<string, string>> = {
  survey: 'haiku',
  reader: 'haiku',
  plan: 'opus',
  implement: 'sonnet',
  review: 'sonnet',
  'sign-off': 'haiku',
  judge: 'sonnet',
  extract: 'sonnet',
};
/** Timeout of each final-verification command. */
const FINAL_TIMEOUT_MS = 30 * 60_000;

export interface CaseOptions {
  scenario: Scenario;
  strategy: SessionStrategy;
  /** `agents.cache-ttl` of the case's factory config. */
  cacheTtl: CacheTtl;
  repeat: number;
  /** The run's output directory; the case directory is `<out>/<caseName>`. */
  out: string;
  feedbackDelayMinutes: number;
  /** Step → model overrides over `DEFAULT_EVAL_MODELS`. */
  models: Record<string, string>;
  /** Scripted agents instead of the SDK (`run --dry-agents`). */
  dryAgents: boolean;
  /** Progress lines. */
  log: (line: string) => void;
  /** Edits the task pipeline's step list after `eval-round` is in (a forced fault, for a scripted demonstration). */
  patchSteps?: (steps: Step[]) => void;
}

/** `<scenario>-<strategy>-<ttl>-<repeat>`. */
export function caseName(scenarioId: string, strategy: string, cacheTtl: string, repeat: number): string {
  return `${scenarioId}-${strategy}-${cacheTtl}-${repeat}`;
}

// Git configuration for every git process the eval starts, directly or through the factory: a fixed
// identity, no line-ending conversion, no signing, no prompts (as test/fixture.ts).
const GIT_CONFIG: [string, string][] = [
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['user.name', 'Factory Eval'],
  ['user.email', 'factory-eval@localhost'],
  ['commit.gpgsign', 'false'],
  ['advice.detachedHead', 'false'],
];

function setGitEnv(): void {
  process.env['GIT_CONFIG_COUNT'] = String(GIT_CONFIG.length);
  GIT_CONFIG.forEach(([key, value], i) => {
    process.env[`GIT_CONFIG_KEY_${i}`] = key;
    process.env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  process.env['GIT_TERMINAL_PROMPT'] = '0';
}

/** A Slack-style ts `<seconds>.<micros>` for a time in ms. */
export function tsOf(ms: number): string {
  const micros = BigInt(Math.floor(ms)) * 1000n;
  return `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;
}

function tsMicros(ts: string): bigint {
  const [s = '0', f = '0'] = ts.split('.');
  return BigInt(s) * 1_000_000n + BigInt((f + '000000').slice(0, 6));
}

/** The ts of a scripted answer: now, but strictly after the gate's post. */
export function answerTs(postedAt: string | undefined, nowMs: number): string {
  const now = tsMicros(tsOf(nowMs));
  const after = postedAt === undefined ? 0n : tsMicros(postedAt) + 1n;
  const micros = now > after ? now : after;
  return `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;
}

const posix = (path: string): string => path.replace(/\\/g, '/');

/** The project's build and test commands without the hidden-check suffix. */
interface RawCommands {
  install?: string;
  build: string;
  test: string;
}

function rawCommands(scenario: Scenario): RawCommands {
  if (scenario.fixture === 'notes' || scenario.fixture === 'pages') {
    return { build: `node "${posix(TSC)}" --noEmit -p tsconfig.json --typeRoots "${posix(TYPE_ROOTS)}"`, test: 'node --test "test/**/*.test.ts"' };
  }
  return { install: `node "${posix(join(EVAL_DIR, 'link-modules.js'))}"`, build: 'npm run typecheck', test: 'npm test' };
}

/** The case's project config as factory.yml keys (written to `<home>/projects/<name>.yml`). */
async function projectYaml(scenario: Scenario, caseDir: string): Promise<Record<string, unknown>> {
  const raw = rawCommands(scenario);
  const commands = {
    ...(raw.install !== undefined ? { install: raw.install } : {}),
    build: `${raw.build} && ${hiddenCommand('build', caseDir)}`,
    test: `${raw.test} && ${hiddenCommand('test', caseDir)}`,
  };
  const limits = { files: 10, lines: 400, rewinds: rewindsFor(scenario), 'step-timeout-minutes': 20, 'revision-rounds': REVISION_ROUNDS };
  if (scenario.fixture === 'notes') {
    return {
      name: 'notes',
      repo: 'eval/notes',
      base: 'main',
      stack: 'TypeScript on Node 24 without dependencies: a notes library and CLI. Tests use node:test on .ts files (node strips types). The design is docs/DESIGN.md.',
      commands,
      tests: ['test/**'],
      protected: ['docs/**'],
      limits,
    };
  }
  if (scenario.fixture === 'pages') {
    return {
      name: 'pages',
      repo: 'eval/pages',
      base: 'main',
      stack: 'TypeScript on Node 24 without dependencies: a tiny web app (node:http) listing bookmarks. Tests use node:test on .ts files (node strips types).',
      commands,
      tests: ['test/**'],
      protected: [],
      limits,
      accept: {
        kind: 'web',
        start: 'node src/server.ts',
        url: 'http://127.0.0.1:{port}/',
        'ready-timeout-seconds': 30,
        notes: 'A web app: `GET /` is the page, `GET /api/bookmarks` the JSON. Use curl (or Playwright when its browser works) against the started server.',
      },
    };
  }
  const self = await loadProjectConfig(join(FACTORY_ROOT, 'projects', 'anthill-factory.yml'));
  return { name: self.name, repo: self.repo, base: 'main', stack: self.stack, commands, tests: self.tests, protected: self.protected, limits };
}

/** The patch the `self` origin applies on top of `SELF_COMMIT` (EVAL_SPEC.md B2), in `eval/fixtures/`. */
export const SELF_PATCH = 'self.patch';

/** The fixture patch of a scenario: `self.patch` for `self`, null for `notes`. */
export function fixturePatchOf(scenario: Scenario): string | null {
  return scenario.fixture === 'self' ? SELF_PATCH : null;
}

/** Creates the case's bare origin repository; returns its path. */
async function createOrigin(scenario: Scenario, caseDir: string): Promise<string> {
  const origin = join(caseDir, 'origin.git');
  if (scenario.fixture === 'notes' || scenario.fixture === 'pages') {
    const src = join(caseDir, 'origin-src');
    await cp(join(EVAL_DIR, 'fixtures', scenario.fixture), src, { recursive: true, filter: (path) => !/[\\/]node_modules([\\/]|$)/.test(path) });
    await git(src, 'init -b main');
    await git(src, 'add -A');
    await git(src, `commit -m "${scenario.fixture} fixture"`);
    await git(caseDir, `clone --bare "${posix(src)}" origin.git`);
    return origin;
  }
  // self: main = SELF_COMMIT plus one commit applying eval/fixtures/self.patch.
  await git(caseDir, `clone --bare --no-local "${posix(FACTORY_ROOT)}" origin.git`);
  const sha = (await git(origin, `rev-parse "${SELF_COMMIT}^{commit}"`)).trim();
  const patchDir = join(caseDir, 'origin-patch');
  await git(origin, `worktree add --detach "${posix(patchDir)}" ${sha}`);
  try {
    await git(patchDir, `apply "${posix(join(EVAL_DIR, 'fixtures', SELF_PATCH))}"`);
    await git(patchDir, 'add -A');
    await git(patchDir, `commit -m "eval: apply ${SELF_PATCH}"`);
    const patched = (await git(patchDir, 'rev-parse HEAD')).trim();
    await git(origin, `update-ref refs/heads/main ${patched}`);
  } finally {
    await git(origin, `worktree remove --force "${posix(patchDir)}"`);
  }
  await git(origin, 'symbolic-ref HEAD refs/heads/main');
  return origin;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Builds and tests the task branch in a fresh worktree and runs every hidden check. */
async function finalVerification(scenario: Scenario, caseDir: string, home: string, project: ProjectConfig, log: (line: string) => void): Promise<FinalVerification> {
  const none: FinalVerification = { build: false, test: false, checks: Object.fromEntries(scenario.checks.map((c) => [c.id, false])) };
  const branch = await lastBranch(home);
  if (branch === undefined) {
    log('final: no task branch');
    return none;
  }
  const repo = repoPath(home, project.name);
  const path = join(caseDir, 'final');
  await createDetachedWorktree(repo, path, branch);
  const lines: string[] = [`branch ${branch}`];
  try {
    const raw = rawCommands(scenario);
    const run = async (name: string, command: string): Promise<boolean> => {
      const result = await exec(command, { cwd: path, timeoutMs: FINAL_TIMEOUT_MS });
      lines.push(`--- ${name}: ${command} → exit ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}`, result.output);
      return result.exitCode === 0;
    };
    if (raw.install !== undefined && !(await run('install', raw.install))) return none;
    const build = await run('build', raw.build);
    const test = await run('test', raw.test);
    const checked = await runChecks(scenario.checks, path, join(caseDir, 'final-contract'));
    lines.push('--- hidden checks', checked.text);
    log(`final: build ${build ? 'passed' : 'FAILED'}, test ${test ? 'passed' : 'FAILED'}, checks ${checked.runs.map((r) => `${r.id} ${r.passed ? 'passed' : 'FAILED'}`).join(', ') || 'none'}`);
    return { build, test, checks: Object.fromEntries(checked.runs.map((r) => [r.id, r.passed])) };
  } finally {
    await writeFile(join(caseDir, 'final.log'), `${lines.join('\n')}\n`, 'utf8');
    await removeWorktree(repo, path).catch(() => undefined);
  }
}

/** The branch of the task's last run that prepared a workspace. */
async function lastBranch(home: string): Promise<string | undefined> {
  const tasks = await createTaskStore(home, 'EVAL').list();
  const task = tasks[0];
  if (task === undefined) return undefined;
  const runs = await readRunData(home, task.id);
  for (const run of [...runs].reverse()) {
    try {
      const workspace = JSON.parse(await readFile(join(home, 'runs', task.id, String(run.n), 'workspace.json'), 'utf8')) as { branch?: unknown };
      if (typeof workspace.branch === 'string') return workspace.branch;
    } catch {
      // no workspace in this run
    }
  }
  return undefined;
}

/** Runs one case and writes `<caseDir>/result.json`. Never throws: a failure is the result's `harnessError`. */
export async function runCase(options: CaseOptions): Promise<CaseResult> {
  const { scenario, strategy, cacheTtl, repeat, log } = options;
  setGitEnv();
  const caseDir = join(options.out, caseName(scenario.id, strategy, cacheTtl, repeat));
  const home = join(caseDir, 'home');
  const startedAt = new Date().toISOString();
  const endings: RunEnding[] = [];
  let final: FinalVerification = { build: false, test: false, checks: Object.fromEntries(scenario.checks.map((c) => [c.id, false])) };
  let harnessError: string | undefined;
  let taskId = '';

  // An existing case directory is another case's: never write into it.
  const collision = existsSync(caseDir);
  try {
    if (collision) throw new Error(`${caseDir} already exists`);
    await mkdir(join(home, 'projects'), { recursive: true });
    const origin = await createOrigin(scenario, caseDir);

    // ---- config, written for inspection and loaded back through the factory's own parser ----
    const models = { ...DEFAULT_EVAL_MODELS, ...options.models };
    const factoryFile = join(home, 'factory.yml');
    await writeFile(factoryFile, stringifyYaml({ home, 'task-prefix': 'EVAL', models, 'dry-run': true, agents: { session: strategy, 'cache-ttl': cacheTtl } }), 'utf8');
    const factory: FactoryConfig = await loadFactoryConfig(factoryFile);
    const projectData = await projectYaml(scenario, caseDir);
    const projectFile = join(home, 'projects', `${String(projectData.name)}.yml`);
    await writeFile(projectFile, stringifyYaml(projectData), 'utf8');
    const project = await loadProjectConfig(projectFile);

    // ---- thread, channel, task ----
    const threadFile = join(caseDir, 'thread.json');
    const threadTs = tsOf(Date.now());
    const messages: ThreadMessage[] = [{ ts: threadTs, user: EVAL_USER, text: scenario.task.description }];
    await writeFile(threadFile, `${JSON.stringify(messages, null, 2)}\n`, 'utf8');
    const consoleLog = join(caseDir, 'console.log');
    const channel = createConsoleChannel(threadFile, (line) => appendFileSync(consoleLog, `${line}\n`, 'utf8'));
    const thread = { channel: CONSOLE_CHANNEL_ID, threadTs };
    const tasks = createTaskStore(home, factory.taskPrefix);
    const task = await tasks.create({
      title: scenario.task.title,
      type: 'feature',
      project: project.name,
      source: `slack:${CONSOLE_CHANNEL_ID}/${threadTs}/${threadTs}`,
      description: scenario.task.description,
      status: 'triaged',
    });
    taskId = task.id;
    await tasks.update(task.id, { auto: true, flow: scenario.flow, sketch: 'none', signoff: scenario.flow === 'solution' });
    await tasks.setAcceptance(task.id, scenario.task.criteria);
    await writeRound(caseDir, scenario.checks, 0);

    // ---- pipeline ----
    const agents: AgentRunner = options.dryAgents
      ? createDryAgents(scenario, cacheTtl)
      : createSdkAgentRunner({ stepTimeoutMs: Math.round(project.limits.stepTimeoutMinutes * 60_000), cacheTtl });
    const pipeline = createTaskPipeline({ factory, project, channel, agents, tasks, remote: origin }, taskSteps({ remote: origin }));
    const gates = pipeline.steps.findIndex((s) => s.name === 'gates');
    if (gates < 0) throw new Error('the task pipeline has no gates step');
    pipeline.steps.splice(gates, 0, evalRoundStep(caseDir, scenario.checks));
    options.patchSteps?.(pipeline.steps);

    let answers = 0;
    for (let n = 1; ; n += 1) {
      if (n > MAX_RUNS) {
        harnessError = 'too many runs';
        break;
      }
      const result = await pipeline.run(task.id, thread, n === 1 ? { startAt: scenario.flow === 'solution' ? 'survey' : 'prepare' } : {});
      endings.push(result.ending);
      log(`run ${n}: ${result.ending.kind} at ${result.ending.step}${result.ending.reason !== '' ? ` (${result.ending.reason})` : ''}`);
      if (result.harnessError) {
        harnessError = `${result.ending.reason}${result.exitErrors.length > 0 ? `; ${result.exitErrors.join('; ')}` : ''}`;
        break;
      }
      if (result.ending.kind !== 'suspended' || !result.ending.step.endsWith('sign-off')) break;
      const answer = scenario.answers[answers];
      if (answer === undefined) {
        harnessError = `suspended at ${result.ending.step} with no scripted answer left`;
        break;
      }
      answers += 1;
      if (options.feedbackDelayMinutes > 0) {
        log(`waiting ${options.feedbackDelayMinutes} min before answer ${answers}`);
        await sleep(options.feedbackDelayMinutes * 60_000);
      }
      const suspended = await readSuspended(createWorkDir(home, task.id));
      const posted = JSON.parse(await readFile(threadFile, 'utf8')) as ThreadMessage[];
      posted.push({ ts: answerTs(suspended?.postedAt, Date.now()), user: EVAL_USER, text: answer });
      await writeFile(threadFile, `${JSON.stringify(posted, null, 2)}\n`, 'utf8');
      log(`answer ${answers}: ${answer}`);
    }

    final = await finalVerification(scenario, caseDir, home, project, log);
  } catch (err) {
    harnessError = err instanceof Error ? err.message : String(err);
    log(`harness error: ${harnessError}`);
  }

  const runs = taskId === '' || collision ? [] : await readRunData(home, taskId);
  const result = buildCaseResult({
    scenario,
    strategy,
    cacheTtl,
    fixturePatch: fixturePatchOf(scenario),
    repeat,
    startedAt,
    endedAt: new Date().toISOString(),
    endings,
    runs,
    final,
    ...(harnessError !== undefined ? { harnessError } : {}),
  });
  if (collision) return result;
  await mkdir(caseDir, { recursive: true });
  await writeFile(join(caseDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return result;
}
