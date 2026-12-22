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

export type AcceptGateVerdict = 'pass' | 'fail' | 'blocked' | 'skipped' | 'none' | 'missing';

/**
 * The acceptance verdict (FACTORY_SPEC §7.6) from a pull request body: the `Verdict: <v>` line of its
 * `## Acceptance test` section. `none` is a flow without an accept step; `missing` is no section or an
 * unreadable verdict.
 */
export function acceptVerdictOf(body: string): AcceptGateVerdict {
  const start = /^## Acceptance test[ \t]*$/m.exec(body);
  if (start === null) return 'missing';
  const rest = body.slice(start.index + start[0].length);
  const end = rest.search(/^#{1,6} /m);
  const m = /^Verdict:[ \t]*(pass|fail|blocked|skipped|none)[ \t]*$/m.exec(end < 0 ? rest : rest.slice(0, end));
  return m === null ? 'missing' : (m[1] as AcceptGateVerdict);
}

/**
 * Auto-merge needs `pass`, or `none` (the flow has no accept step), or a project with `accept.enabled:
 * false`. Anything else is left to a person, with the reason.
 */
export function acceptDecision(body: string, project: ProjectConfig): { eligible: boolean; reasons: string[] } {
  if (project.accept?.enabled === false) return { eligible: true, reasons: ['acceptance test turned off for this project'] };
  const verdict = acceptVerdictOf(body);
  switch (verdict) {
    case 'pass':
      return { eligible: true, reasons: ['acceptance test passed'] };
    case 'none':
      return { eligible: true, reasons: ['this flow has no acceptance test'] };
    case 'fail':
      return { eligible: false, reasons: ['acceptance test failed: needs human review'] };
    case 'blocked':
      return { eligible: false, reasons: ['acceptance test blocked (some scenario could not be run): needs human review'] };
    case 'skipped':
      return { eligible: false, reasons: ['acceptance test skipped: needs human review'] };
    case 'missing':
      return { eligible: false, reasons: ['no acceptance verdict in the pull request body: needs human review'] };
  }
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
  const accepted = acceptDecision(changes.body, project);
  if (!accepted.eligible) return { outcome: 'ineligible', ...base, reasons: accepted.reasons };

  const body = `Auto-approved by the deterministic PR review gate (${settings.mode}: ${settings.rules.join(', ')}).`;
  const approved = await gh.approve(project.repo, changes.number, body);
  if (approved.exitCode !== 0 && !/can not approve your own pull request/i.test(approved.output)) {
    return { outcome: 'failed', ...base, reasons: [`approve failed: ${tail(approved)}`] };
  }
  const merged = await gh.merge(project.repo, changes.number, changes.headSha);
  if (merged.exitCode !== 0) return { outcome: 'failed', ...base, reasons: [`merge failed: ${tail(merged)}`] };
  return { outcome: 'merged', ...base, reasons: [...decision.reasons, ...accepted.reasons] };
}
