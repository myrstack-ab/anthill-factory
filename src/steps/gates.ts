import { exec } from '../exec.js';
import { changedFiles, changedLines, commitAll } from '../git/workspace.js';
import type { ChangedFile } from '../git/workspace.js';
import { CONFIG_CHANGE_PATHS, implementerOf } from '../types.js';
import type { RunContext, Step, StepResult, Task } from '../types.js';

/** Lines of command output kept in artifacts and findings. */
export const TAIL_LINES = 60;

// ---- Glob matching ----

function segmentMatches(pattern: string, segment: string): boolean {
  if (!pattern.includes('*')) return pattern === segment;
  const source = pattern
    .split(/\*+/)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`).test(segment);
}

function segmentsMatch(pattern: string[], pi: number, path: string[], si: number): boolean {
  if (pi === pattern.length) return si === path.length;
  const p = pattern[pi]!;
  if (p === '**') {
    for (let k = si; k <= path.length; k++) {
      if (segmentsMatch(pattern, pi + 1, path, k)) return true;
    }
    return false;
  }
  if (si === path.length) return false;
  return segmentMatches(p, path[si]!) && segmentsMatch(pattern, pi + 1, path, si + 1);
}

/**
 * Matches a repository-relative path against a glob. The glob is a list of
 * `/`-separated segments matched against the whole path: `**` as a segment
 * matches any number of path segments (including none), `*` inside a segment
 * matches any run of characters other than `/`, anything else is literal.
 * Matching is case-sensitive; backslashes in the path count as `/`.
 */
export function matchGlob(glob: string, path: string): boolean {
  const split = (value: string): string[] =>
    value
      .replace(/\\/g, '/')
      .split('/')
      .filter((segment) => segment !== '' && segment !== '.');
  return segmentsMatch(split(glob), 0, split(path), 0);
}

/** True when the path matches at least one of the globs. */
export function matchesAny(globs: readonly string[], path: string): boolean {
  return globs.some((glob) => matchGlob(glob, path));
}

// ---- Command helpers (shared with prepare and prove) ----

/** The last `n` lines of command output, without trailing blank lines. */
export function tailLines(output: string, n: number = TAIL_LINES): string {
  const lines = output.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/** `limits.step-timeout-minutes` in milliseconds. */
export function stepTimeoutMs(ctx: RunContext): number {
  return Math.round(ctx.project.limits.stepTimeoutMinutes * 60 * 1000);
}

/** The task and workspace of a task-pipeline step after `prepare`; the task is re-read from the store. */
export async function requireTaskAndWorkspace(
  ctx: RunContext,
  step: string,
): Promise<{ task: Task; workspace: NonNullable<RunContext['workspace']> }> {
  if (!ctx.task) throw new Error(`${step}: no task in the run context`);
  if (!ctx.workspace) throw new Error(`${step}: no workspace in the run context (prepare has not run)`);
  const task = await ctx.tasks.read(ctx.task.id);
  ctx.task = task;
  return { task, workspace: ctx.workspace };
}

// ---- Gates ----

export type GateName =
  | 'change-exists'
  | 'size'
  | 'protected'
  | 'tests-kept'
  | 'tests-added'
  | 'build'
  | 'lint'
  | 'test';

export interface GateResult {
  name: GateName;
  passed: boolean;
  /** Command gates only. */
  command?: string;
  /** Command gates only. */
  exitCode?: number;
  /** Command gates only: the last 60 lines of the command output. */
  tail?: string;
  /** Structural gates: what was measured, or the offending paths one per line. */
  detail?: string;
}

/** The `gates` artifact: the gates that ran, in order; the last one is the failure when one failed. */
export type GatesArtifact = GateResult[];

export const COMMAND_GATES = ['build', 'lint', 'test'] as const;

export interface StructuralGateInput {
  files: ChangedFile[];
  limits: { files: number; lines: number };
  tests: readonly string[];
  protected: readonly string[];
  /** True when any acceptance criterion has method `test`. */
  hasTestCriterion: boolean;
  /** Globs of protected paths this run may change anyway (the config-change flow). */
  allowed?: readonly string[];
}

/**
 * Evaluates the gates that need no command, in order (`change-exists`, `size`,
 * `protected`, `tests-kept`, `tests-added`), stopping at the first failure.
 */
export function structuralGates(input: StructuralGateInput): GateResult[] {
  const { files, limits } = input;
  const results: GateResult[] = [];
  const add = (name: GateName, passed: boolean, detail: string): boolean => {
    results.push({ name, passed, detail });
    return passed;
  };

  if (!add('change-exists', files.length > 0, files.length > 0 ? `${files.length} file(s) changed` : 'the diff from the base commit is empty')) {
    return results;
  }

  const lines = changedLines(files);
  const sizeOk = files.length <= limits.files && lines <= limits.lines;
  if (!add('size', sizeOk, `${files.length} file(s) changed (limit ${limits.files}), ${lines} line(s) added + removed (limit ${limits.lines})`)) {
    return results;
  }

  const protectedHits = files.filter((file) => matchesAny(input.protected, file.path) && !matchesAny(input.allowed ?? [], file.path)).map((file) => file.path);
  if (!add('protected', protectedHits.length === 0, protectedHits.length === 0 ? 'no protected path changed' : protectedHits.join('\n'))) {
    return results;
  }

  const deletedTests = files
    .filter((file) => file.status === 'deleted' && matchesAny(input.tests, file.path))
    .map((file) => file.path);
  if (!add('tests-kept', deletedTests.length === 0, deletedTests.length === 0 ? 'no test file deleted' : deletedTests.join('\n'))) {
    return results;
  }

  if (!input.hasTestCriterion) {
    add('tests-added', true, 'not required: no criterion has method test');
    return results;
  }
  const touchedTests = files
    .filter((file) => file.status !== 'deleted' && matchesAny(input.tests, file.path))
    .map((file) => file.path);
  add(
    'tests-added',
    touchedTests.length > 0,
    touchedTests.length > 0 ? touchedTests.join('\n') : 'the diff adds or modifies no file matching a tests glob',
  );
  return results;
}

/** The rewind findings for a failed gate: the gate name, then the command output tail or the offending paths. */
export function gateFindings(gate: GateResult): string {
  if (gate.command !== undefined) {
    return `gate ${gate.name} failed: \`${gate.command}\` exited ${gate.exitCode ?? -1}\n${gate.tail ?? ''}`.trimEnd();
  }
  return `gate ${gate.name} failed\n${gate.detail ?? ''}`.trimEnd();
}

