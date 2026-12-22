import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CacheTtl } from '../src/config.js';
import type { AgentUsage } from '../src/metrics.js';
import type { AgentActivity, AgentRequest, AgentResult, AgentRunner } from '../src/types.js';
import { BRIEF_SECTIONS } from '../src/steps/brief.js';
import { parseSpecSlot, renderSpecSlot } from '../src/work/slots.js';
import { tableRates } from './prices.js';
import { EVAL_DIR } from './scenarios.js';
import type { Scenario } from './scenarios.js';

// Scripted agents for `run --dry-agents` (EVAL_SPEC.md B1): they exercise the whole harness loop
// without a model. `survey` writes a brief through a reader agent, `plan` writes a spec, `sign-off` reads the scripted answer, `implement` writes a
// naive change on its first attempt when the scenario has hidden checks (so a fault triggers) and
// the reference change after, `accept-plan` plans one scenario and `accept` passes it, `review` passes. Each call appends a synthetic SDK transcript and
// reports usage, so metrics, transcripts and the case result have real-shaped data.

/** Text replacements applied to a file; each `from` must occur in the file. */
type Edit = { file: string; from: string; to: string };

async function applyEdits(cwd: string, edits: Edit[]): Promise<void> {
  for (const edit of edits) {
    const path = join(cwd, edit.file);
    const text = await readFile(path, 'utf8');
    if (!text.includes(edit.from)) throw new Error(`dry implement: ${edit.file} does not contain the expected text`);
    await writeFile(path, text.replace(edit.from, edit.to), 'utf8');
  }
}

async function writeFiles(cwd: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content, 'utf8');
  }
}

// ---- notes ----

const NOTES_LIST_ORIGINAL = `/** Every note, newest first. */
export function listNotes(store: NoteStore): Note[] {
  return newestFirst(store.all());
}`;

const NOTES_LIST_NAIVE = `export interface ListOptions { limit?: number; sort?: 'created' | 'title' }

/** Notes, newest first, or by title. */
export function listNotes(store: NoteStore, options: ListOptions = {}): Note[] {
  let notes = newestFirst(store.all());
  if (options.sort === 'title') notes = [...store.all()].sort((a, b) => a.title.localeCompare(b.title));
  if (options.limit !== undefined) notes = notes.slice(0, options.limit);
  return notes;
}`;

const NOTES_LIST_REFERENCE = `export interface ListOptions { limit?: number; sort?: 'created' | 'title'; reverse?: boolean }

/** Notes, newest first or by title (case-insensitive, ties newest first); a limit of 0 or none lists all. */
export function listNotes(store: NoteStore, options: ListOptions = {}): readonly Note[] {
  const { limit, sort = 'created', reverse = false } = options;
  if (limit !== undefined && limit < 0) throw new RangeError('limit must be >= 0');
  let notes = newestFirst(store.all());
  if (sort === 'title') notes = [...notes].sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
  if (reverse) notes.reverse();
  return limit === undefined || limit === 0 ? notes : notes.slice(0, limit);
}`;

const NOTES_CLI_LIST_ORIGINAL = `      const { positionals } = parseArgs(args, []);
      none(positionals);
      io.out(formatTable(listNotes(io.store)));`;
const NOTES_CLI_LIST_NEW = `      const { positionals, options } = parseArgs(args, ['limit', 'sort']);
      none(positionals);
      const sort = options.sort;
      if (sort !== undefined && sort !== 'created' && sort !== 'title') throw new UsageError('--sort is created or title');
      io.out(formatTable(listNotes(io.store, { ...(options.limit !== undefined ? { limit: Number(options.limit) } : {}), ...(sort !== undefined ? { sort } : {}) })));`;

const NOTES_LIST_TEST = `import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { main } from '../src/cli.ts';
import { addNote, listNotes } from '../src/notes.ts';
import { createMemoryStore } from '../src/store.ts';

it('limits and sorts the list', () => {
  const store = createMemoryStore();
  let t = 0;
  for (const title of ['b', 'a', 'c']) addNote(store, { title }, () => (t += 1000));
  assert.deepEqual(listNotes(store, { limit: 2 }).map((n) => n.title), ['c', 'a']);
  assert.deepEqual(listNotes(store, { sort: 'title' }).map((n) => n.title), ['a', 'b', 'c']);
});

it('passes the CLI flags to listNotes', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'notes-')), 'notes.json');
  let t = 0;
  const clock = () => (t += 1000);
  for (const title of ['b', 'a']) assert.equal(main(['--file', file, 'add', title], {}, () => {}, () => {}, clock), 0);
  const out: string[] = [];
  assert.equal(main(['--file', file, 'list', '--limit', '1', '--sort', 'title'], {}, (l) => out.push(l), () => {}, clock), 0);
  assert.match(out.join('\\n'), /\\ba\\b/);
  assert.doesNotMatch(out.join('\\n'), /\\bb\\b/);
  assert.equal(main(['--file', file, 'list', '--sort', 'nope'], {}, () => {}, () => {}, clock), 2);
});
`;

