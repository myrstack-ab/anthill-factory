import { join } from 'node:path';
import { checkConfigTree, problemLines } from '../config-check.js';
import { changedFiles, commitAll } from '../git/workspace.js';
import { CONFIG_CHANGE_PATHS } from '../types.js';
import type { Step, StepResult } from '../types.js';
import { matchesAny, requireTaskAndWorkspace } from './gates.js';

/** The `config-check` artifact. */
export interface ConfigCheckArtifact {
  passed: boolean;
  files: string[];
  problems: string[];
}

/**
 * The `config-check` step of the config-change flow, run by the harness with no agent: commits the
 * change, requires that it touches `projects/*.yml` and nothing else, and runs the config check on the
 * worktree's config. Problems rewind to `configure` with the lines as findings.
 */
export const configCheckStep: Step = {
  name: 'config-check',
  async run(ctx): Promise<StepResult> {
    const { task, workspace } = await requireTaskAndWorkspace(ctx, 'config-check');
    await commitAll(workspace.path, `${task.id}: ${task.title}`);
    const files = (await changedFiles(workspace.path, workspace.baseSha)).map((file) => file.path);

    const problems: string[] = [];
    if (!files.some((path) => matchesAny(CONFIG_CHANGE_PATHS, path))) problems.push('no projects/*.yml file changed');
    for (const path of files) {
      if (!matchesAny(CONFIG_CHANGE_PATHS, path)) problems.push(`${path}: changed, but the config-change flow may change only ${CONFIG_CHANGE_PATHS.join(', ')}`);
    }
    problems.push(...problemLines(await checkConfigTree(join(workspace.path, 'factory.yml'))));

    const artifact: ConfigCheckArtifact = { passed: problems.length === 0, files, problems };
    await ctx.run.write('config-check', artifact);
    if (problems.length === 0) return { kind: 'continue' };
    return { kind: 'rewind', to: 'configure', findings: `config check failed\n${problems.join('\n')}` };
  },
};
