import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../git/workspace.js';

/** The factory's own checkout: the directory holding package.json, two levels above this file. */
export const FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The `factory` artifact of a run: the commit of the factory's checkout the run executed at (HEAD at its start). */
export interface FactoryArtifact {
  commit: string | null;
}

/** HEAD of the factory checkout, or null when it cannot be read. Never throws. */
export async function factoryCommit(root: string = FACTORY_ROOT): Promise<string | null> {
  try {
    const sha = (await git(root, 'rev-parse HEAD', 30_000)).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
