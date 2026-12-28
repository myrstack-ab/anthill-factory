import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { flakyBaselineLine, PROOF_NOT_APPLICABLE, renderReport, rewindHistory, signoffLine, slackMessageLink, slackThreadLink } from '../src/report.js';
import type { ReportInput, ReviewArtifact } from '../src/report.js';
import type { TimelineEntry } from '../src/runs/rundir.js';
import type { GateResult } from '../src/steps/gates.js';
import type { BaselineArtifact } from '../src/steps/prepare.js';
import type { ChangeType, Task } from '../src/types.js';
import type { SignoffRecord } from '../src/work/slots.js';

const TASK: Task = {
  id: 'FAC-12',
  title: 'Empty state on the projects page has no call to action',
  type: 'tweak',
  status: 'in-progress',
  auto: true,
  project: 'spark',
  source: 'slack:C0123ABCD/1734251000.001200/1734251033.004500',
  description: 'The projects page shows nothing when there are no projects.',
  acceptance: [
    { n: 1, method: 'test', text: 'Visiting /projects with no projects shows a "Create project" button.' },
    { n: 2, method: 'inspect', text: 'The button label reads Create project.' },
    { n: 3, method: 'human', text: 'The button matches the primary button style used elsewhere.' },
    { n: 4, method: 'human', text: 'The empty state feels inviting.' },
  ],
  evidence: '',
  log: [],
};

const GATES: GateResult[] = [
  { name: 'change-exists', passed: true },
  { name: 'size', passed: true },
  { name: 'protected', passed: true },
  { name: 'tests-kept', passed: true },
  { name: 'tests-added', passed: true },
  { name: 'build', passed: true, command: 'go build ./...', exitCode: 0, tail: '' },
  { name: 'lint', passed: true, command: 'go vet ./...', exitCode: 0, tail: '' },
  { name: 'test', passed: true, command: 'go test ./...', exitCode: 0, tail: 'ok' },
];

const REVIEW: ReviewArtifact = {
  criteria: [
    { n: 1, verdict: 'met', evidence: 'TestProjectsEmptyStateShowsCreateButton' },
    { n: 2, verdict: 'met', evidence: 'web/projects.tmpl:41' },
    { n: 3, verdict: 'cannot-tell', evidence: '', manualSteps: 'Open /projects with an empty account and compare the button with the one on /settings.' },
    { n: 4, verdict: 'cannot-tell', evidence: '', manualSteps: 'Read the empty state copy aloud.' },
  ],
  scopeFindings: [],
  summary: 'The change adds the button and a test for it.',
};

const THREAD_LINK = 'https://slack.com/archives/C0123ABCD/p1734251000001200';

function input(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    task: TASK,
    gates: GATES,
    prove: { ran: true, redExitCode: 1, tail: 'FAIL' },
    review: REVIEW,
    rewinds: [],
    threadLink: THREAD_LINK,
    ...overrides,
  };
}

function reportLines(report: string): string[] {
  return report.split(/\r?\n/);
}

/** The single line of the report containing `needle`. */
function lineWith(report: string, needle: string): string {
  const found = reportLines(report).filter((line) => line.includes(needle));
  assert.equal(found.length, 1, `exactly one line contains ${JSON.stringify(needle)}; found ${found.length}`);
  return found[0]!;
}

/** The table rows (lines starting with `|`) containing `needle`. */
function rowsWith(report: string, needle: string): string[] {
  return reportLines(report).filter((line) => line.trimStart().startsWith('|') && line.includes(needle));
}

describe('renderReport — the task (spec §7.5)', () => {
  it('contains the task id, title, type and the link to the Slack thread', () => {
    const report = renderReport(input());
    assert.ok(report.includes('FAC-12'));
    assert.ok(report.includes('Empty state on the projects page has no call to action'));
    assert.match(report, /\btweak\b/);
    assert.ok(report.includes(THREAD_LINK));
  });

  it('shows the type of the task it is given', () => {
    assert.match(renderReport(input({ task: { ...TASK, type: 'bug' } })), /\bbug\b/);
    assert.match(renderReport(input({ task: { ...TASK, type: 'feature' } })), /\bfeature\b/);
  });

  it('is a pure function of its input', () => {
    assert.equal(renderReport(input()), renderReport(input()));
  });
});

