import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Step } from '../src/types.js';
import { FACTORY_ROOT, EVAL_DIR } from './scenarios.js';
import type { CheckKind, HiddenCheck } from './scenarios.js';

// Fault injection (EVAL_SPEC.md B5): the `eval-round` step counts gate rounds and activates the
// hidden checks of the round; the hidden-check runner runs the active checks of one kind.

/** `<case>/round`: the current gate round (0 before the first `gates`). */
export const ROUND_FILE = 'round';
/** `<case>/active.json`: the hidden checks active in the current round. */
export const ACTIVE_FILE = 'active.json';

/** The line the runner prints for a failed check; the harness matches it in rewind findings. */
export function failedLine(id: string): string {
  return `HIDDEN-CHECK ${id} FAILED`;
}

/** The ids of the hidden checks a text (rewind findings) reports as failed, in order of first mention. */
export function failedChecksIn(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/HIDDEN-CHECK (\S+) FAILED/g)) {
    if (!ids.includes(match[1]!)) ids.push(match[1]!);
  }
  return ids;
}

/** The checks active in a gate round: those whose round is at most `round`. */
export function activeChecks(checks: readonly HiddenCheck[], round: number): HiddenCheck[] {
  return checks.filter((c) => c.round <= round);
}

/** The current round of a case; 0 when the file is missing or unreadable. */
export async function readRound(caseDir: string): Promise<number> {
  try {
    const n = Number((await readFile(join(caseDir, ROUND_FILE), 'utf8')).trim());
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Writes the round file and the active checks of that round. */
export async function writeRound(caseDir: string, checks: readonly HiddenCheck[], round: number): Promise<HiddenCheck[]> {
  const active = activeChecks(checks, round);
  await mkdir(caseDir, { recursive: true });
  await writeFile(join(caseDir, ROUND_FILE), `${round}\n`, 'utf8');
  await writeFile(join(caseDir, ACTIVE_FILE), `${JSON.stringify(active, null, 2)}\n`, 'utf8');
  return active;
}

/** The active checks of a case; none when `active.json` is missing or unreadable. */
export async function readActive(caseDir: string): Promise<HiddenCheck[]> {
  try {
    const parsed = JSON.parse(await readFile(join(caseDir, ACTIVE_FILE), 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as HiddenCheck[]) : [];
  } catch {
    return [];
  }
}

/**
 * The `eval-round` step, inserted right before `gates`: increments the case's round and writes the
 * checks active from it. It never fails the run; it returns `continue`.
 */
export function evalRoundStep(caseDir: string, checks: readonly HiddenCheck[]): Step {
  return {
    name: 'eval-round',
    async run() {
      try {
        await writeRound(caseDir, checks, (await readRound(caseDir)) + 1);
      } catch (err) {
        console.error(`eval-round: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { kind: 'continue' };
    },
  };
}

// ---- the runner ----

/** The factory's TypeScript compiler and tsx loader, used for every fixture. */
export const TSC = join(FACTORY_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
export const TYPE_ROOTS = join(FACTORY_ROOT, 'node_modules', '@types');
export const TSX_CLI = join(FACTORY_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
export const TSX_LOADER = pathToFileURL(join(FACTORY_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
export const HIDDEN_SCRIPT = join(EVAL_DIR, 'hidden.ts');

const quote = (path: string): string => `"${path.replace(/\\/g, '/')}"`;

/** The command a case's `commands.<kind>` ends with: `&& node <tsx> <eval>/hidden.ts <kind> <case>`. */
export function hiddenCommand(kind: CheckKind, caseDir: string): string {
  return `node ${quote(TSX_CLI)} ${quote(HIDDEN_SCRIPT)} ${kind} ${quote(caseDir)}`;
}

export interface CheckRun {
  id: string;
  passed: boolean;
  output: string;
}

/** Lines of a check's output kept in the runner's output. */
export const CHECK_OUTPUT_LINES = 40;

function tail(text: string, n: number): string {
  return text.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n').slice(-n).join('\n');
}

function run(file: string, args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

/** The tsconfig compiling a contract file against the worktree's sources (`@worktree/*` → `<worktree>/*`). */
export function contractTsconfig(contractFile: string, worktree: string): unknown {
  return {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2023'],
      types: ['node'],
      typeRoots: [TYPE_ROOTS.replace(/\\/g, '/')],
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      paths: { '@worktree/*': [`${worktree.replace(/\\/g, '/')}/*`] },
    },
    files: [contractFile.replace(/\\/g, '/')],
  };
}

/** Runs one check against a worktree. `contractRoot`: where generated contract tsconfigs go. */
export async function runCheck(check: HiddenCheck, worktree: string, contractRoot: string): Promise<CheckRun> {
  if (check.kind === 'test') {
    const result = await run(process.execPath, ['--import', TSX_LOADER, '--test', '--test-reporter=spec', check.file], worktree, {
      EVAL_WORKTREE: worktree,
      EVAL_TSX_LOADER: TSX_LOADER,
    });
    return { id: check.id, passed: result.code === 0, output: result.output };
  }
  const dir = join(contractRoot, check.id);
  await mkdir(dir, { recursive: true });
  const config = join(dir, 'tsconfig.json');
  await writeFile(config, `${JSON.stringify(contractTsconfig(check.file, worktree), null, 2)}\n`, 'utf8');
  const result = await run(process.execPath, [TSC, '--noEmit', '-p', config], worktree, {});
  return { id: check.id, passed: result.code === 0, output: result.output };
}

/** Runs checks in order; the text is what the hidden-check runner prints. */
export async function runChecks(checks: readonly HiddenCheck[], worktree: string, contractRoot: string): Promise<{ runs: CheckRun[]; text: string }> {
  const runs: CheckRun[] = [];
  for (const check of checks) runs.push(await runCheck(check, worktree, contractRoot));
  const failed = runs.filter((r) => !r.passed);
  const text = [
    ...failed.map((r) => `--- check ${r.id} ---\n${tail(r.output, CHECK_OUTPUT_LINES)}`),
    ...runs.map((r) => (r.passed ? `HIDDEN-CHECK ${r.id} passed` : failedLine(r.id))),
  ].join('\n');
  return { runs, text };
}
