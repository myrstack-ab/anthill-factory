/** The PR review gate (FAC-32, FACTORY_SPEC §16): deterministic, calls no model. */
import { autoMergeSettings } from '../config.js';
import type { AutoMergeSettings, ProjectConfig } from '../config.js';
import type { ExecResult } from '../exec.js';
import type { PullRequestChanges } from '../git/github.js';
import { RULES } from './rules.js';
import type { ChangedFile } from './rules.js';

export interface PrReviewGitHub {
  /** Throws on failure. */
  read(repo: string, pr: string): Promise<PullRequestChanges>;
  approve(repo: string, number: number, body: string): Promise<ExecResult>;
  merge(repo: string, number: number, headSha: string): Promise<ExecResult>;
}

export interface PrReviewResult {
  outcome: 'merged' | 'ineligible' | 'failed';
  url?: string;
  headSha?: string;
  reasons: string[];
}

/**
 * `explicit_approve`: eligible when some listed rule passes. `explicit_deny`: eligible unless a listed
 * rule fails.
 */
export function decide(files: ChangedFile[], settings: AutoMergeSettings): { eligible: boolean; reasons: string[] } {
  const results = settings.rules.map((rule) => ({ rule, result: RULES[rule](files) }));
  const failures = results.flatMap((r) => (r.result.pass ? [] : [`${r.rule}: ${r.result.reason}`]));
  if (settings.mode === 'explicit_approve') {
    const passed = results.filter((r) => r.result.pass).map((r) => r.rule);
    return passed.length > 0 ? { eligible: true, reasons: [`passed ${passed.join(', ')}`] } : { eligible: false, reasons: failures };
  }
  return failures.length === 0
    ? { eligible: true, reasons: [`no rule disqualified it (${settings.rules.join(', ')})`] }
    : { eligible: false, reasons: failures };
}

const tail = (r: ExecResult): string => r.output.trim().slice(-500) || `exit ${r.exitCode}`;

export async function reviewPullRequest(gh: PrReviewGitHub, project: ProjectConfig, pr: string): Promise<PrReviewResult> {
  const changes = await gh.read(project.repo, pr);
  const base = { url: changes.url, headSha: changes.headSha };
  if (changes.state !== 'OPEN') return { outcome: 'ineligible', ...base, reasons: [`the pull request is ${changes.state.toLowerCase()}`] };
  if (changes.draft) return { outcome: 'ineligible', ...base, reasons: ['the pull request is a draft'] };
  if (changes.files.length !== changes.changedFiles) {
    return { outcome: 'ineligible', ...base, reasons: ['the changed file list is incomplete'] };
  }
  const settings = autoMergeSettings(project);
  const decision = decide(changes.files, settings);
  if (!decision.eligible) return { outcome: 'ineligible', ...base, reasons: decision.reasons };

  const body = `Auto-approved by the deterministic PR review gate (${settings.mode}: ${settings.rules.join(', ')}).`;
  const approved = await gh.approve(project.repo, changes.number, body);
  if (approved.exitCode !== 0 && !/can not approve your own pull request/i.test(approved.output)) {
    return { outcome: 'failed', ...base, reasons: [`approve failed: ${tail(approved)}`] };
  }
  const merged = await gh.merge(project.repo, changes.number, changes.headSha);
  if (merged.exitCode !== 0) return { outcome: 'failed', ...base, reasons: [`merge failed: ${tail(merged)}`] };
  return { outcome: 'merged', ...base, reasons: decision.reasons };
}
