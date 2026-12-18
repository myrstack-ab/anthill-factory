import { dataBlock } from '../agents/prompt.js';
import { git, gitRaw, quoteArg, revParse } from '../git/workspace.js';
import type { WorkDir } from '../work/workdir.js';

// The brief (SURVEY_SPEC.md §3.3, §3.5): the map of the code a task touches that `survey` writes to
// the `brief` slot and `plan`, `sketch` and `implement` start from.

/** The sections of a brief, in order; the `survey` agent writes each as a `## ` heading. */
export const BRIEF_SECTIONS = ['Overview', 'Files', 'Interfaces', 'Data', 'Tests', 'Conventions', 'Docs', 'Gaps'] as const;

/** The longest brief text the agent may write, in characters (trimmed). */
export const MAX_BRIEF_CHARS = 40_000;

/** At most this many changed paths in a drift line; the rest are counted. */
export const DRIFT_MAX_PATHS = 50;

/**
 * The problems of the brief text an agent wrote: empty, longer than `MAX_BRIEF_CHARS` (trimmed), or
 * missing a `## <section>` heading line of `BRIEF_SECTIONS`. Empty when the text passes.
 */
export function checkBrief(text: string): string[] {
  const trimmed = text.replace(/\r\n/g, '\n').trim();
  if (trimmed === '') return ['the brief is empty'];
  const problems: string[] = [];
  if (trimmed.length > MAX_BRIEF_CHARS) problems.push(`the brief has ${trimmed.length} characters; at most ${MAX_BRIEF_CHARS} are allowed`);
  const headings = new Set(trimmed.split('\n').map((line) => /^## (.+?)\s*$/.exec(line)?.[1]).filter((h): h is string => h !== undefined));
  for (const section of BRIEF_SECTIONS) {
    if (!headings.has(section)) problems.push(`the section \`## ${section}\` is missing`);
  }
  return problems;
}

/**
 * The `brief` slot text: the title `# Brief — <id>`, the lines `- Base: <sha>` and `- Made: <ISO
 * time>`, then the agent's text from its `## Overview` heading on (anything before it is dropped).
 */
export function renderBrief(id: string, baseSha: string, made: Date, text: string): string {
  const body = text.replace(/\r\n/g, '\n').trim();
  const start = body.search(/^## Overview\s*$/m);
  return `# Brief — ${id}\n- Base: ${baseSha}\n- Made: ${made.toISOString()}\n\n${start > 0 ? body.slice(start) : body}\n`;
}

/** The `- Base:` sha of a brief, or undefined when it has none. */
export function briefBase(text: string): string | undefined {
  return /^- Base: ([0-9a-f]{40,64})\s*$/m.exec(text.replace(/\r\n/g, '\n'))?.[1];
}

/** The drift line for a list of changed paths: at most `DRIFT_MAX_PATHS`, then `and <n> more`. */
export function driftLine(paths: readonly string[]): string {
  const shown = paths.slice(0, DRIFT_MAX_PATHS).join(', ');
  const more = paths.length > DRIFT_MAX_PATHS ? `, and ${paths.length - DRIFT_MAX_PATHS} more` : '';
  return `Files changed on the base since the brief was made: ${shown}${more}`;
}

/** The line when the brief's base is not in the history of the code read now. */
export const REWRITTEN_LINE = 'The base was rewritten since the brief was made; verify what you rely on.';

/**
 * The `brief` placeholder of `plan`, `sketch` and `implement` (SURVEY_SPEC.md §3.5): `None.` when the
 * slot is empty, else the brief as a data block. When `head` (a revision in `repo`, default `HEAD`)
 * is not the brief's base, a line before the block names the files changed between them
 * (`driftLine`), or says the base was rewritten when the brief's base is not an ancestor of `head`.
 */
export async function briefBlock(work: WorkDir, repo: string, head = 'HEAD'): Promise<string> {
  const text = await work.read('brief');
  if (text === undefined) return 'None.';
  const block = dataBlock('brief', text.trim());
  const base = briefBase(text);
  if (base === undefined) return block;
  const headSha = await revParse(repo, head);
  if (headSha === base) return block;
  const ancestor = await gitRaw(repo, `merge-base --is-ancestor ${quoteArg(base)} ${quoteArg(headSha)}`);
  if (ancestor.exitCode !== 0) return `${REWRITTEN_LINE}\n\n${block}`;
  const output = await git(repo, `-c core.quotepath=false diff --no-color --no-ext-diff --no-renames --name-only ${quoteArg(base)} ${quoteArg(headSha)}`);
  const paths = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return paths.length === 0 ? block : `${driftLine(paths)}\n\n${block}`;
}
