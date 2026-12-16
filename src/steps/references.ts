import { dataBlock } from '../agents/prompt.js';
import type { RunContext } from '../types.js';
import { parseSignoffSlot, slotFile } from '../work/slots.js';

/** What `implement` and `review` get from the work directory (FACTORY_SPEC §4.5). */
export interface References {
  /** The `references` placeholder: the filled slots as data blocks and the approved option's files, or `None.` */
  text: string;
  /** The work directory when anything is referenced, so the agent may read the files named. */
  readRoots: string[];
}

export const NO_REFERENCES = 'None.';

/** The heading of the spec reference: it says whether a person signed the plan off. */
export function specHeading(signedOff: boolean): string {
  return signedOff
    ? '### Spec (signed off by a person — see "Plan sign-off")'
    : '### Spec (not signed off by a person)';
}

/**
 * The references of a task run (FACTORY_SPEC §4.5): the filled `context` slot, the filled `spec`
 * slot (headed by whether the plan was signed off), the filled `signoff-plan` and `signoff-sketches`
 * slots and, for an approved sketch, the chosen option's source file and picture path (absolute).
 * With anything referenced, the work directory is a read root.
 */
export async function buildReferences(ctx: RunContext): Promise<References> {
  const work = ctx.work;
  if (work === undefined) return { text: NO_REFERENCES, readRoots: [] };
  const parts: string[] = [];
  const section = (...lines: string[]): void => {
    if (parts.length > 0) parts.push('');
    parts.push(...lines);
  };

  const context = await work.read('context');
  if (context !== undefined) section('### Context', 'A document gathered for this task:', '', dataBlock('context', context.trim()));

  const spec = await work.read('spec');
  const planSignoff = await work.read('signoff-plan');
  if (spec !== undefined) {
    section(specHeading(planSignoff !== undefined), 'The solution design for this task:', '', dataBlock('spec', spec.trim()));
  }
  if (planSignoff !== undefined) {
    section('### Plan sign-off', 'A person approved the spec before the build:', '', dataBlock('signoff-plan', planSignoff.trim()));
  }

  const sketchSignoff = await work.read('signoff-sketches');
  if (sketchSignoff !== undefined) {
    section('### Sketch sign-off', 'A person approved this mock-up before the build:', '', dataBlock('signoff-sketches', sketchSignoff.trim()));
    const signoff = parseSignoffSlot(sketchSignoff);
    if (signoff?.subject === 'sketches' && signoff.source !== undefined) {
      section(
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