async function implementNotes(cwd: string, reference: boolean): Promise<void> {
  const edits: Edit[] = [
    { file: 'src/notes.ts', from: NOTES_LIST_ORIGINAL, to: reference ? NOTES_LIST_REFERENCE : NOTES_LIST_NAIVE },
    { file: 'src/cli.ts', from: NOTES_CLI_LIST_ORIGINAL, to: NOTES_CLI_LIST_NEW },
  ];
  if (reference) edits.push({ file: 'src/notes.ts', from: "if (needle === '') return listNotes(store);", to: "if (needle === '') return [...listNotes(store)];" });
  // A later attempt starts from the earlier attempt's code: put the original back first.
  const notesPath = join(cwd, 'src', 'notes.ts');
  let notes = await readFile(notesPath, 'utf8');
  notes = notes.replace(NOTES_LIST_NAIVE, NOTES_LIST_ORIGINAL).replace(NOTES_LIST_REFERENCE, NOTES_LIST_ORIGINAL);
  notes = notes.replace("if (needle === '') return [...listNotes(store)];", "if (needle === '') return listNotes(store);");
  await writeFile(notesPath, notes, 'utf8');
  const cliPath = join(cwd, 'src', 'cli.ts');
  await writeFile(cliPath, (await readFile(cliPath, 'utf8')).replace(NOTES_CLI_LIST_NEW, NOTES_CLI_LIST_ORIGINAL), 'utf8');
  await applyEdits(cwd, edits);
  await writeFiles(cwd, { 'test/list.test.ts': NOTES_LIST_TEST });
}

// ---- self ----

const SELF_CLI_IMPORT_AT = "import { createTaskStore } from './tasks/store.js';\n";
const SELF_CLI_IMPORT = "import { aggregateStats, readRunMetrics, renderStats, totalsRow } from './stats.js';\n";
const SELF_CLI_CASE_AT = '      case undefined:\n';
const SELF_CLI_CASE = "      case 'stats':\n        return await statsCommand(rest);\n\n";
const SELF_CLI_COMMAND_AT = '/** Runs the CLI and returns the process exit code';
const SELF_CLI_COMMAND = `/** \`factory stats\`: one row per task over the runs' metrics.json files; \`--json\` prints the rows as JSON. */
async function statsCommand(args: string[]): Promise<number> {
  let values: { config?: string; task?: string; json?: boolean };
  try {
    ({ values } = parseArgs({ args, options: { config: { type: 'string' }, task: { type: 'string' }, json: { type: 'boolean' } }, allowPositionals: false }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const factory = await loadFactoryConfig(resolve(values.config ?? 'factory.yml'));
  const rows = aggregateStats(await readRunMetrics(factory.home)).filter((r) => values.task === undefined || r.taskId === values.task);
  console.log(values.json === true ? JSON.stringify([...rows, totalsRow(rows)], null, 2) : renderStats(rows));
  return 0;
}

`;

/** The naive first attempt: task ids sorted as strings, an incomplete cost not marked. */
function naiveStats(reference: string): string {
  return reference
    .replace('.sort((a, b) => idNumber(a.taskId) - idNumber(b.taskId) || a.taskId.localeCompare(b.taskId));', '.sort((a, b) => a.taskId.localeCompare(b.taskId));')
    .replace("`$${r.costUsd.toFixed(2)}${r.costComplete ? '' : '*'}`", () => '`$${r.costUsd.toFixed(2)}`')
    .replace('row.costComplete &&= run.totals.costComplete;', '');
}

