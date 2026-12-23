import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../exec.js';
import { createDetachedWorktree, ensureClone, networkGit, quoteArg, removeWorktree, repoPath, revParse } from '../git/workspace.js';

/** The outcome of one onboarding check. */
export interface CheckResult {
  passed: boolean;
  lines: string[];
  /** What must change on the factory server for the project to work. */
  serverChanges: string[];
}

/** The git error line of a failed command (the first fatal/error line, else the last line). */
function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  return lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines.pop() ?? '';
}

/** The remote's HEAD branch (or the check of a given `base`), or the error text. Uses the GitHub App credentials. */
export async function remoteHead(remote: string, base?: string): Promise<{ branch: string } | { error: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'onboard-ls-'));
  try {
    let out: string;
    try {
      out = await networkGit(cwd, `ls-remote --symref ${quoteArg(remote)} HEAD`, 60_000);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return { error: `is unreachable or not a git repository: ${lastLine(text)}` };
    }
    if (!/^[0-9a-f]{40,64}\s+HEAD$/m.test(out)) return { error: 'has no commits' };
    if (base !== undefined) {
      let listed: string;
      try {
        listed = await networkGit(cwd, `ls-remote ${quoteArg(remote)} ${quoteArg(`refs/heads/${base}`)}`, 60_000);
      } catch (err) {
        return { error: `is unreachable or not a git repository: ${lastLine(err instanceof Error ? err.message : String(err))}` };
      }
      if (listed.trim() === '') return { error: `has no base branch ${base}` };
      return { branch: base };
    }
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(out);
    if (m === null) return { error: 'default branch unknown; give base' };
    return { branch: m[1]! };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Sanity check: the factory can clone the repo and `origin/<base>` is a commit. The config was validated before. */
export async function sanityCheck(input: { home: string; name: string; repo: string; remote: string; base: string }): Promise<CheckResult> {
  try {
    const clone = await ensureClone({ home: input.home, project: input.name, repo: input.repo, remote: input.remote });
    const sha = await revParse(clone, `origin/${input.base}`);
    return { passed: true, lines: [`cloned ${input.repo}; origin/${input.base} is ${sha.slice(0, 8)}`], serverChanges: [] };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return { passed: false, lines: [`clone or base branch failed: ${lastLine(text)}`], serverChanges: ['check that the GitHub App is installed on the repository'] };
  }
}

/** The server change a failed command points at. */
export function serverChangeFor(label: string, command: string, result: { exitCode: number; output: string; timedOut: boolean }): string | undefined {
  if (result.timedOut) return `raise limits.step-timeout-minutes (${label} ${command} timed out)`;
  if (result.exitCode === 127 || /command not found|not recognized|ENOENT/i.test(result.output)) {
    return `install ${command.trim().split(/\s+/)[0]} on the factory server (${label} \`${command}\`: ${lastLine(result.output)})`;
  }
  return undefined;
}

/** Dev-environment check: install and build in a throwaway worktree of `origin/<base>`. */
export async function devEnvCheck(input: {
  home: string;
  name: string;
  base: string;
  commands: { install?: string; build?: string };
  timeoutMs: number;
  botIsMember: boolean;
  channelName: string;
}): Promise<CheckResult> {
  const serverChanges: string[] = [];
  if (!input.botIsMember) serverChanges.push(`invite the bot to #${input.channelName}`);
  const steps = (['install', 'build'] as const).flatMap((label) => (input.commands[label] === undefined ? [] : [{ label, command: input.commands[label]! }]));
  if (steps.length === 0) {
    return { passed: true, lines: ['skipped: no install or build command; ask for the commands to check the environment'], serverChanges };
  }
  const clone = repoPath(input.home, input.name);
  const path = join(input.home, 'worktrees', `onboard-${input.name}-dev`);
  const lines: string[] = [];
  let passed = true;
  try {
    await createDetachedWorktree(clone, path, `origin/${input.base}`);
    for (const { label, command } of steps) {
      const result = await exec(command, { cwd: path, timeoutMs: input.timeoutMs });
      if (result.exitCode === 0 && !result.timedOut) {
        lines.push(`${label} \`${command}\`: ok`);
        continue;
      }
      passed = false;
      lines.push(`${label} \`${command}\`: failed (${result.timedOut ? 'timed out' : `exit ${result.exitCode}`}) ${lastLine(result.output)}`);
      const change = serverChangeFor(label, command, result);
      if (change !== undefined) serverChanges.push(change);
      break;
    }
  } catch (err) {
    passed = false;
    lines.push(`environment check failed: ${lastLine(err instanceof Error ? err.message : String(err))}`);
  } finally {
    await removeWorktree(clone, path).catch(() => undefined);
  }
  return { passed, lines, serverChanges };
}