function failed(ctx: RunContext, results: GateResult[]): StepResult {
  return { kind: 'rewind', to: implementerOf(ctx.task?.flow), findings: gateFindings(results[results.length - 1]!) };
}

export const gatesStep: Step = {
  name: 'gates',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'gates');

    await commitAll(workspace.path, `${task.id}: ${task.title}`);
    const files = await changedFiles(workspace.path, workspace.baseSha);
    const configChange = task.flow === 'config-change';

    const results: GateResult[] = structuralGates({
      files,
      limits: ctx.project.limits,
      tests: ctx.project.tests,
      protected: ctx.project.protected,
      hasTestCriterion: configChange ? false : task.acceptance.some((criterion) => criterion.method === 'test'),
      ...(configChange ? { allowed: CONFIG_CHANGE_PATHS } : {}),
    });
    if (!results[results.length - 1]!.passed) {
      await ctx.run.write('gates', results);
      return failed(ctx, results);
    }

    for (const name of COMMAND_GATES) {
      const command = ctx.project.commands[name];
      if (command === undefined) continue;
      const result = await exec(command, { cwd: workspace.path, timeoutMs: stepTimeoutMs(ctx) });
      const tail = result.timedOut ? `${tailLines(result.output)}\n(timed out)`.trimStart() : tailLines(result.output);
      results.push({ name, passed: result.exitCode === 0, command, exitCode: result.exitCode, tail });
      if (result.exitCode !== 0) {
        await ctx.run.write('gates', results);
        return failed(ctx, results);
      }
    }

    await ctx.run.write('gates', results);
    return { kind: 'continue' };
  },
};
