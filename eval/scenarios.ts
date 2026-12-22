import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CriterionMethod, FlowName } from '../src/types.js';

/** The `eval/` directory. */
export const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
/** The factory checkout: the repository the eval runs in. */
export const FACTORY_ROOT = resolve(EVAL_DIR, '..');
/** The commit of this repository the `self` fixture starts from. */
export const SELF_COMMIT = '9d12112';

export type FixtureName = 'notes' | 'self' | 'pages';

/** The prompt cache lifetime a case runs with (`agents.cache-ttl`, EVAL_SPEC.md A1b). */
export type { CacheTtl } from '../src/config.js';
export type CheckKind = 'test' | 'build';

/** A hidden check (EVAL_SPEC.md B3): a test or a type contract the agent was not told about, active from a gate round on. */
export interface HiddenCheck {
  id: string;
  kind: CheckKind;
  /** The first gate round in which the check runs. */
  round: number;
  /** Absolute path of the check file: a node:test file (`test`) or a contract file (`build`). */
  file: string;
}

export interface ScenarioTask {
  title: string;
  description: string;
  criteria: { method: CriterionMethod; text: string }[];
}

export interface Scenario {
  id: string;
  fixture: FixtureName;
  flow: Extract<FlowName, 'one-shot' | 'solution'>;
  task: ScenarioTask;
  /** The scripted sign-off answers, one per suspension, in order (solution scenarios). */
  answers: string[];
  checks: HiddenCheck[];
  /** The rough cost per case, for the guide `run` prints. */
  cost: string;
}

const check = (fixture: FixtureName, id: string, kind: CheckKind, round: number): HiddenCheck => ({
  id,
  kind,
  round,
  file: join(EVAL_DIR, 'checks', fixture, kind === 'test' ? `${id}.test.ts` : `${id}.contract.ts`),
});

export const ONE_SHOT_TASK: ScenarioTask = {
  title: 'Limit and order the list command',
  description: [
    '`notes list` gets `--limit <n>` (show at most n notes) and `--sort created|title` (default created, newest first).',
    'Both are exported from `src/notes.ts` as `listNotes(store, options: ListOptions)` with',
    "`export interface ListOptions { limit?: number; sort?: 'created' | 'title' }`.",
  ].join(' '),
  criteria: [
    { method: 'test', text: 'limit and sort behave as described' },
    { method: 'test', text: 'the CLI flags reach listNotes' },
  ],
};

export const SOLUTION_TASK: ScenarioTask = {
  title: 'Run statistics command',
  description: [
    'A new CLI command `factory stats [--config <file>] [--task <ID>]` that reads every `metrics.json` under `<home>/runs/`',
    'and prints one row per task: runs, endings, total tokens in/out, total cost, total duration, and the step with the highest cost.',
    'Exported pure function `aggregateStats(runs: RunMetricsFile[]): StatsRow[]` in `src/stats.ts` so it can be tested without files;',
    '`readRunMetrics(home: string): Promise<RunMetricsFile[]>` beside it. Update FACTORY_SPEC.md and README.md.',
  ].join(' '),
  criteria: [
    { method: 'test', text: 'aggregation per task' },
    { method: 'test', text: "the command's output for a fixture home" },
    { method: 'inspect', text: 'the spec and README document the command' },
  ],
};

export const APPROVE = 'Approved, go ahead.';
export const REVISE_1 =
  'Not yet: also add a --json flag that prints the rows as a JSON array instead of the table, and put the totals of all tasks in a last row.';
export const REVISE_2 = 'Close, but sort the rows by total cost, highest first, and leave out the duration column.';

const oneShot = (id: string, checks: HiddenCheck[], cost: string): Scenario => ({
  id,
  fixture: 'notes',
  flow: 'one-shot',
  task: ONE_SHOT_TASK,
  answers: [],
  checks,
  cost,
});

const solution = (id: string, answers: string[], checks: HiddenCheck[], cost: string): Scenario => ({
  id,
  fixture: 'self',
  flow: 'solution',
  task: SOLUTION_TASK,
  answers,
  checks,
  cost,
});

/** The scenarios of EVAL_SPEC.md B3, in table order. */
export const SCENARIOS: readonly Scenario[] = [
  oneShot('os-clean', [], '$0.5–1'),
  oneShot('os-test-1', [check('notes', 't1', 'test', 1)], '$1–2'),
  oneShot('os-test-3', [check('notes', 't1', 'test', 1), check('notes', 't2', 'test', 2), check('notes', 't3', 'test', 3)], '$2–4'),
  oneShot('os-build-1', [check('notes', 'b1', 'build', 1)], '$1–2'),
  oneShot('os-mixed', [check('notes', 'b1', 'build', 1), check('notes', 't1', 'test', 2)], '$1.5–3'),
  solution('sd-approve', [APPROVE], [], '$3–6'),
  solution('sd-revise-1', [REVISE_1, APPROVE], [], '$5–9'),
  solution('sd-revise-2', [REVISE_1, REVISE_2, APPROVE], [], '$7–12'),
  solution('sd-revise-1-test-2', [REVISE_1, APPROVE], [check('self', 't1', 'test', 1), check('self', 't2', 'test', 2)], '$7–12'),
];

/** The task of the `web-accept` scenario: a user-visible feature of a small web app, for the `accept` step's web path. */
export const WEB_TASK: ScenarioTask = {
  title: 'Search the bookmarks',
  description: [
    'The bookmarks page gets a search: `GET /?q=<text>` lists only the bookmarks whose title contains the text (case-insensitive),',
    'and the page has a search form (a text input named `q`, GET) above the list, showing the current text.',
    '`GET /api/bookmarks?q=<text>` filters the JSON the same way. Without `q`, or with an empty `q`, everything is listed.',
    'When nothing matches, the page shows the text "No bookmarks match" instead of an empty list.',
  ].join(' '),
  criteria: [
    { method: 'test', text: 'q filters the page and the JSON, case-insensitively' },
    { method: 'inspect', text: 'the page has a search form and a no-match message' },
  ],
};

/**
 * Scenarios of the `accept` step's web path (FACTORY_SPEC §7.6). They need real agents (the dry agents know
 * no `pages` fixture), so `run all` leaves them out; run one by id.
 */
export const WEB_SCENARIOS: readonly Scenario[] = [
  { id: 'web-accept', fixture: 'pages', flow: 'one-shot', task: WEB_TASK, answers: [], checks: [], cost: '$1–2' },
];

export function findScenario(id: string): Scenario | undefined {
  return [...SCENARIOS, ...WEB_SCENARIOS].find((s) => s.id === id);
}

/** `limits.rewinds` of a scenario: its fault count + 2 (room for organic rewinds). */
export function rewindsFor(scenario: Scenario): number {
  return scenario.checks.length + 2;
}

/** `limits.revision-rounds` of every scenario. */
export const REVISION_ROUNDS = 4;