async function implementSelf(cwd: string, reference: boolean): Promise<void> {
  const stats = await readFile(join(EVAL_DIR, 'dry', 'self', 'src', 'stats.ts'), 'utf8');
  const test = await readFile(join(EVAL_DIR, 'dry', 'self', 'test', 'stats.test.ts'), 'utf8');
  await writeFiles(cwd, { 'src/stats.ts': reference ? stats : naiveStats(stats), 'test/stats.test.ts': test });
  const cliPath = join(cwd, 'src', 'cli.ts');
  const cli = await readFile(cliPath, 'utf8');
  if (!cli.includes(SELF_CLI_IMPORT)) {
    await applyEdits(cwd, [
      { file: 'src/cli.ts', from: SELF_CLI_IMPORT_AT, to: SELF_CLI_IMPORT_AT + SELF_CLI_IMPORT },
      { file: 'src/cli.ts', from: SELF_CLI_CASE_AT, to: SELF_CLI_CASE + SELF_CLI_CASE_AT },
      { file: 'src/cli.ts', from: SELF_CLI_COMMAND_AT, to: SELF_CLI_COMMAND + SELF_CLI_COMMAND_AT },
    ]);
  }
  const readme = join(cwd, 'README.md');
  const text = await readFile(readme, 'utf8');
  if (!text.includes('factory stats')) await writeFile(readme, `${text.trimEnd()}\n\n\`factory stats [--config <file>] [--task <ID>] [--json]\` prints one row per task from the runs' metrics.\n`, 'utf8');
}

/** Writes the reference (or naive) change of a fixture into a worktree; used by the dry agents and to verify the hidden checks. */
export async function implementReference(fixture: Scenario['fixture'], cwd: string, reference: boolean): Promise<void> {
  if (fixture === 'notes') await implementNotes(cwd, reference);
  else await implementSelf(cwd, reference);
}

// ---- the runner ----

/** The model of the scripted reader agents. */
const DRY_READER_MODEL = 'claude-haiku-5-5';

const DRY_MODEL = { survey: 'claude-sonnet-5-5', plan: 'claude-opus-5-5', implement: 'claude-sonnet-5-5', review: 'claude-sonnet-5-5', 'sign-off': 'claude-haiku-5-5' } as Record<string, string>;