describe('renderReport — criteria table (spec §7.5)', () => {
  it('has one table row per criterion with its method, verdict and evidence', () => {
    const report = renderReport(input());
    const first = rowsWith(report, 'shows a "Create project" button');
    assert.equal(first.length, 1);
    assert.match(first[0]!, /\btest\b/);
    assert.match(first[0]!, /\bmet\b/);
    assert.ok(first[0]!.includes('TestProjectsEmptyStateShowsCreateButton'));

    const second = rowsWith(report, 'The button label reads Create project.');
    assert.equal(second.length, 1);
    assert.match(second[0]!, /\binspect\b/);
    assert.match(second[0]!, /\bmet\b/);
    assert.ok(second[0]!.includes('web/projects.tmpl:41'));

    const third = rowsWith(report, 'matches the primary button style');
    assert.equal(third.length, 1);
    assert.match(third[0]!, /\bhuman\b/);
    assert.ok(third[0]!.includes('cannot-tell'));
  });

  it('every criterion of the task has a row', () => {
    const report = renderReport(input());
    for (const criterion of TASK.acceptance) {
      assert.equal(rowsWith(report, criterion.text).length, 1, `criterion ${criterion.n}`);
    }
  });

  it('shows a not-met verdict as such', () => {
    const review: ReviewArtifact = {
      ...REVIEW,
      criteria: [{ n: 1, verdict: 'not-met', evidence: 'no test covers the empty state' }, ...REVIEW.criteria.slice(1)],
    };
    const row = rowsWith(renderReport(input({ review })), 'shows a "Create project" button')[0]!;
    assert.ok(row.includes('not-met'));
    assert.ok(row.includes('no test covers the empty state'));
  });

  it('matches verdicts to criteria by number, not by position', () => {
    const review: ReviewArtifact = { ...REVIEW, criteria: [...REVIEW.criteria].reverse() };
    const report = renderReport(input({ review }));
    assert.ok(rowsWith(report, 'shows a "Create project" button')[0]!.includes('TestProjectsEmptyStateShowsCreateButton'));
    assert.ok(rowsWith(report, 'The button label reads Create project.')[0]!.includes('web/projects.tmpl:41'));
  });

  it('a criterion text with a pipe stays one table row', () => {
    const task: Task = { ...TASK, acceptance: [{ n: 1, method: 'inspect', text: 'The usage line reads a | b.' }] };
    const review: ReviewArtifact = { ...REVIEW, criteria: [{ n: 1, verdict: 'met', evidence: 'cli/usage.go:7' }] };
    const report = renderReport(input({ task, review }));
    const row = lineWith(report, 'cli/usage.go:7');
    assert.ok(row.includes('The usage line reads a'));
    assert.match(row, /\binspect\b/);
    // Unescaped pipes delimit cells: the row has as many as the other criteria rows have.
    const cells = (line: string): number => line.replace(/\\\|/g, '').split('|').length;
    assert.equal(cells(row), cells(rowsWith(renderReport(input()), 'web/projects.tmpl:41')[0]!));
  });
});

describe('renderReport — manual check steps (spec §7.5)', () => {
  it('lists the manual steps of every human criterion as an unchecked checklist item', () => {
    const report = renderReport(input());
    const items = reportLines(report).filter((line) => /^\s*- \[ \]/.test(line));
    assert.equal(items.length, 2);
    assert.ok(items[0]!.includes('Open /projects with an empty account and compare the button with the one on /settings.'));
    assert.ok(items[1]!.includes('Read the empty state copy aloud.'));
  });

  it('has no checklist item for test and inspect criteria', () => {
    const report = renderReport(input());
    const items = reportLines(report).filter((line) => /^\s*- \[[ xX]\]/.test(line));
    assert.ok(items.every((line) => !line.includes('TestProjectsEmptyStateShowsCreateButton') && !line.includes('web/projects.tmpl:41')));
    assert.ok(items.every((line) => !line.includes('The button label reads Create project.')));
  });

  it('has no checklist item when the task has no human criterion', () => {
    const task: Task = { ...TASK, acceptance: TASK.acceptance.slice(0, 2) };
    const review: ReviewArtifact = { ...REVIEW, criteria: REVIEW.criteria.slice(0, 2) };
    const report = renderReport(input({ task, review }));
    assert.equal(reportLines(report).filter((line) => /^\s*- \[[ xX]\]/.test(line)).length, 0);
  });

  it('multi-line manual steps stay one checklist item', () => {
    const review: ReviewArtifact = {
      ...REVIEW,
      criteria: [...REVIEW.criteria.slice(0, 2), { n: 3, verdict: 'cannot-tell', evidence: '', manualSteps: 'Open /projects.\nCompare the buttons.' }, REVIEW.criteria[3]!],
    };
    const items = reportLines(renderReport(input({ review }))).filter((line) => /^\s*- \[ \]/.test(line));
    assert.equal(items.length, 2);
    assert.ok(items[0]!.includes('Open /projects.') && items[0]!.includes('Compare the buttons.'));
  });
});

