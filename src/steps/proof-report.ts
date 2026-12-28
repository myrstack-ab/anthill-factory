import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { callAgent, criteriaBlock, dataBlock, oneLine, projectVars, taskBlock } from '../agents/prompt.js';
import { proofSettings } from '../config.js';
import { commitAll, diffFromBase, pendingFiles, revParse } from '../git/workspace.js';
import { REPORT_FILE, materialDir, materialUrl, missingMaterial, proofBrief, requiredProof } from '../proof.js';
import { PROOF_KINDS, implementerOf } from '../types.js';
import type { ChangeType, ProofKind, RunContext, Step, StepResult } from '../types.js';
import type { ClassifyArtifact } from './classify.js';
import { requireTaskAndWorkspace } from './gates.js';
import { MAX_DIFF_CHARS } from './review.js';

export const proofReportSchema = z.object({
  kinds: z.array(
    z.object({
      kind: z.enum(PROOF_KINDS),
      outcome: z.enum(['produced', 'change-defect', 'unable']),
      note: z.string(),
    }),
  ),
});

/** The `proof-report` artifact (FACTORY_SPEC §7.6). */
export interface ProofReportArtifact {
  changeTypes: ChangeType[];
  proposedTypes: string[];
  /** Required kinds only, all satisfied; empty when no proof is required. */
  kinds: { kind: ProofKind; changeType: ChangeType; files: { path: string; url: string }[]; report: string | null }[];
  costUsd: number;
}

export const PROOF_MISSING = 'proof material missing';
export const PROOF_OUTSIDE_DIR = 'proof agent changed files outside the proof directory';
export const PROOF_DEFECT = 'proof found a defect in the change';

/** A report longer than this is cut in the artifact; the full file stays linked. */
export const MAX_REPORT_CHARS = 6000;

/**
 * The `proof-report` step (FACTORY_SPEC §7.6): an agent independent of the implementer produces the
 * proof material the change's types require and a report per kind; the harness checks it, commits it
 * and keeps it for the pull request body. No required proof means no agent call.
 */
export const proofReportStep: Step = {
  name: 'proof-report',
  async run(ctx: RunContext): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'proof-report');
    const classify = (await ctx.run.has('classify')) ? await ctx.run.read<ClassifyArtifact>('classify') : undefined;
    const changeTypes = classify?.changeTypes ?? [];
    const proposedTypes = classify?.proposedTypes ?? [];
    const settings = proofSettings(ctx.project);
    const reqs = requiredProof(changeTypes, settings);

    if (reqs.length === 0) {
      const artifact: ProofReportArtifact = { changeTypes, proposedTypes, kinds: [], costUsd: 0 };
      await ctx.run.write('proof-report', artifact);
      return { kind: 'continue' };
    }

    let diff = await diffFromBase(workspace.path, workspace.baseSha);
    if (diff.length > MAX_DIFF_CHARS) {
      diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff cut after ${MAX_DIFF_CHARS} characters; read the changed files in the working directory for the rest]`;
    }
    const dirs = reqs.map((req) => materialDir(settings, task.id, req.kind));

    const called = await callAgent(ctx, {
      step: 'proof-report',
      access: 'write',
      cwd: workspace.path,
      writeRoots: dirs.map((dir) => join(workspace.path, dir)),
      gitReadOnly: true,
      schema: proofReportSchema,
      vars: {
        ...projectVars(ctx.project, ctx.task?.flow),
        task: taskBlock(task),
        criteria: criteriaBlock(task),
        classification: dataBlock('classification', JSON.stringify({ changeTypes, proposedTypes }, null, 2)),
        brief: proofBrief(reqs, settings, task.id),
        diff: dataBlock('diff', diff),
      },
    });
    if (!called.ok) return called.result;

    const pending = await pendingFiles(workspace.path);
    const outside = pending.filter((file) => !dirs.some((dir) => file.path.startsWith(`${dir}/`)));
    if (outside.length > 0) {
      return { kind: 'abort', reason: PROOF_OUTSIDE_DIR, detail: outside.map((f) => f.path).join('\n') };
    }

    const defects = called.output.kinds.filter((k) => k.outcome === 'change-defect');
    if (defects.length > 0) {
      const notes = defects.map((d) => `${d.kind}: ${oneLine(d.note, 600)}`);
      return { kind: 'rewind', to: implementerOf(ctx.task?.flow), findings: `${PROOF_DEFECT}\n${notes.join('\n')}` };
    }

    const missing = reqs.flatMap((req) =>
      missingMaterial(req, pending, settings, task.id).map((what) => `${req.kind} (${req.changeType}): ${what}`),
    );
    if (missing.length > 0) {
      const notes = called.output.kinds.filter((k) => k.outcome === 'unable').map((k) => `${k.kind}: ${oneLine(k.note, 600)}`);
      return {
        kind: 'abort',
        reason: `${PROOF_MISSING}: ${missing.join('; ')}`,
        ...(notes.length > 0 ? { detail: notes.join('\n') } : {}),
      };
    }

    await commitAll(workspace.path, `proof: ${task.id}`);
    const sha = await revParse(workspace.path, 'HEAD');
    const kinds: ProofReportArtifact['kinds'] = [];
    for (const req of reqs) {
      const dir = materialDir(settings, task.id, req.kind);
      const reportPath = `${dir}/${REPORT_FILE}`;
      let report: string | null = null;
      if (req.report) {
        const text = (await readFile(join(workspace.path, reportPath), 'utf8')).trim();
        report =
          text.length > MAX_REPORT_CHARS
            ? `${text.slice(0, MAX_REPORT_CHARS)}\n\n[report cut; the full file: ${materialUrl(ctx.project.repo, sha, reportPath)}]`
            : text;
      }
      const files = pending
        .filter((f) => f.path.startsWith(`${dir}/`) && f.path !== reportPath)
        .map((f) => ({ path: f.path, url: materialUrl(ctx.project.repo, sha, f.path) }));
      kinds.push({ kind: req.kind, changeType: req.changeType, files, report });
    }
    const artifact: ProofReportArtifact = { changeTypes, proposedTypes, kinds, costUsd: called.costUsd };
    await ctx.run.write('proof-report', artifact);
    return { kind: 'continue' };
  },
};
