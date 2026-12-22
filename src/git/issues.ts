import { z } from 'zod';
import type { ExecResult } from '../exec.js';
import { execAsApp } from './github.js';
import { repoOwner } from './github-app.js';
import { quoteArg } from './workspace.js';

/** The label the factory puts on an issue it imported (FAC-35). */
export const SUBMITTED_LABEL = 'SUBMITTED_TO_FACTORY';

export type Run = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

const TIMEOUT_MS = 60_000;

/** Runs `gh` with the registered GitHub App's token for the repository's owner (docs/specs/github-app.md). */
function asApp(repo: string): Run {
  return (command, options) => execAsApp(command, options, repoOwner(repo));
}

export interface GithubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  /** Set by `getIssue` only. */
  state?: 'open' | 'closed';
}

const issueShape = {
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  url: z.string(),
  labels: z.array(z.object({ name: z.string() })).default([]),
};
const issuesSchema = z.array(z.object(issueShape));
const issueSchema = z.object({ ...issueShape, state: z.string() });

async function github(run: Run, command: string): Promise<string> {
  const result = await run(command, { cwd: process.cwd(), timeoutMs: TIMEOUT_MS });
  if (result.exitCode !== 0) {
    const name = command.split(' ').slice(0, 3).join(' ');
    throw new Error(`${name} failed (exit ${result.exitCode}): ${result.output.trim().slice(-500)}`);
  }
  return result.output;
}

/** The open issues of the repository that carry the label (at most 100). Throws on failure. */
export async function listLabelledIssues(repo: string, label: string, run: Run = asApp(repo)): Promise<GithubIssue[]> {
  const output = await github(
    run,
    `gh issue list --repo ${quoteArg(repo)} --state open --label ${quoteArg(label)} --limit 100 --json number,title,body,url,labels`,
  );
  return issuesSchema.parse(JSON.parse(output)).map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    url: issue.url,
    labels: issue.labels.map((l) => l.name),
  }));
}

/** One issue of the repository by number, whatever its labels. Throws on failure. */
export async function getIssue(repo: string, number: number, run: Run = asApp(repo)): Promise<GithubIssue> {
  const output = await github(run, `gh issue view ${number} --repo ${quoteArg(repo)} --json number,title,body,url,labels,state`);
  const issue = issueSchema.parse(JSON.parse(output));
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    url: issue.url,
    labels: issue.labels.map((l) => l.name),
    state: issue.state.toLowerCase() === 'closed' ? 'closed' : 'open',
  };
}

/** Creates the `SUBMITTED_TO_FACTORY` label in the repository when it is missing. */
export async function ensureSubmittedLabel(repo: string, run: Run = asApp(repo)): Promise<void> {
  await github(
    run,
    `gh label create ${SUBMITTED_LABEL} --repo ${quoteArg(repo)} --force --description ${quoteArg('Imported into the factory backlog')}`,
  );
}

export async function addIssueLabel(repo: string, number: number, label: string, run: Run = asApp(repo)): Promise<void> {
  await github(run, `gh issue edit ${number} --repo ${quoteArg(repo)} --add-label ${quoteArg(label)}`);
}

export async function commentOnIssue(repo: string, number: number, body: string, run: Run = asApp(repo)): Promise<void> {
  await github(run, `gh issue comment ${number} --repo ${quoteArg(repo)} --body ${quoteArg(body)}`);
}