describe('renderReport — gate results and the red/green result (spec §7.5)', () => {
  it('lists every gate with its result; command gates with command and exit code', () => {
    const report = renderReport(input());
    for (const gate of GATES) {
      // The gate's own row starts with its name (a criteria row starts with the criterion number).
      const rows = rowsWith(report, gate.name).filter((row) => new RegExp(`^\\s*\\|\\s*${gate.name}\\s*\\|`).test(row));
      assert.equal(rows.length, 1, `one row for gate ${gate.name}`);
      assert.match(rows[0]!, /passed/);
      if (gate.command !== undefined) {
        assert.ok(rows[0]!.includes(gate.command), `command of ${gate.name}`);
        assert.match(rows[0]!, /\|\s*0\s*\|\s*$/, `exit code of ${gate.name}`);
      }
    }
  });

  it('shows a failed gate as failed with its exit code', () => {
    const gates: GateResult[] = [...GATES.slice(0, 7), { name: 'test', passed: false, command: 'go test ./...', exitCode: 2, tail: 'FAIL' }];
    const row = lineWith(renderReport(input({ gates })), 'go test ./...');
    assert.match(row, /failed/);
    assert.doesNotMatch(row, /passed/);
    assert.match(row, /\|\s*2\s*\|\s*$/);
  });

  it('lists only the gates that ran', () => {
    const report = renderReport(input({ gates: GATES.slice(0, 5) }));
    assert.ok(!report.includes('go build ./...'));
    assert.equal(rowsWith(report, 'tests-added').length, 1);
  });

  it('the red/green result states that the proof holds, with the red exit code', () => {
    const withProof = renderReport(input({ prove: { ran: true, redExitCode: 7, tail: 'FAIL' } }));
    assert.match(withProof, /\b7\b/);
    assert.doesNotMatch(renderReport(input({ prove: { ran: true, redExitCode: 1, tail: 'FAIL' } })), /\b7\b/);
    const notRun = renderReport(input({ prove: { ran: false, redExitCode: null, tail: 'not run: the project has no test command' } }));
    assert.notEqual(withProof, notRun);
  });

  it('the red/green result says so when the proof did not run, with the reason', () => {
    const report = renderReport(input({ prove: { ran: false, redExitCode: null, tail: 'not required: no criterion has method test' } }));
    assert.match(report, /not run/i);
    assert.ok(report.includes('no criterion has method test'));
  });
});

describe('renderReport — a flaky baseline command (spec §7.2)', () => {
  const BASELINE: BaselineArtifact = {
    passed: true,
    baseSha: '0123456789abcdef0123456789abcdef01234567',
    commands: [
      { name: 'build', command: 'go build ./...', exitCode: 0, timedOut: false, tail: '' },
      { name: 'test', command: 'go test ./... -run Flaky', exitCode: 0, timedOut: false, tail: 'ok', flaky: true },
    ],
  };
  const STEADY: BaselineArtifact = { ...BASELINE, commands: BASELINE.commands.map(({ flaky: _flaky, ...command }) => command) };

  it('says that the command failed at the base commit and passed when run once more', () => {
    const report = renderReport(input({ baseline: BASELINE }));
    const line = lineWith(report, '(flaky)');
    assert.ok(line.includes('go test ./... -run Flaky'), line);
    assert.match(line, /baseline/i);
    assert.match(line, /\btest\b/);
    assert.equal(line, flakyBaselineLine({ name: 'test', command: 'go test ./... -run Flaky' }));
  });

  it('the note names only the flaky command and sits with the gate results, before the red/green result', () => {
    const report = renderReport(input({ baseline: BASELINE }));
    const flakyLines = reportLines(report).filter((line) => /flaky/i.test(line));
    assert.equal(flakyLines.length, 1, flakyLines.join('\n'));
    assert.ok(!flakyLines[0]!.includes('go build ./...'));
    const at = report.indexOf(flakyLines[0]!);
    assert.ok(at > report.indexOf('## Gates'), 'after the gates heading');
    assert.ok(at > report.indexOf(rowsWith(report, 'go test ./...')[0]!), 'after the gate rows');
    assert.ok(at < report.indexOf('## Red/green proof'), 'before the red/green result');
  });

  it('every flaky command has its own line', () => {
    const both: BaselineArtifact = { ...BASELINE, commands: BASELINE.commands.map((command) => ({ ...command, flaky: true })) };
    const flakyLines = reportLines(renderReport(input({ baseline: both }))).filter((line) => /flaky/i.test(line));
    assert.deepEqual(flakyLines, [
      flakyBaselineLine({ name: 'build', command: 'go build ./...' }),
      flakyBaselineLine({ name: 'test', command: 'go test ./... -run Flaky' }),
    ]);
  });

  it('a baseline without a flaky command, and no baseline at all, say nothing about flakiness: the report is the same', () => {
    const without = renderReport(input());
    assert.doesNotMatch(without, /flaky/i);
    assert.equal(renderReport(input({ baseline: STEADY })), without);
  });

  it('the rest of the report is as it is without the note', () => {
    const report = renderReport(input({ baseline: BASELINE }));
    const stripped = reportLines(report).filter((line) => !/flaky/i.test(line));
    for (const line of reportLines(renderReport(input()))) {
      if (line !== '') assert.ok(stripped.includes(line), line);
    }
  });
});

