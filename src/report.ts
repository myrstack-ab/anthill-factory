import type { TimelineEntry } from './runs/rundir.js';
import type { GateResult } from './steps/gates.js';
import type { BaselineArtifact } from './steps/prepare.js';
import { PROVE_TEST_ONLY } from './steps/prove.js';
import type { ProveArtifact } from './steps/prove.js';
import type { AcceptArtifact } from './steps/accept.js';
import type { Task } from './types.js';
import type { SignoffRecord } from './work/slots.js';

/** The `review` artifact: what the reviewer agent returns. */
export interface ReviewArtifact {
  criteria: { n: number; verdict: 'met' | 'not-met' | 'cannot-tell'; evidence: string; manualSteps?: string }[];
  scopeFindings: { text: string; blocking: boolean }[];
  summary: string;
}

/** One rewind of the run: the step that sent the run back, where to, and why. */
export interface RewindRecord {
  from: string;
  to: string;
  findings: string;
}

export interface ReportInput {
  task: Task;
  gates: GateResult[];
  /** Absent in a flow without a prove step (config-change). */
  prove?: ProveArtifact;
  /** Absent in a flow without an accept step (config-change), or a run whose steps were replaced. */
  accept?: AcceptArtifact;
  /** The evidence directory of the acceptance test as the report shows it (relative to the factory home). */
  acceptEvidence?: string;
  review: ReviewArtifact;
  rewinds: RewindRecord[];
  /** Link to the Slack thread the task came from. */
  threadLink: string;
  /** The run's `baseline` artifact; its flaky commands are named under the gate results. */
  baseline?: BaselineArtifact;
  /** The task's intent (FAC-39): what to build and why; reviewers check the pull request against it. */
  intent?: string;
  /** The `## Summary` of the task's spec (FACTORY_SPEC §4.5), when there is one. */
  specSummary?: string;
  /** The task's sign-offs (FACTORY_SPEC §4.5) in gate order (plan, then sketches); absent or empty when none. */
  signoffs?: SignoffRecord[];
}

/**
 * A sign-off line of the report (FACTORY_SPEC §7.5): who approved what, when, and a link to their
 * message. `Approved by Slack user <id> on <when>: option <n> "<title>" of sketch round <k> — <link>`;
 * for a plan `Approved by Slack user <id> on <when>: the plan (round <k>) — <link>`.
 */
export function signoffLine(record: SignoffRecord): string {
  const what =
    record.subject === 'sketches'
      ? `option ${record.option ?? '?'}${record.title ? ` "${oneLine(record.title)}"` : ''} of sketch round ${record.round ?? '?'}`
      : record.subject === 'intent'
        ? `the intent${record.round !== undefined ? ` (round ${record.round})` : ''}`
        : `the plan${record.round !== undefined ? ` (round ${record.round})` : ''}`;
  const link = record.link === '' ? '' : ` — ${record.link}`;
  return `Approved by Slack user ${record.by} on ${record.when}: ${what}${link}`;
}

/** The rewinds recorded in a run timeline (`run.json`), in order. */
export function rewindHistory(timeline: TimelineEntry[]): RewindRecord[] {
  const records: RewindRecord[] = [];
  for (const entry of timeline) {
    if (entry.result.kind === 'rewind') {
      records.push({ from: entry.step, to: entry.result.to, findings: entry.result.findings });
    }
  }
  return records;
}

/**
 * A link to the Slack thread of a task source `slack:<channel>/<thread-ts>/<message-ts>`:
 * `https://slack.com/archives/<channel>/p<thread-ts digits>`. Any other source is returned as is.
 */
export function slackThreadLink(source: string): string {
  const m = /^slack:([^/]+)\/(\d+)\.(\d+)(?:\/.*)?$/.exec(source);
  if (!m) return source;
  return `https://slack.com/archives/${m[1]}/p${m[2]}${m[3]}`;
}

/**
 * A link to one Slack message: `https://slack.com/archives/<channel>/p<ts digits>`, with
 * `?thread_ts=<thread-ts>&cid=<channel>` for a reply in a thread.
 */
