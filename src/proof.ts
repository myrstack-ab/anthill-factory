import { z } from 'zod';
import type { PendingFile } from './git/workspace.js';
import { CHANGE_TYPES, PROOF_KINDS, PROOF_KIND_TYPE } from './types.js';
import type { ChangeType, ProofKind } from './types.js';

/** A classification: one or more known change types (FACTORY_SPEC §7.6). No transform: the schema goes to the SDK as JSON Schema; see `uniqueTypes`. */
export const changeTypesSchema = z.array(z.enum(CHANGE_TYPES)).min(1);

/** The types without duplicates, in first-seen order. */
export function uniqueTypes(types: readonly ChangeType[]): ChangeType[] {
  return [...new Set(types)];
}

export interface ProofSettings {
  /** Directory in the repository; material goes in `<dir>/<task-id>/<kind>/`. */
  dir: string;
  kinds: Record<ProofKind, { proof: boolean; report: boolean }>;
}

/** The proof settings of a project with no `proof` block: every kind on. */
export const DEFAULT_PROOF: ProofSettings = {
  dir: '.factory/proof',
  kinds: {
    screenshots: { proof: true, report: true },
    'load-test': { proof: true, report: true },
    'spec-change': { proof: true, report: true },
    'feature-docs': { proof: true, report: true },
  },
};

export interface ProofRequirement {
  kind: ProofKind;
  changeType: ChangeType;
  /** Whether a `REPORT.md` is required next to the material. */
  report: boolean;
}

/** Kinds whose change type is in `types` and whose proof is on; report = proof && report (no proof ⇒ no report). */
export function requiredProof(types: readonly ChangeType[], settings: ProofSettings): ProofRequirement[] {
  const reqs: ProofRequirement[] = [];
  for (const kind of PROOF_KINDS) {
    const changeType = PROOF_KIND_TYPE[kind];
    const setting = settings.kinds[kind];
    if (!types.includes(changeType) || !setting.proof) continue;
    reqs.push({ kind, changeType, report: setting.proof && setting.report });
  }
  return reqs;
}

/** `<dir>/<task-id>/<kind>`, without a trailing slash. */
export function materialDir(settings: ProofSettings, taskId: string, kind: ProofKind): string {
  return `${settings.dir.replace(/\/+$/, '')}/${taskId}/${kind}`;
}

export const REPORT_FILE = 'REPORT.md';
export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

export function isImage(path: string): boolean {
  const lower = path.toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** What is missing for one requirement among the given files; [] when satisfied. */
export function missingMaterial(req: ProofRequirement, files: readonly PendingFile[], settings: ProofSettings, taskId: string): string[] {
  const dir = materialDir(settings, taskId, req.kind);
  const mine = files.filter((f) => f.status !== 'deleted' && f.path.startsWith(`${dir}/`)).map((f) => f.path.slice(dir.length + 1));
  const missing: string[] = [];
  const material = mine.filter((p) => p !== REPORT_FILE);
  if (req.kind === 'screenshots') {
    if (!material.some(isImage)) missing.push(`no image under ${dir}/`);
  } else if (material.length === 0) {
    missing.push(`no material under ${dir}/`);
  }
  if (req.report && !mine.includes(REPORT_FILE)) missing.push(`no ${REPORT_FILE} in ${dir}/`);
  return missing;
}

/** A link to a file at a commit that renders raw on GitHub. */
export function materialUrl(repo: string, sha: string, path: string): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repo}/blob/${sha}/${encoded}?raw=true`;
}

const BRIEFS: Record<ProofKind, string> = {
  screenshots: 'Screenshots of the changed UI: capture them with a script that runs the project (for example Playwright). At least one image (png, jpg, gif or webp) is required.',
  'load-test': 'A load test of the changed code path: the script, and its recorded results (before and after when you can).',
  'spec-change': 'The change to the specification that the new behaviour implies: the updated spec text, or a document describing the old and new behaviour.',
  'feature-docs': 'Documentation of the new feature: what it does and how to use it.',
};

/** The prompt text per required kind: directory, expected material and whether `REPORT.md` is required. */
export function proofBrief(reqs: readonly ProofRequirement[], settings: ProofSettings, taskId: string): string {
  return reqs
    .map(
      (req) =>
        `### ${req.kind} (change type ${req.changeType})\nDirectory: \`${materialDir(settings, taskId, req.kind)}/\`\n${BRIEFS[req.kind]}\n` +
        (req.report
          ? `Also write \`${REPORT_FILE}\` in that directory: what shipped and what follows from it, for a reviewer who does not read the code.`
          : `No \`${REPORT_FILE}\` is required.`),
    )
    .join('\n\n');
}