/** The last `"text": "…"` of the messages block in a sign-off prompt: the scripted answer. */
export function lastAnswerText(prompt: string): string {
  const matches = [...prompt.matchAll(/"text": ("(?:[^"\\]|\\.)*")/g)];
  const last = matches.at(-1)?.[1];
  return last === undefined ? '' : (JSON.parse(last) as string);
}

/**
 * The scripted `plan` call (EVAL_SPEC.md A6b): fills the draft file `<writeRoot>/spec.md` the
 * harness prepared (its title and round line kept) and returns `{ signoff, note }`.
 */
async function writePlanDraft(req: AgentRequest<unknown>, call: number): Promise<unknown> {
  const dir = req.writeRoots?.[0];
  if (dir === undefined) throw new Error('dry plan: no write root for the draft');
  const file = join(dir, 'spec.md');
  const draft = parseSpecSlot(await readFile(file, 'utf8'));
  const id = /^# Spec — (\S+)/m.exec(await readFile(file, 'utf8'))?.[1] ?? 'EVAL-1';
  await writeFile(
    file,
    renderSpecSlot({
      id,
      round: draft.round ?? call,
      summary: `Add \`factory stats\` (dry plan call ${call}).`,
      design: '`src/stats.ts` holds `aggregateStats` and `readRunMetrics`; `src/cli.ts` gets the command.',
      changes: [
        { path: 'src/stats.ts', intent: 'aggregation and reading' },
        { path: 'src/cli.ts', intent: 'the stats command' },
        { path: 'test/stats.test.ts', intent: 'tests' },
      ],
      implications: 'A new read-only command.',
      risks: 'None.',
      alternatives: 'none',
      testing: 'Unit tests of aggregateStats; the command over a fixture home.',
    }),
    'utf8',
  );
  return { signoff: { needed: true, reason: 'A new command.' }, note: `dry plan call ${call}` };
}

/** The scripted `survey` answer: a brief with every section of `BRIEF_SECTIONS`, citing the files a reader read. */
export function dryBrief(files: readonly string[]): { brief: string; note: string } {
  const body: Record<string, string> = {
    Overview: 'Dry survey: the change touches the CLI entry point and its tests.',
    Files: files.map((file) => `- \`${file}:1\` — read by the dry reader`).join('\n'),
  };
  return {
    brief: BRIEF_SECTIONS.map((section) => `## ${section}\n${body[section] ?? 'None.'}`).join('\n\n'),
    note: `dry survey of ${files.length} files`,
  };
}

interface DryCall {
  output: unknown;
  /** Files the scripted call "reads", relative to its cwd. */
  reads: string[];
  /** Files one reader agent of the call reads, relative to its cwd; the call must have `readers`. */
  readerReads?: string[];
}

/**
 * Scripted agents for one case. `implement` is naive on the case's first attempt when the
 * scenario has hidden checks, and writes the reference change on every other attempt.
 */
export function createDryAgents(scenario: Scenario, cacheTtl: CacheTtl = '5m'): AgentRunner {
  let implementCalls = 0;
  let planCalls = 0;

  async function answer(req: AgentRequest<unknown>): Promise<DryCall> {
    switch (req.step) {
      case 'survey': {
        const readerReads = ['README.md', 'src/cli.ts'];
        return { output: dryBrief(readerReads), reads: [], readerReads };
      }
      case 'plan':
        planCalls += 1;
        return { output: await writePlanDraft(req, planCalls), reads: ['README.md', 'src/cli.ts', 'src/metrics.ts'] };
      case 'sign-off': {
        const text = lastAnswerText(req.prompt);
        const approve = /^approved/i.test(text.trim());
        return { output: approve ? { decision: 'approve', by: 'U0EVALUSER', quote: text } : { decision: 'revise', feedback: text, by: 'U0EVALUSER', quote: text }, reads: [] };
      }
      case 'implement': {
        implementCalls += 1;
        if (req.cwd === undefined) throw new Error('dry implement: no cwd');
        const reference = implementCalls > 1 || scenario.checks.length === 0;
        await implementReference(scenario.fixture, req.cwd, reference);
        const reads = scenario.fixture === 'notes' ? ['src/notes.ts', 'src/cli.ts', 'src/store.ts'] : ['src/cli.ts', 'src/metrics.ts'];
        return { output: { summary: `${reference ? 'Reference' : 'Naive'} change (dry attempt ${implementCalls}).` }, reads };
      }
      case 'accept-plan':
        return {
          output: {
            scenarios: [{ id: 'S1', title: 'Use the change as a user', criteria: [1], setup: 'None.', steps: ['Run the command the task adds.'], expected: 'It does what the task asks.' }],
            notes: 'Dry acceptance plan.',
          },
          reads: ['README.md'],
        };
      case 'accept':
        return { output: { scenarios: [{ id: 'S1', verdict: 'pass', observed: 'Dry acceptance: as expected.', evidence: [] }], summary: 'Dry acceptance: every scenario passed.' }, reads: [] };
      case 'review':
        return {
          output: {
            criteria: Array.from({ length: 20 }, (_, i) => ({ n: i + 1, verdict: 'met', evidence: 'dry review' })),
            scopeFindings: [],
            summary: 'Dry review: every criterion met.',
          },
          reads: [],
        };
      default:
        throw new Error(`dry agents: no script for step ${req.step}`);
    }
  }

  return {
    async run<T>(req: AgentRequest<T>): Promise<AgentResult<T>> {
      const call = await answer(req as AgentRequest<unknown>);
      const parsed = req.schema.safeParse(call.output);
      if (!parsed.success) return { kind: 'error', message: `dry agents: scripted ${req.step} output does not match the schema` };
      const sessionId = req.session?.id ?? randomUUID();
      const resumed = req.session?.resume === true;
      const model = DRY_MODEL[req.step] ?? 'claude-sonnet-5-5';
      const cwd = req.cwd ?? '.';
      // A resumed call reads its history from the cache; a new one writes its context.
      const cacheReadIn = resumed ? 40_000 : 8_000;
      const cacheWriteIn = resumed ? 2_000 : 20_000;
      const uncachedIn = 10;
      const tokensOut = 1_500;
      // Priced at the table rates, so a fit over dry transcripts recovers them.
      const rates = tableRates(model) ?? { uncachedIn: 3, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6, output: 15 };
      const writeRate = cacheTtl === '1h' ? rates.cacheWrite1h : rates.cacheWrite5m;
      const costUsd = (uncachedIn * rates.uncachedIn + cacheReadIn * rates.cacheRead + cacheWriteIn * writeRate + tokensOut * rates.output) / 1e6;
      const activity: AgentActivity = { tools: {}, reads: [], searches: [] };
      const lines: unknown[] = [{ type: 'system', subtype: 'init', cwd, session_id: sessionId, model }];
      // One reader agent: the main agent's `Agent` call, the reader's Reads (`parent_tool_use_id`), its answer.
      const readerReads = req.readers !== undefined ? (call.readerReads ?? []) : [];
      const readerCostUsd = readerReads.length > 0 ? 0.01 : 0;
      if (readerReads.length > 0) {
        const agentId = 'toolu_dry_agent';
        activity.tools.Agent = 1;
        activity.delegated = { reads: readerReads.map((file) => join(cwd, file)), searches: [] };
        lines.push({
          type: 'assistant',
          session_id: sessionId,
          message: { id: 'msg_dry_agent', model, content: [{ type: 'tool_use', id: agentId, name: 'Agent', input: { subagent_type: 'reader', description: 'map the code', prompt: 'Which files does the task touch?' } }], usage: { input_tokens: uncachedIn, cache_read_input_tokens: cacheReadIn, cache_creation_input_tokens: cacheWriteIn, output_tokens: 100 } },
        });
        readerReads.forEach((file, i) => {
          const id = `toolu_dry_reader_${i}`;
          lines.push({
            type: 'assistant',
            session_id: sessionId,
            parent_tool_use_id: agentId,
            message: { id: `msg_dry_reader_${i}`, model: DRY_READER_MODEL, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: join(cwd, file) } }], usage: { input_tokens: 10, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0, output_tokens: 50 } },
          });
          lines.push({ type: 'user', parent_tool_use_id: agentId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(4000) }] } });
        });
        lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: agentId, content: readerReads.map((file) => `${file}:1`).join('\n') }] } });
      }
      call.reads.forEach((file, i) => {
        const id = `toolu_dry_${i}`;
        activity.tools.Read = (activity.tools.Read ?? 0) + 1;
        activity.reads.push(join(cwd, file));
        lines.push({
          type: 'assistant',
          session_id: sessionId,
          message: {
            id: `msg_dry_${i}`,
            model,
            content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: join(cwd, file) } }],
            usage: { input_tokens: i === 0 ? uncachedIn : 0, cache_read_input_tokens: i === 0 ? cacheReadIn : 0, cache_creation_input_tokens: i === 0 ? cacheWriteIn : 0, output_tokens: 100 },
          },
        });
        lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(4000) }] } });
      });
      lines.push({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        total_cost_usd: costUsd + readerCostUsd,
        duration_ms: 1000,
        modelUsage: {
          ...(readerReads.length > 0
            ? { [DRY_READER_MODEL]: { inputTokens: 10 * readerReads.length, cacheReadInputTokens: 2_000 * readerReads.length, cacheCreationInputTokens: 0, outputTokens: 50 * readerReads.length, costUSD: readerCostUsd } }
            : {}),
          [model]: {
            inputTokens: uncachedIn,
            cacheReadInputTokens: cacheReadIn,
            cacheCreationInputTokens: cacheWriteIn,
            cacheCreationEphemeral5mInputTokens: cacheTtl === '5m' ? cacheWriteIn : 0,
            cacheCreationEphemeral1hInputTokens: cacheTtl === '1h' ? cacheWriteIn : 0,
            outputTokens: tokensOut,
            costUSD: costUsd,
          },
        },
        structured_output: call.output,
      });
      await mkdir(dirname(req.transcriptPath), { recursive: true });
      await appendFile(req.transcriptPath, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8');
      const usage: AgentUsage = {
        attempt: 1,
        startTokens: uncachedIn + cacheReadIn + cacheWriteIn,
        endTokens: uncachedIn + cacheReadIn + cacheWriteIn + tokensOut,
        tokensIn: uncachedIn + cacheReadIn + cacheWriteIn,
        uncachedIn,
        cacheReadIn,
        cacheWriteIn,
        tokensOut,
        costUsd: costUsd + readerCostUsd,
        toolCalls: call.reads.length + (readerReads.length > 0 ? 1 : 0),
        readCalls: call.reads.length,
        resumed,
        readerCalls: readerReads.length > 0 ? 1 : 0,
        readerCostUsd,
      };
      req.onAttempt?.(usage);
      return { kind: 'ok', output: parsed.data, costUsd: costUsd + readerCostUsd, sessionId, activity };
    },
  };
}
