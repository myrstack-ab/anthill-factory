import { spawn, spawnSync } from 'node:child_process';

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  /** Merged over the process environment; an undefined value removes the variable. */
  env?: Record<string, string | undefined>;
}

export interface ExecResult {
  /** The command's exit code; -1 when it could not start, was killed by a signal, or timed out without a code. */
  exitCode: number;
  /** stdout and stderr combined, in arrival order. */
  output: string;
  timedOut: boolean;
}

/** How long to wait for the pipes to close after killing a timed-out command. */
const KILL_GRACE_MS = 5000;

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // already gone
  }
}

/**
 * Runs a command line through the platform shell. Always resolves: a non-zero
 * exit, a spawn failure and a timeout are all reported in the result.
 */
export function exec(command: string, options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ exitCode, output, timedOut });
    };

    const child = spawn(command, {
      shell: true,
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      windowsHide: true,
      detached: process.platform !== 'win32', // own process group, so the whole tree can be killed
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killTree(child.pid);
      grace = setTimeout(() => finish(-1), KILL_GRACE_MS);
    }, options.timeoutMs);

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.on('error', (err) => {
      output += `${output && !output.endsWith('\n') ? '\n' : ''}${err.message}\n`;
      finish(-1);
    });
    child.on('close', (code) => finish(timedOut ? code || -1 : (code ?? -1)));
  });
}
