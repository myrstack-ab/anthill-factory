/** The hard-coded rules of the PR review gate (FACTORY_SPEC §16). Pure: a rule reads only the changelist. */

export interface ChangedFile {
  path: string;
  /** The old path of a renamed file. */
  previousPath?: string;
}

export type RuleResult = { pass: true } | { pass: false; reason: string };

export const PR_REVIEW_RULES = ['docs-only'] as const;
export type PrReviewRule = (typeof PR_REVIEW_RULES)[number];

export const DOC_EXTENSIONS: readonly string[] = ['md', 'markdown', 'txt', 'rst', 'adoc', 'asciidoc'];
export const DOC_BASENAMES: readonly string[] = [
  'license',
  'notice',
  'authors',
  'contributors',
  'changelog',
  'copying',
];
/** The sanity check: a file with any of these as a dot-segment of its name is code, whatever else it looks like. */
export const CODE_EXTENSIONS: readonly string[] = [
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp',
  'hpp', 'cs', 'swift', 'php', 'sh', 'bash', 'zsh', 'ps1', 'sql', 'json', 'yml', 'yaml', 'toml', 'html',
  'css', 'scss', 'vue', 'svelte', 'lua', 'pl', 'scala', 'dart', 'ex', 'exs', 'mdx',
];

function docFileProblem(path: string): string | undefined {
  const base = (path.split('/').pop() ?? path).toLowerCase();
  const parts = base.split('.');
  if (parts.slice(1).some((p) => CODE_EXTENSIONS.includes(p))) return `${path} is a code file`;
  if (parts.length === 1) {
    return DOC_BASENAMES.includes(base) ? undefined : `${path} is not a documentation file`;
  }
  const ext = parts[parts.length - 1] ?? '';
  return DOC_EXTENSIONS.includes(ext) ? undefined : `${path} is not a documentation file`;
}

/** Passes when every changed file (and every rename source) is documentation. Never reads diff content. */
export function docsOnly(files: ChangedFile[]): RuleResult {
  if (files.length === 0) return { pass: false, reason: 'no changed files' };
  for (const f of files) {
    for (const p of [f.path, ...(f.previousPath !== undefined ? [f.previousPath] : [])]) {
      const problem = docFileProblem(p);
      if (problem !== undefined) return { pass: false, reason: problem };
    }
  }
  return { pass: true };
}

export const RULES: Record<PrReviewRule, (files: ChangedFile[]) => RuleResult> = {
  'docs-only': docsOnly,
};
