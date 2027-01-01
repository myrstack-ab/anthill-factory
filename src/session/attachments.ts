import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { ChannelFile } from '../channel/channel.js';

export const MAX_ATTACHMENTS = 10;

export interface NamedAttachment {
  path: string;
  title?: string;
}

export interface SkippedAttachment {
  path: string;
  reason: string;
}

function inside(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Checks the files a session reply names; never throws, each failure becomes a skipped entry. */
export async function checkAttachments(
  named: NamedAttachment[],
  options: { cwd: string; roots: string[] },
): Promise<{ files: ChannelFile[]; skipped: SkippedAttachment[] }> {
  const files: ChannelFile[] = [];
  const skipped: SkippedAttachment[] = [];
  const realRoots: string[] = [];
  for (const root of options.roots) {
    try {
      realRoots.push(await realpath(root));
    } catch {
      // a missing root allows nothing
    }
  }
  const seen = new Set<string>();
  for (const entry of named) {
    const skip = (reason: string): void => {
      skipped.push({ path: entry.path, reason });
    };
    let real: string;
    try {
      real = await realpath(resolve(options.cwd, entry.path));
    } catch {
      skip('not found');
      continue;
    }
    if (seen.has(real)) continue;
    if (files.length >= MAX_ATTACHMENTS) {
      skip(`more than ${MAX_ATTACHMENTS} files`);
      continue;
    }
    if (!realRoots.some((root) => inside(root, real))) {
      skip('outside the checkout and the factory home');
      continue;
    }
    try {
      if (!(await stat(real)).isFile()) {
        skip('not a file');
        continue;
      }
    } catch {
      skip('not found');
      continue;
    }
    try {
      await access(real, constants.R_OK);
    } catch {
      skip('not readable');
      continue;
    }
    seen.add(real);
    files.push({ path: real, title: entry.title ?? basename(real) });
  }
  return { files, skipped };
}
