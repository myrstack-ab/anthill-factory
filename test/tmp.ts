import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Creates a fresh temporary directory under the OS temp directory. */
export function makeTmpDir(label: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `factory-${label}-`));
}

/** Removes a temporary directory; retries cover Windows handles released late. */
export async function removeTmpDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
