import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Creates a fresh temporary directory under the OS temp directory. The path is
 * canonical (symlinks resolved): on macOS /tmp and /var are symlinks into
 * /private, and code that reports a resolved cwd would otherwise differ from it.
 */
export async function makeTmpDir(label: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `factory-${label}-`)));
}

/** Removes a temporary directory; retries cover Windows handles released late. */
export async function removeTmpDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
