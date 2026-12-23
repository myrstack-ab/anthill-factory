import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { checkConfigTree, problemLines } from '../config-check.js';
import { FACTORY_PROJECT } from '../factory-project.js';
import { openPullRequest, pushBranch } from '../git/github.js';
import { changedFiles, commitAll, createWorktree, ensureClone, fetchOrigin, git, quoteArg, removeWorktree } from '../git/workspace.js';

/** The GitHub operations the config pull request needs; tests pass fakes. */
export interface ConfigPrGitHub {
  push: typeof pushBranch;
  openPullRequest: typeof openPullRequest;
}

export const DEFAULT_CONFIG_PR_GITHUB: ConfigPrGitHub = { push: pushBranch, openPullRequest };

export interface ConfigPrInput {
  home: string;
  /** The factory's own GitHub repository, owner/name. */
  factoryRepo: string;
  /** Clone source override for the factory repo (tests). */
  factoryRemote?: string;
  /** The factory repo's base branch. */
  base: string;
  name: string;
  channelId: string;
  channelName: string;
  /** The text of `projects/<name>.yml`. */
  projectYaml: string;
  /** Lines of the pull request body. */
  bodyLines: string[];
  timeoutMs?: number;
  github?: ConfigPrGitHub;
}

export type ConfigPrResult = { kind: 'opened'; url: string; branch: string } | { kind: 'failed'; error: string };

/** The branch of the onboarding pull request of a project. */
export function onboardBranch(name: string): string {
  return `factory/onboard-${name}`;
}

/** `factory.yml` text with `slack.channels.<channelId>: <name>` added; comments and layout stay. */
export function bindChannel(text: string, channelId: string, name: string, channelName: string): string {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const doc = parseDocument(bom === '' ? text : text.slice(1));
  if (doc.errors.length > 0) throw new Error(`factory.yml is not valid YAML: ${doc.errors[0]!.message}`);
  const value = doc.createNode(name);
  value.comment = ` #${channelName}`;
  doc.setIn(['slack', 'channels', channelId], value);
  return bom + doc.toString({ lineWidth: 0 });
}

/**
 * Opens a pull request on the factory repo that adds `projects/<name>.yml` and binds the channel in
 * `factory.yml`. Never touches the live checkout. Nothing is pushed when the config check fails or
 * the change is more than those two files.
 */
export async function openConfigPr(input: ConfigPrInput): Promise<ConfigPrResult> {
  const github = input.github ?? DEFAULT_CONFIG_PR_GITHUB;
  const branch = onboardBranch(input.name);
  let clone: string | undefined;
  const path = join(input.home, 'worktrees', `onboard-${input.name}`);
  let bodyDir: string | undefined;
  try {
    clone = await ensureClone({
      home: input.home,
      project: FACTORY_PROJECT,
      repo: input.factoryRepo,
      ...(input.factoryRemote !== undefined ? { remote: input.factoryRemote } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    await fetchOrigin(clone);
    const ws = await createWorktree({ repo: clone, path, branch, base: input.base });
    const factoryFile = join(path, 'factory.yml');
    await writeFile(join(path, 'projects', `${input.name}.yml`), input.projectYaml);
    await writeFile(factoryFile, bindChannel(await readFile(factoryFile, 'utf8'), input.channelId, input.name, input.channelName));
    const problems = await checkConfigTree(factoryFile, { project: input.name });
    if (problems.length > 0) return { kind: 'failed', error: `the config does not pass the config check: ${problemLines(problems).join('; ')}` };
    if (!(await commitAll(path, `Onboard project ${input.name}`))) return { kind: 'failed', error: 'the config change is empty' };
    const files = (await changedFiles(path, ws.baseSha)).map((f) => f.path).sort();
    const expected = ['factory.yml', `projects/${input.name}.yml`].sort();
    if (files.join('\n') !== expected.join('\n')) return { kind: 'failed', error: `the change touches ${files.join(', ')}; only ${expected.join(' and ')} are allowed` };
    const pushed = await github.push(path, branch);
    if (pushed.exitCode !== 0) return { kind: 'failed', error: `push failed: ${pushed.output.trim().split(/\r?\n/).pop() ?? ''}` };
    bodyDir = await mkdtemp(join(tmpdir(), 'onboard-pr-'));
    const bodyFile = join(bodyDir, 'body.md');
    await writeFile(bodyFile, `${input.bodyLines.join('\n')}\n`);
    const pr = await github.openPullRequest({ cwd: path, repo: input.factoryRepo, base: input.base, head: branch, title: `Onboard project ${input.name}`, bodyFile });
    if (pr.exitCode !== 0 || pr.url === undefined) return { kind: 'failed', error: `opening the pull request failed: ${pr.output.trim().split(/\r?\n/).pop() ?? ''}` };
    return { kind: 'opened', url: pr.url, branch };
  } catch (err) {
    return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (clone !== undefined) {
      await removeWorktree(clone, path).catch(() => undefined);
      await git(clone, `branch -D ${quoteArg(branch)}`).catch(() => undefined);
    }
    if (bodyDir !== undefined) await rm(bodyDir, { recursive: true, force: true });
  }
}