describe('renderReport — the red/green proof of a test-only change (spec §7.3)', () => {
  const TEST_ONLY = { ran: false, redExitCode: null, tail: 'not applicable: the change is made only of test files', reason: 'test-only change' };

  it('says the proof was not applicable', () => {
    const report = renderReport(input({ prove: TEST_ONLY }));
    const section = report.slice(report.indexOf('## Red/green proof'), report.indexOf('## Review'));
    assert.match(section, /not applicable/i);
    assert.match(section, /test files/i);
    assert.ok(section.includes(PROOF_NOT_APPLICABLE), section);
  });

  it('does not report it as a proof that holds, failed or was merely not run', () => {
    const report = renderReport(input({ prove: TEST_ONLY }));
    const section = report.slice(report.indexOf('## Red/green proof'), report.indexOf('## Review'));
    assert.doesNotMatch(section, /\bHolds\b/);
    assert.doesNotMatch(section, /\bFailed\b/);
    assert.doesNotMatch(section, /^Not run/m);
  });

  it('a proof that did not run for another reason is still reported as not run, not as not applicable', () => {
    const report = renderReport(input({ prove: { ran: false, redExitCode: null, tail: 'not run: the project has no test command' } }));
    assert.match(report, /not run/i);
    assert.doesNotMatch(report, /not applicable/i);
    assert.doesNotMatch(renderReport(input()), /not applicable/i);
  });
});

describe('renderReport — rewinds (spec §7.5)', () => {
  const rewinds = [
    { from: 'gates', to: 'implement', findings: 'gate lint failed: `go vet ./...` exited 1\nmain.go:12: unreachable code\nmore output' },
    { from: 'review', to: 'implement', findings: '\ncriterion 2 not met: the label reads New project\nsecond line of the review' },
  ];

  it('states the number of rewinds the run used', () => {
    assert.match(renderReport(input({ rewinds })), /rewinds[^\n]*\b2\b/i);
    assert.match(renderReport(input({ rewinds: rewinds.slice(0, 1) })), /rewinds[^\n]*\b1\b/i);
  });

  it('states zero rewinds for a run without one', () => {
    assert.match(renderReport(input({ rewinds: [] })), /rewinds[^\n]*\b0\b/i);
  });

  it('lists the first line of each rewind\'s findings, and only the first line', () => {
    const report = renderReport(input({ rewinds }));
    assert.ok(report.includes('gate lint failed: `go vet ./...` exited 1'));
    assert.ok(report.includes('criterion 2 not met: the label reads New project'));
    assert.ok(!report.includes('unreachable code'));
    assert.ok(!report.includes('more output'));
    assert.ok(!report.includes('second line of the review'));
  });

  it('keeps the rewinds in the order they happened', () => {
    const report = renderReport(input({ rewinds }));
    assert.ok(report.indexOf('gate lint failed') < report.indexOf('criterion 2 not met'));
  });
});