export function slackMessageLink(channel: string, ts: string, threadTs?: string): string {
  const link = `https://slack.com/archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs === undefined || threadTs === ts ? link : `${link}?thread_ts=${threadTs}&cid=${channel}`;
}

function oneLine(text: string, max?: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return max !== undefined && line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function cell(text: string): string {
  const value = oneLine(text).replace(/\|/g, '\\|');
  return value === '' ? '—' : value;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? '';
}

/**
 * The report line for a baseline command that failed on its first attempt and passed when run
 * once more.
 */
export function flakyBaselineLine(command: { name: string; command: string }): string {
  return `Baseline: \`${cell(command.command)}\` (${command.name}) failed at the base commit, then passed when run once more (flaky).`;
}

/** The report's red/green text for a change made only of test files. */
export const PROOF_NOT_APPLICABLE =
  'Not applicable: the change is made only of test files, so there is no production change whose absence could turn its tests red. The review is the check on these tests.';

/** The report's red/green text in a flow without a prove step. */
export const PROOF_NO_STEP = 'Not applicable: this flow (config-change) has no prove step.';

/** The report's acceptance text without an acceptance test. */
export const ACCEPT_NO_STEP = 'None: this flow has no accept step.';

const ACCEPT_HEADLINE: Record<AcceptArtifact['verdict'], string> = {
  pass: 'Passed: an agent used the change as a user would, and every scenario behaved as the task asks.',
  fail: 'Failed: some scenario did not behave as the task asks.',
  blocked: 'Blocked: some scenario could not be run here; the scenarios that ran are below. Check the blocked ones by hand.',
  skipped: 'Skipped',
};

/** The `## Acceptance test` section (FACTORY_SPEC §7.6): the verdict, one row per scenario, the evidence. */
export function acceptSection(accept: AcceptArtifact | undefined, evidence?: string): string[] {
  const out = ['## Acceptance test', ''];
  if (accept === undefined) return [...out, 'Verdict: none', '', ACCEPT_NO_STEP, ''];
  out.push(`Verdict: ${accept.verdict}`, '');
  if (accept.verdict === 'skipped') return [...out, `Skipped${accept.reason ? `: ${oneLine(accept.reason)}` : ''}.`, ''];
  out.push(ACCEPT_HEADLINE[accept.verdict]);
  if (accept.reason) out.push('', `Reason: ${oneLine(accept.reason)}`);
  if (accept.summary.trim() !== '') out.push('', oneLine(accept.summary, 1200));
  if (accept.scenarios.length > 0) {
    out.push('', '| Scenario | Criteria | Result | Observed |', '|---|---|---|---|');
    for (const s of accept.scenarios) {
      out.push(`| ${s.id}. ${cell(s.title)} | ${s.criteria.join(', ') || '—'} | ${s.verdict} | ${cell(oneLine(s.observed, 300))} |`);
    }
  }
  if (accept.server !== undefined) {
    out.push('', `Started \`${cell(accept.server.command)}\`${accept.server.url ? ` at ${accept.server.url}` : ''}: ${accept.server.ready ? 'ready' : 'never became ready'}.`);
  }
  if (evidence !== undefined) out.push('', `Plan and evidence (transcripts, screenshots): \`${evidence}\` in the factory home.`);
  out.push('');
  return out;
}

