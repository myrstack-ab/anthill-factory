import { dataBlock } from '../agents/prompt.js';
import type { RunContext } from '../types.js';
import { parseSignoffSlot, slotFile } from '../work/slots.js';

/** What `implement` and `review` get from the work directory (ROUTE_SPEC §6). */
export interface References {
  /** The `references` placeholder: the filled slots as data blocks and the approved option's files, or `None.` */
  text: string;
  /** The work directory when anything is referenced, so the agent may read the files named. */
  readRoots: string[];
}

export const NO_REFERENCES = 'None.';

/**
 * The references of a task run (ROUTE_SPEC §6): the filled `context` slot, the filled `signoff`
 * slot and, for an approved sketch, the chosen option's source file and picture path (absolute).
 * With anything referenced, the work directory is a read root.
 */
export async function buildReferences(ctx: RunContext): Promise<References> {
  const work = ctx.work;
  if (work === undefined) return { text: NO_REFERENCES, readRoots: [] };
  const parts: string[] = [];
  const context = await work.read('context');
  if (context !== undefined) {
    parts.push('### Context', 'A document gathered for this task:', '', dataBlock('context', context.trim()));
  }
  const signoffText = await work.read('signoff');
  if (signoffText !== undefined) {
    if (parts.length > 0) parts.push('');
    parts.push('### Sign-off', 'A person approved this before the build:', '', dataBlock('signoff', signoffText.trim()));
    const signoff = parseSignoffSlot(signoffText);
    if (signoff?.subject === 'sketches' && signoff.source !== undefined) {
      parts.push(
        '',
        `### Approved sketch: option ${signoff.option ?? '?'} of round ${signoff.round ?? '?'}`,
        `- Source: ${slotFile(work, signoff.source)}`,
        ...(signoff.picture !== undefined ? [`- Picture: ${slotFile(work, signoff.picture)}`] : []),
        '',
        'This option is the design to build. Read the source for exact structure, styles and copy; read the picture to see it.',
      );
    }
  }
  if (parts.length === 0) return { text: NO_REFERENCES, readRoots: [] };
  return { text: parts.join('\n'), readRoots: [work.path] };
}