describe('rewindHistory — rewinds of a run timeline (spec §4.1, §7.5)', () => {
  const entry = (step: string, result: TimelineEntry['result']): TimelineEntry => ({ step, result, startedAt: '2026-12-15T10:00:00.000Z', ms: 5 });

  it('returns the rewind entries in order with the rewinding step, the target and the findings', () => {
    const timeline: TimelineEntry[] = [
      entry('prepare', { kind: 'continue' }),
      entry('implement', { kind: 'continue' }),
      entry('gates', { kind: 'rewind', to: 'implement', findings: 'gate size failed' }),
      entry('implement', { kind: 'continue' }),
      entry('gates', { kind: 'continue' }),
      entry('prove', { kind: 'rewind', to: 'implement', findings: 'the new tests pass without the change' }),
      entry('implement', { kind: 'continue' }),
    ];
    assert.deepEqual(rewindHistory(timeline), [
      { from: 'gates', to: 'implement', findings: 'gate size failed' },
      { from: 'prove', to: 'implement', findings: 'the new tests pass without the change' },
    ]);
  });

  it('is empty for a timeline without rewinds; aborts and stops are not rewinds', () => {
    assert.deepEqual(rewindHistory([]), []);
    assert.deepEqual(
      rewindHistory([entry('judge', { kind: 'stop', reason: 'auto: no' }), entry('prepare', { kind: 'abort', reason: 'baseline failed: go test ./...' })]),
      [],
    );
  });
});