/** Renders `report.md`: the pull request body and the task's evidence. Pure. */
export function renderReport(input: ReportInput): string {
  const { task, gates, prove, review, rewinds, threadLink } = input;
  const verdicts = new Map(review.criteria.map((criterion) => [criterion.n, criterion]));
  const out: string[] = [];

  out.push(`# ${task.id}: ${oneLine(task.title)}`, '');
  out.push(`- Task: ${task.id}`);
  out.push(`- Title: ${oneLine(task.title)}`);
  out.push(`- Type: ${task.type}`);
  out.push(`- Slack thread: ${threadLink}`);
  out.push('');

  const intent = input.intent?.trim() ?? '';
  if (intent !== '') out.push('## Intent', '', intent, '');

  const specSummary = input.specSummary?.trim() ?? '';
  if (specSummary !== '') out.push('## Spec', '', specSummary, '');

  const signoffs = input.signoffs ?? [];
  if (signoffs.length > 0) {
    out.push('## Sign-off', '');
    for (const signoff of signoffs) {
      out.push(signoffLine(signoff));
      const quote = oneLine(signoff.quote);
      if (quote !== '') out.push('', `> ${quote}`);
      out.push('');
    }
  }

  out.push('## Acceptance criteria', '');
  if (task.acceptance.length === 0) {
    out.push('No criteria.');
  } else {
    out.push('| # | Criterion | Method | Verdict | Evidence |', '|---|---|---|---|---|');
    for (const criterion of task.acceptance) {
      const verdict = verdicts.get(criterion.n);
      out.push(
        `| ${criterion.n} | ${cell(criterion.text)} | ${criterion.method} | ${verdict?.verdict ?? 'not reviewed'} | ${cell(verdict?.evidence ?? '')} |`,
      );
    }
  }
  out.push('');

  const manual = task.acceptance.filter((criterion) => criterion.method === 'human');
  out.push('## Manual checks', '');
  if (manual.length === 0) {
    out.push('None.');
  } else {
    for (const criterion of manual) {
      const steps = oneLine(verdicts.get(criterion.n)?.manualSteps ?? '');
      out.push(`- [ ] ${criterion.n}. ${oneLine(criterion.text)}${steps ? ` — ${steps}` : ''}`);
    }
  }
  out.push('');

  out.push('## Gates', '');
  if (gates.length === 0) {
    out.push('No gate ran.');
  } else {
    out.push('| Gate | Result | Command | Exit code |', '|---|---|---|---|');
    for (const gate of gates) {
      const command = gate.command === undefined ? '—' : `\`${cell(gate.command)}\``;
      out.push(`| ${gate.name} | ${gate.passed ? 'passed' : 'failed'} | ${command} | ${gate.exitCode ?? '—'} |`);
    }
  }
  const flaky = (input.baseline?.commands ?? []).filter((command) => command.flaky === true);
  if (flaky.length > 0) {
    out.push('');
    for (const command of flaky) out.push(flakyBaselineLine(command));
  }
  out.push('');

  out.push('## Red/green proof', '');
  if (prove === undefined) {
    out.push(PROOF_NO_STEP);
  } else if (!prove.ran && prove.reason === PROVE_TEST_ONLY) {
    out.push(PROOF_NOT_APPLICABLE);
  } else if (!prove.ran) {
    out.push(`Not run${prove.tail ? ` (${oneLine(prove.tail)})` : ''}.`);
  } else if (prove.redExitCode === 0) {
    out.push('Failed: the new tests pass without the change (exit code 0 at the base commit).');
  } else {
    out.push(
      `Holds: with the change's test files copied onto the base commit, the test command exits ${prove.redExitCode}; the \`test\` gate shows it exits 0 with the change.`,
    );
  }
  out.push('');

  out.push(...acceptSection(input.accept, input.acceptEvidence));

  out.push('## Review', '');
  out.push(review.summary.trim() === '' ? 'No summary.' : review.summary.trim());
  if (review.scopeFindings.length > 0) {
    out.push('', 'Scope findings:', '');
    for (const finding of review.scopeFindings) {
      out.push(`- ${finding.blocking ? 'blocking' : 'non-blocking'}: ${oneLine(finding.text)}`);
    }
  }
  out.push('');

  out.push('## Rewinds', '');
  out.push(`Rewinds used: ${rewinds.length}.`);
  if (rewinds.length > 0) {
    out.push('');
    rewinds.forEach((rewind, index) => {
      out.push(`${index + 1}. \`${rewind.from}\` → \`${rewind.to}\`: ${firstLine(rewind.findings)}`);
    });
  }
  out.push('');

  return out.join('\n');
}