describe('slackThreadLink — the link to the Slack thread (spec §5 source, §7.5)', () => {
  it('turns a slack source into an https link naming the channel and the thread ts', () => {
    const link = slackThreadLink('slack:C0123ABCD/1734251000.001200/1734251033.004500');
    assert.match(link, /^https:\/\//);
    assert.ok(link.includes('C0123ABCD'));
    assert.ok(link.includes('1734251000001200'), 'the thread ts, not the message ts');
    assert.ok(!link.includes('1734251033'));
  });

  it('returns any other source unchanged', () => {
    assert.equal(slackThreadLink('console:thread.json'), 'console:thread.json');
  });
});

describe('renderReport — the sign-off (FACTORY_SPEC §4.5, §7.5)', () => {
  const LINK = 'https://slack.com/archives/C0123ABCD/p1734343331000100?thread_ts=1734251000.001200&cid=C0123ABCD';
  const SKETCH: SignoffRecord = {
    subject: 'sketches',
    round: 2,
    option: 1,
    title: 'Card with a button',
    source: 'sketches/round-2/1.html',
    picture: 'sketches/round-2/1.png',
    by: 'U0123ABCD',
    when: '2026-12-16T10:02:11Z',
    link: LINK,
    quote: 'Option 1, ship it.',
  };
  const PLAN: SignoffRecord = { subject: 'plan', round: 2, by: 'U0PLAN', when: '2026-12-16T09:00:00Z', link: LINK, quote: 'go' };

  it('signoffLine: who, when, which option of which round, and the link', () => {
    assert.equal(signoffLine(SKETCH), `Approved by Slack user U0123ABCD on 2026-12-16T10:02:11Z: option 1 "Card with a button" of sketch round 2 — ${LINK}`);
  });

  it('signoffLine of the plan names its round; without a round, "the plan"', () => {
    assert.equal(signoffLine(PLAN), `Approved by Slack user U0PLAN on 2026-12-16T09:00:00Z: the plan (round 2) — ${LINK}`);
    const { round: _round, ...noRound } = PLAN;
    assert.equal(signoffLine(noRound), `Approved by Slack user U0PLAN on 2026-12-16T09:00:00Z: the plan — ${LINK}`);
  });

  it('both sign-offs: one section, the plan first, each line followed by its quote', () => {
    const lines = reportLines(renderReport(input({ signoffs: [PLAN, SKETCH] })));
    const at = lines.indexOf('## Sign-off');
    assert.equal(lines.filter((l) => l === '## Sign-off').length, 1);
    assert.equal(lines[at + 2], signoffLine(PLAN));
    assert.equal(lines[at + 4], '> go');
    assert.equal(lines[at + 6], signoffLine(SKETCH));
    assert.equal(lines[at + 8], '> Option 1, ship it.');
  });

  it('the spec summary: a "## Spec" section after the header list, before the sign-off', () => {
    const lines = reportLines(renderReport(input({ specSummary: 'Return the new greeting. SPEC-SUMMARY-IN-REPORT', signoffs: [PLAN] })));
    const at = lines.indexOf('## Spec');
    assert.ok(at > lines.findIndex((l) => l.startsWith('- Slack thread:')), lines.join('\n'));
    assert.ok(at < lines.indexOf('## Sign-off'), lines.join('\n'));
    assert.equal(lines[at + 2], 'Return the new greeting. SPEC-SUMMARY-IN-REPORT');
  });

  it('no spec summary, or a blank one: no spec section', () => {
    assert.doesNotMatch(renderReport(input()), /## Spec/);
    assert.doesNotMatch(renderReport(input({ specSummary: '  ' })), /## Spec/);
  });

  it('a "## Sign-off" section with the line and the quote, after the header list and before the criteria', () => {
    const lines = reportLines(renderReport(input({ signoffs: [SKETCH] })));
    const at = lines.indexOf('## Sign-off');
    assert.ok(at > lines.findIndex((l) => l.startsWith('- Slack thread:')), lines.join('\n'));
    assert.ok(at < lines.indexOf('## Acceptance criteria'));
    assert.equal(lines[at + 2], signoffLine(SKETCH));
    assert.equal(lines[at + 4], '> Option 1, ship it.');
  });

  it('no sign-off, no section', () => {
    assert.doesNotMatch(renderReport(input()), /## Sign-off/);
  });

  it('no live Slack mention in the report: the approver is named as a Slack user id', () => {
    assert.doesNotMatch(renderReport(input({ signoffs: [SKETCH] })), /<@/);
  });
});

describe('slackMessageLink — the link to one Slack message', () => {
  it('a reply carries thread_ts and cid; the thread message itself does not', () => {
    assert.equal(
      slackMessageLink('C0123ABCD', '1734343331.000100', '1734251000.001200'),
      'https://slack.com/archives/C0123ABCD/p1734343331000100?thread_ts=1734251000.001200&cid=C0123ABCD',
    );
    assert.equal(slackMessageLink('C0123ABCD', '1734251000.001200', '1734251000.001200'), 'https://slack.com/archives/C0123ABCD/p1734251000001200');
    assert.equal(slackMessageLink('C0123ABCD', '1734251000.001200'), 'https://slack.com/archives/C0123ABCD/p1734251000001200');
  });
});

describe('renderReport — change types and proof (FACTORY_SPEC §7.6)', () => {
  const proofReport = {
    changeTypes: ['ui', 'feature'] as ChangeType[],
    proposedTypes: ['telemetry'],
    kinds: [
      {
        kind: 'screenshots' as const,
        changeType: 'ui' as const,
        files: [{ path: '.factory/proof/FAC-12/screenshots/home.png', url: 'https://github.com/o/r/blob/abc/.factory/proof/FAC-12/screenshots/home.png?raw=true' }],
        report: 'REPORT-TEXT: the page shows a button.',
      },
    ],
    costUsd: 0,
  };

  it('lists the change types, or unclassified', () => {
    assert.ok(renderReport(input({ changeTypes: ['ui', 'feature'] })).includes('- Change types: ui, feature'));
    assert.ok(renderReport(input()).includes('- Change types: unclassified'));
    assert.ok(renderReport(input({ changeTypes: [] })).includes('- Change types: unclassified'));
  });

  it('lists proposed types', () => {
    assert.ok(renderReport(input({ changeTypes: ['other'], proofReport: { ...proofReport, kinds: [] } })).includes('- Proposed change types: telemetry'));
  });

  it('shows the proof section with the report and the screenshot, between the sign-off and the criteria', () => {
    const report = renderReport(input({ changeTypes: ['ui', 'feature'], proofReport }));
    assert.ok(report.includes('## Proof and report'));
    assert.ok(report.includes('### Screenshots (ui)'));
    assert.ok(report.includes('REPORT-TEXT: the page shows a button.'));
    assert.ok(report.includes('![.factory/proof/FAC-12/screenshots/home.png](https://github.com/o/r/blob/abc/.factory/proof/FAC-12/screenshots/home.png?raw=true)'));
    assert.ok(report.indexOf('## Proof and report') < report.indexOf('## Acceptance criteria'));
  });

  it('links a file that is not an image', () => {
    const files = [{ path: 'd/usage.md', url: 'https://x/usage.md' }];
    const report = renderReport(input({ proofReport: { ...proofReport, kinds: [{ ...proofReport.kinds[0]!, files, report: null }] } }));
    assert.ok(report.includes('- [d/usage.md](https://x/usage.md)'));
  });

  it('omits the section when no proof is required', () => {
    assert.ok(!renderReport(input({ proofReport: { ...proofReport, kinds: [] } })).includes('## Proof and report'));
    assert.ok(!renderReport(input()).includes('## Proof and report'));
  });
});
