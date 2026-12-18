# Anthill Factory — Session strategies and the loop-back eval

This document specifies two things:

1. **Session strategies** (Part A): how an agent step that runs again after a loop-back — a plan
   revision after sign-off feedback, an implementation fix after a failed gate, proof or review —
   gets its context. Three strategies, chosen in `factory.yml`; `cold` is the default.
2. **The loop-back eval** (Part B): a harness, run by hand and on demand, that carries scripted
   tasks through the real task pipeline with real agents, forces a chosen number of loop-backs
   per task, and measures tokens, cost, time and outcome per strategy. Plus an `analyze` command
   that measures re-reading in the transcripts of an existing factory home.

Nothing here runs in `npm test` against a model. Unit tests cover Part A and the harness's pure
parts with the scripted `AgentRunner` and fake SDK streams, as the rest of the suite does
(FACTORY_SPEC §12).

---

# Part A — Session strategies

## A1. The strategies

`factory.yml` key `agents.session`, one of:

| Strategy | A loop-back call of `plan` or `implement` |
|---|---|
| `cold` (default) | A new agent session with the step's full prompt. The prompt carries the previous result (the earlier spec round, or the earlier attempt left in the worktree) and the findings or feedback. |
| `warm` | Resumes the step's previous agent session (SDK `resume`) with a short follow-up prompt that carries only the findings or feedback. The agent keeps everything it read and reasoned in the earlier call. Falls back to `cold` when no resumable session exists (below). |
| `notes` | A new agent session with the step's full prompt, plus a **notes block**: the files the previous call read and the searches it ran, with the instruction to re-read only what the findings or feedback touch. |
| `auto` | `warm` when the step's previous call ended less than `agents.warm-minutes` ago (default 55), else `notes`. The prompt cache keeps a session's history for 1 hour: inside that window resuming reads the history from cache at a small fraction of the input price; past it the whole history is written to the cache again at twice the input price, which costs more than a fresh session re-reading what it needs. |

Only `plan` and `implement` follow the strategy. Every other agent step, and the first call of
`plan` and `implement` for a task, starts a new session in every strategy.

```yaml
agents:              # optional
  session: cold      # cold | warm | notes | auto; default cold
  warm-minutes: 55   # auto: the longest gap after which a session is resumed; 1-59, default 55
```

`auto` decides per call from the record's `at` (A3) and the current time; under `auto` every
`plan` and `implement` call runs in a named session (as `warm`), so it stays resumable. When
`auto` picks `notes` the log line is `<step>: previous session idle <n> min, started fresh with notes`.

`FactoryConfig` gains `agents: { session: 'cold' | 'warm' | 'notes' | 'auto'; warmMinutes; cacheTtl }` with the defaults applied
on load. An unknown value is a config error naming `agents.session`.

## A1b. Prompt cache lifetime

`factory.yml` key `agents.cache-ttl`: `5m` (default) or `1h`. The runner passes it to every agent
call as SDK option `settings: { promptCacheTtl }`. A cache write with the 5-minute lifetime costs
1.25× the base input price, with the 1-hour lifetime 2×; a cache read costs the same either way.
Factory agent calls are single sessions whose requests follow each other within seconds, so the
5-minute lifetime keeps every within-call cache hit. The 1-hour lifetime pays off only when a
session is resumed 5–60 minutes after its previous call (`warm`/`auto`).

`auto`'s default `warm-minutes` follows the lifetime: 4 with `5m`, 55 with `1h`; an explicit
`warm-minutes` must be below the lifetime (1–4 with `5m`, 1–59 with `1h`), else a config error.

Confirmed with a live haiku call on SDK 0.3.348: `settings: { promptCacheTtl: '5m' }` makes the
result's `modelUsage` report `cacheCreationEphemeral5mInputTokens` and no 1-hour writes. Without
it a Claude subscription writes with the 1-hour lifetime.

## A2. Agent runner: sessions and usage detail

`AgentRequest<T>` gains:

```ts
/** Run in a named session. `resume: false` starts session `id`; `resume: true` continues it. */
session?: { id: string; resume: boolean };
```

- Without `session` the runner behaves as before (`persistSession: false`).
- With `session`: `persistSession: true`; `resume: false` sets SDK option `sessionId: id`,
  `resume: true` sets SDK option `resume: id`. `systemPrompt` is passed in both cases.
- The schema retry (second attempt after an output that failed validation) of a request with
  `session` resumes that same session (`resume: id`) with only the retry text as prompt:
  `Your output was rejected because it did not match the required schema:\n<error>\nReturn an output that matches the schema.`
  If the first attempt ended before the SDK reported a `session_id`, the retry runs as a new
  session without `session` and with the full prompt plus the retry text (the behaviour without
  `session`).
- `AgentResult` `ok` gains `sessionId?: string` (the `session_id` the SDK reported, any message)
  and `activity: AgentActivity`:

```ts
interface AgentActivity {
  /** Count of tool_use blocks per tool name, over all attempts. */
  tools: Record<string, number>;
  /**
   * Files the agent read, in call order, duplicates kept, as the agent passed them: `Read`
   * file_path values, plus the file arguments of shell commands that read files (`bashReadPaths`,
   * below). Implement agents read code almost only through the shell.
   */
  reads: string[];
  /** `Grep` and `Glob` calls as `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`, in order. */
  searches: string[];
}
```

  The runner collects them from `assistant` messages' `tool_use` content blocks. Collection
  never throws.

  `bashReadPaths(command: string): string[]` (`src/agents/activity.ts`, shared with the eval's
  transcript reader) is a heuristic: split the command on `&&`, `||`, `;`, `|` and newlines; for
  each segment whose program is `cat`, `head`, `tail`, `sed`, `nl`, `less`, `wc`, `grep`, `rg`,
  `Get-Content`, `gc` or `type`, take the arguments that are not options (no leading `-`), not
  the `sed` script or `grep`/`rg` pattern (the first non-option argument of those), and not
  numbers; strip quotes. A `Bash` (or `PowerShell`) tool_use adds these to `reads`, counts in
  `readCalls` once per command that yielded a path, and its paths are compared like `Read` paths.

- `AgentUsage` (metrics, FACTORY_SPEC §4.4) gains the input breakdown, summed like `tokensIn`:
  `uncachedIn`, `cacheReadIn`, `cacheWriteIn` (from `input_tokens`, `cache_read_input_tokens`,
  `cache_creation_input_tokens`; from `modelUsage` `inputTokens`, `cacheReadInputTokens`,
  `cacheCreationInputTokens` when the result message has them), plus `tools` and `reads` counts
  (`toolCalls: number`, `readCalls: number`) and `resumed: boolean`. `StepMetrics` sums
  `uncachedIn`, `cacheReadIn`, `cacheWriteIn`, `toolCalls`, `readCalls`. Existing fields keep
  their meaning; `tokensIn` stays the sum of the three.

Confirmed against `@anthropic-ai/claude-agent-sdk` 0.3.348 with a live haiku call: `sessionId`
plus `persistSession: true` creates a session with that id; a later `query()` with `resume: id`,
the same `cwd` and `outputFormat: json_schema` continues it, keeps the id, returns
`structured_output`, and answers from the earlier turn's tool results without re-reading. The
prompt cache entries are written with a 1-hour TTL (`cache_creation.ephemeral_1h_input_tokens`).
A session is stored under the Claude config directory keyed by `cwd`; resuming needs the same
`cwd` as the call that created it.

## A3. The session record

`<home>/work/<ID>/sessions.json` (`src/work/sessions.ts`) holds, per step (`plan`, `implement`),
the last call's record:

```ts
interface SessionRecord {
  id: string;          // SDK session id; null-free: written only when the SDK reported one
  cwd: string;         // the cwd of the call
  resumable: boolean;  // true when the call ran with `session` and the SDK reported that session's id
  run: number;         // the run number (run directory n)
  round?: number;      // plan: the spec round the call wrote
  attempt?: number;    // implement: 1 + rewinds
  reads: string[];     // AgentActivity.reads of the call, de-duplicated, order of first read
  searches: string[];  // AgentActivity.searches of the call
  at: string;          // ISO time the call ended
}
```

Written after every `ok` call of `plan` and `implement` in every strategy (it is how `notes` and
`warm` find the previous call). `warm` resumes only a `resumable` record: a call of `cold` or
`notes`, or one whose schema retry fell back to an unnamed session, ran in a session the SDK did
not keep. `resetFrom` (FACTORY_SPEC §4.2) removes a step's record when it
sets that step's slot aside (`plan` with `spec`); `implement` has no slot, so its record is
removed by `resetFrom` whenever `implement` is at or after the start step. A run that completes or
discards the task clears `sessions.json` with the run order.

## A4. `plan` under each strategy

A revision round (the run carries findings from `plan-sign-off`, FACTORY_SPEC §4.5):

- `cold`: unchanged.
- `warm`: when `sessions.json` has a `resumable` `plan` record whose `cwd` equals this call's clone path,
  the step calls the agent with `session: { id: record.id, resume: true }` and the prompt of
  `src/prompts/plan-followup.md` (below). Otherwise it runs as `cold` and logs
  `plan: warm session unavailable, started cold` to the task log.
- `notes`: the `cold` prompt with `{{notes}}` filled (below).

The first round in `warm` passes `session: { id: <new UUID>, resume: false }`, so the session is
resumable later. `cold` and `notes` pass no `session`.

`src/prompts/plan-followup.md` has the two sections every prompt file has; the `# System` section
is ignored on a resumed call (the session keeps its system prompt) and states only that. The
`# Prompt` section:

- states that round `{{previousRound}}` of the spec, which the agent wrote earlier in this
  conversation, was posted and the person answered with what to change;
- `{{feedback}}` as a `dataBlock('feedback', …)`;
- the run order section when there is one (`orderSection`);
- "Write round `{{round}}`: answer the feedback, keep what it did not ask to change. Re-read a
  file only when the feedback concerns code you have not read, or you need to check a detail you
  do not remember exactly. The base branch may have moved since round `{{previousRound}}`: the
  clone is at `{{baseSha}}`." (`baseSha`: `git rev-parse HEAD` of the clone.)
- the same output contract as `plan.md` (the schema is unchanged).

The step's harness work after the call (spec slot, `signoff`, log, artifact) is the same in every
strategy.

## A5. `implement` under each strategy

A call with findings (a rewind from `gates`, `prove` or `review`, or `ctx.continued`):

- `cold`: unchanged.
- `warm`: when `sessions.json` has a `resumable` `implement` record with this run's number and this
  worktree as `cwd`, resume it with the prompt of `src/prompts/implement-followup.md`. Otherwise
  `cold`, logging `implement: warm session unavailable, started cold`. (A new run has a new
  worktree path, so an earlier run's session is never resumed.)
- `notes`: the `cold` prompt with `{{notes}}` filled.

The first attempt of a run in `warm` starts a new session with a new UUID.

`implement-followup.md` `# Prompt`: the `{{from}}` step rejected the attempt you just made with
these findings (`dataBlock('findings', …)`); the working directory holds your attempt,
uncommitted or committed by the harness; fix only what the findings name; run the commands to
check; the same output contract (`{ summary }`).

## A6. The notes block

`{{notes}}` is a new placeholder in `plan.md` and `implement.md`, rendered `None.` when there is
no previous record or the strategy is not `notes`. Otherwise:

```
Your previous call (<step>, round/attempt <k>) already examined these files and searches.
Re-read one only when the findings or feedback concern it, or you need an exact detail you
cannot reconstruct; do not survey the code again.
<dataBlock('previous-reads', one path per line, then one search per line)>
```

At most 200 entries; longer lists keep the first 200 and add `… and <n> more`.

## A6b. The plan agent writes the spec file

The `plan` agent writes the solution design to a Markdown file and edits it on revision rounds;
the harness reads the file's final state when the call ends. The structured output carries only
what the harness needs besides the document.

**Draft directory.** `<work>/plan-draft/` holds one file, `spec.md`. Before each `plan` call the
harness writes it: round 1 a skeleton (`renderSpecSlot` of an empty document: the title, `- Round: 1`,
every `##` section with the body `(none)`); round `k > 1` the current `spec` slot with the round line
set to `k`. The agent edits that file in place with `Edit`/`Write`.

**Access.** `AgentRequest` gains `writeRoots?: string[]`. When set, the write tools (`Write`,
`Edit`) may reach only those directories — not `cwd` — and the read tools reach `cwd`, the
`readRoots` and the `writeRoots`; the SDK gets them as `additionalDirectories`. `plan` runs with
access `files` (Read, Glob, Grep, Write, Edit; no shell), `cwd` the project clone (so searches
default to the code), `readRoots` the work directory, `writeRoots` the draft directory.

**Output.** `planSchema` becomes `{ signoff: { needed, reason }, note: string }`; `note` is one or
two sentences on what this round did (round 1: the approach; later rounds: what changed), used
for the task log line `plan: round <k> — <note>`.

**After the call.** The harness reads `spec.md`, parses it with `parseSpecSlot` and checks it: the
title and every section of `SPEC_SECTIONS` present once, `Summary` and `Design` not `(none)`, the
round line equal to `k`, and `Changes` lines parseable. A failed check is retried once like a
schema failure (the same session resumed, or a new call, per the runner's retry rule) with the
problems listed; a second failure aborts with `plan wrote an invalid spec: <problems>`. A revision
that leaves the file identical to round `k-1` (apart from the round line) aborts with
`plan revision changed nothing`. The harness then renders the parsed document with
`renderSpecSlot` into the `spec` slot (normalised form), and everything after that is unchanged:
`signoff`, Plan entry, log, artifact `plan` (which records the parsed `SpecDocument`).

**Prompts.** `plan.md` describes the file, its sections and what each holds (the field
descriptions it gives today), and says: write the design into `{{specFile}}`, keep the headings,
replace each `(none)`. On a revision round (`plan.md`'s revision text for `cold`/`notes`, and
`plan-followup.md` for `warm`): the file holds round `k-1` as posted; edit only what the feedback
changes, keep the rest, and keep the design consistent — when a change makes another section
wrong, fix that section too. The cold prompt no longer embeds the previous spec: the agent reads
the file.

## A7. Documentation

FACTORY_SPEC.md: §8 documents `agents.session`; §9.1 the `session` request field, resume and
schema-retry behaviour, and the activity collection; §4.4 the new metrics fields; §6 the
`sessions.json` file; §4.5 one paragraph pointing to this document for `plan` revisions. README
gains one line on `agents.session` and one on `npm run eval`. Write these as statements of what
the system does.

## A8. Tests (Part A)

- Runner, with a fake `query`: no `session` → `persistSession: false`, no `sessionId`/`resume`;
  `session.resume: false` → `sessionId` set, `persistSession: true`; `resume: true` → `resume`
  set; schema retry resumes with only the retry text; retry without a reported session id falls
  back; `sessionId` and `activity` returned; usage breakdown in `onAttempt`.
- `sessions.ts`: read/write round trip, missing file, `resetFrom` removal rules.
- `plan` and `implement` with the scripted runner in each strategy: which `session` and prompt
  each call gets, the cold fallback and its log line, the notes block text and its cap.
- Config: default, each value, an invalid value.

---

# Part B — The loop-back eval

## B1. Layout and commands

```
eval/
  cli.ts                 entry point (package.json script "eval": "tsx eval/cli.ts")
  scenarios.ts           the scenario list (B3)
  harness.ts             runs one case (B4)
  faults.ts              the eval-round step and the hidden-check runner (B5)
  hidden.ts              executable: runs a scenario's active hidden checks (B5)
  results.ts             builds a case result from its run directories (B6)
  prices.ts              per-model rates fitted to the SDK's costs, with a fallback table (B7)
  report.ts              aggregates case results into a report (B7)
  analyze.ts             transcript analysis of an existing home (B8)
  transcripts.ts         the agent-transcript reader shared by B6 and B8
  dry-agents.ts          scripted agents for `run --dry-agents`
  dry/self/              the reference `stats` change the scripted agents write into `self`
  link-modules.js        the `self` fixture's install command (B2)
  fixtures/notes/        the small fixture project's files (B2)
  checks/<fixture>/      hidden checks per fixture (`<id>.test.ts`, `<id>.contract.ts`)
  results/               output, git-ignored
```

```
npm run eval -- list
npm run eval -- run <scenario|all> [--strategy cold|warm|notes|auto|all] [--repeat <n>]
                    [--feedback-delay <minutes>] [--cache-ttl 5m|1h|both] [--out <dir>] [--models <step=model,…>]
                    [--dry-agents]
npm run eval -- report <results dir> [--format md|json]
npm run eval -- analyze --home <factory home> [--task <ID>]
```

- `run` defaults: `--strategy all`, `--repeat 1`, `--feedback-delay 0`, `--out
  eval/results/<UTC timestamp>`. Cases run sequentially: scenarios × strategies × repeats, each a
  **case**. Before starting, `run` prints the case count and the rough cost guide of B3 and
  proceeds (no prompt; it is run by hand).
- A case failure (harness error) is recorded in that case's result and the run continues.
- At the end `run` writes `<out>/report.md` with `report`'s output.
- `--dry-agents` replaces the SDK with scripted agents (`eval/dry-agents.ts`): `plan` returns a
  fixed spec, `sign-off` approves when the last thread message starts with `Approved` and revises
  with its text otherwise, `implement` writes a naive change on its first attempt when the
  scenario has hidden checks (so a fault triggers) and the reference change otherwise, `review`
  marks every criterion met. Each call appends a synthetic SDK transcript and reports usage. It
  exercises the whole case loop without model calls: suspend, scripted answer, resume,
  `eval-round`, hidden checks, final verification, `result.json`, report.
- `npm test` does not run `eval/`; `tsconfig.json` includes `eval/` so `npm run typecheck`
  checks it. Unit tests for the harness's pure parts live in `test/eval/`.

## B2. Fixtures

Each case gets its own factory home `<out>/<case>/home` and its own origin (a bare repo created
from the fixture), so cases never share state. Factory config per case: `home` that path,
`task-prefix: EVAL`, `dry-run: true` (`open-pr` writes the report, no push), models from
`--models` over the defaults `plan: opus, implement: sonnet, review: sonnet, sign-off: haiku,
judge: sonnet`, `agents.session` the case's strategy. Channel: the console channel over a thread
file `<out>/<case>/thread.json`, output lines to `<out>/<case>/console.log`.

**`notes`** — a small TypeScript project in `eval/fixtures/notes/`, about 8–12 source files,
600–1000 lines: a notes library and CLI (`src/store.ts` JSON-file persistence, `src/notes.ts`
domain functions, `src/format.ts` text/table output, `src/cli.ts` argument parsing and commands
`add`, `list`, `show`, `remove`, `tag`), `README.md`, `docs/DESIGN.md` (one page), node:test
tests under `test/`. No dependencies: tests run with `node --test` on `.ts` files (Node 24 strips
types); type checking uses the factory's own compiler by absolute path. Project config:
`commands.build`: `node <factory>/node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
--typeRoots <factory>/node_modules/@types` (the fixture has no `node_modules`; the factory's
`@types/node` serves it), `commands.test`: `node --test "test/**/*.test.ts"` (Node 24's
`node --test <dir>` does not search a directory), `tests: ["test/**"]`, `protected: ["docs/**"]`,
`limits: { files: 10, lines: 400, rewinds: <scenario>, step-timeout-minutes: 20 }`.
The harness creates the origin by copying the fixture to a temp dir, `git init`, one commit on
`main`, and a bare clone; `PipelineDeps.remote` points at the bare repo (as `test/fixture.ts`
does).

**`self`** — this repository at commit `9d12112` (a realistic code base with specs and docs) plus
one commit applying `eval/fixtures/self.patch` (a fix of a Windows-only path bug in
`src/web/overview.ts` that fails one of `9d12112`'s tests on Windows). Origin: `git clone --bare
--no-local <repo root>`; a temporary worktree of `9d12112` applies the patch (`git apply`) and
commits it; `main` is set to that commit. Every `self` case applies the patch; `result.json` records
it as `fixturePatch: "self.patch"` (`null` for `notes`). Project config
as `projects/anthill-factory.yml` but `commands.install`: `node <eval>/link-modules.js`, a script
that links the factory checkout's `node_modules` into the working directory as a directory
symlink (never a junction: on Windows `git worktree remove --force` deletes a junction target's
contents; symlinks on Windows need Developer Mode or an elevated shell; `node_modules/` is
git-ignored there), `commands.build`:
`npm run typecheck`, `commands.test`: `npm test`, `rewinds` per scenario.

If the patched base's own tests or typecheck fail on the machine (the baseline), the case aborts at
`prepare` and the report shows it; the harness does not work around it.

## B3. Scenarios

A scenario fixes the fixture, the task (title, description, flow, plan fields, acceptance
criteria), the scripted sign-off answers, and the hidden checks. The harness files the task
itself, without `extract` or `judge`: status `triaged`, `auto: yes`, the flow, `sketch: none`,
`signoff: yes` in `solution` scenarios, the criteria; then runs the task pipeline with `startAt:
'plan'` (solution) or `'prepare'` (one-shot). Removing `judge` takes its variance out of the
comparison.

| Id | Fixture | Flow | Plan rounds | Hidden faults (gate round → kind) | Rough cost per case |
|---|---|---|---|---|---|
| `os-clean` | notes | one-shot | — | none | $0.5–1 |
| `os-test-1` | notes | one-shot | — | 1 → test | $1–2 |
| `os-test-3` | notes | one-shot | — | 1 → test, 2 → test, 3 → test | $2–4 |
| `os-build-1` | notes | one-shot | — | 1 → build | $1–2 |
| `os-mixed` | notes | one-shot | — | 1 → build, 2 → test | $1.5–3 |
| `sd-approve` | self | solution | 1 (approve) | none | $3–6 |
| `sd-revise-1` | self | solution | 2 | none | $5–9 |
| `sd-revise-2` | self | solution | 3 | none | $7–12 |
| `sd-revise-1-test-2` | self | solution | 2 | 1 → test, 2 → test | $7–12 |

`limits.rewinds` of a scenario is its fault count + 2 (room for organic rewinds); `revision-rounds`
is 4.

**One-shot task (all `os-*`)** — title `Limit and order the list command`. Description: `notes
list` gets `--limit <n>` (show at most n notes) and `--sort created|title` (default created,
newest first); both exported from `src/notes.ts` as `listNotes(store, options: ListOptions)`
with `export interface ListOptions { limit?: number; sort?: 'created' | 'title' }`. Criteria:
`[test]` limit and sort behave as described; `[test]` the CLI flags reach `listNotes`.

**Solution task (all `sd-*`)** — title `Run statistics command`. Description: a new CLI command
`factory stats [--config <file>] [--task <ID>]` that reads every `metrics.json` under
`<home>/runs/` and prints one row per task: runs, endings, total tokens in/out, total cost,
total duration, and the step with the highest cost. Exported pure function
`aggregateStats(runs: RunMetricsFile[]): StatsRow[]` in `src/stats.ts` so it can be tested
without files; `readRunMetrics(home: string): Promise<RunMetricsFile[]>` beside it. Update
FACTORY_SPEC.md and README.md. Criteria: `[test]` aggregation per task; `[test]` the command's
output for a fixture home; `[inspect]` the spec and README document the command.

**Scripted sign-off answers** (posted as user `U0EVALUSER`, one per suspension, in order; the
last one always approves):

| Scenario | Answers |
|---|---|
| `sd-approve` | 1: `Approved, go ahead.` |
| `sd-revise-1` | 1: `Not yet: also add a --json flag that prints the rows as a JSON array instead of the table, and put the totals of all tasks in a last row.` 2: `Approved, go ahead.` |
| `sd-revise-2` | 1: as `sd-revise-1` round 1. 2: `Close, but sort the rows by total cost, highest first, and leave out the duration column.` 3: `Approved, go ahead.` |
| `sd-revise-1-test-2` | as `sd-revise-1` |

**Hidden checks** — each fault is a check the agent was not told about, written as a real test
or type contract whose requirement is a plausible convention the description leaves open, so a
first attempt fails it and the agent must change code to pass it. Each check carries the round
from which it is active. Required content:

| Scenario | Check | Kind | Requirement |
|---|---|---|---|
| `os-test-1`, `os-test-3` | t1 | test | `limit: 0` means no limit (all notes) |
| `os-test-3` | t2 | test | a negative limit throws `RangeError` with message `limit must be >= 0` |
| `os-test-3` | t3 | test | `sort: 'title'` is case-insensitive and ties keep newest-first |
| `os-build-1`, `os-mixed` | b1 | build | `ListOptions` also has `reverse?: boolean`, and `listNotes` returns `readonly Note[]` (a contract file assigns to those types) |
| `os-mixed` | t1 | test | as above, active from round 2 |
| `sd-revise-1-test-2` | t1 | test | tasks sort by numeric id (`EVAL-2` before `EVAL-10`) when no other sort applies |
| `sd-revise-1-test-2` | t2 | test | a run whose `totals.costComplete` is false marks its task's cost with a trailing `*` in the table output and `costComplete: false` in the row |

Hidden checks import the code under test from the working directory by absolute path, so they
check whatever the agent wrote. They are written against the APIs the task descriptions pin.

## B4. One case

1. Create home, origin, config, thread file (one message: the task description as the request,
   so posts land in a thread), task file.
2. Insert the `eval-round` step (B5) into `taskSteps({ remote })` right before `gates`.
3. Loop: `pipeline.run(taskId, thread)` (first with `startAt`). If the ending is `suspended` at a
   sign-off gate: wait `--feedback-delay` minutes, append the next scripted answer to the thread
   file (ts after the gate's `postedAt`), run again. Stop at any other ending, or after 6 runs
   (harness error `too many runs`).
4. **Final verification**: check out the task branch (`factory/<ID>-…`, from the home's clone)
   into a temp worktree, link modules for `self`, run the project's build and test commands and
   **all** of the scenario's hidden checks regardless of round. Record pass/fail per check.
5. Write `<out>/<case>/result.json` (B6). Leave the home for inspection.

## B5. Fault injection

The `eval-round` step runs before every `gates` execution: it increments `<out>/<case>/round`
(a text file holding an integer, starting at 0) and writes `<out>/<case>/active.json`, the list of
checks whose round ≤ the new round. It never fails the run; it returns `continue`.

The case's project `commands.build` and `commands.test` end with
`&& node <factory>/node_modules/tsx/dist/cli.mjs <eval>/hidden.ts <kind> <out>/<case>` (absolute,
forward-slash paths).
`hidden.ts` reads `active.json`, runs the active checks of that kind against the current working
directory (its cwd) and exits non-zero with the checks' real output when one fails:

- `test` checks: `node --import <tsx loader> --test <check file>` with env `EVAL_WORKTREE=<cwd>`
  and `EVAL_TSX_LOADER`; the check imports `${process.env.EVAL_WORKTREE}/src/...` (the loader lets
  `self` sources with `.js` specifiers load).
- `build` checks: a generated `tsconfig` in `<out>/<case>/contract/<id>/` that includes the
  contract file and maps `paths` `@worktree/*` to the worktree, compiled with `--noEmit`.

The runner prints the output of each failed check (its last 40 lines), then one line per check:
`HIDDEN-CHECK <id> passed` or `HIDDEN-CHECK <id> FAILED`.

So a fault is a real failing command and its real output; the factory's gate findings carry it
to `implement` unchanged. A check the first attempt already satisfies does not cause a rewind;
the result records it (`organic`/`forced` counts, B6), and the report shows such cases as
"fault not triggered".

The baseline (`prepare` runs the commands on the base commit, FACTORY_SPEC §7.2) runs before any
`eval-round`: `active.json` is empty then, so the baseline passes. `prove` re-runs test commands;
it runs after `gates` in the same round, with the same active checks.

## B6. Case result

```ts
interface CaseResult {
  scenario: string; strategy: 'cold' | 'warm' | 'notes' | 'auto'; cacheTtl: '5m' | '1h';
  fixturePatch: string | null;      // 'self.patch' for self (B2)
  repeat: number;
  startedAt: string; endedAt: string; wallMs: number;
  ending: RunEnding['kind']; endingStep: string; endingReason: string;
  runs: number;                       // task pipeline runs (1 + suspensions resumed)
  planRounds: number; implementAttempts: number;
  rewinds: { from: string; organic: boolean }[];   // organic: not caused by a hidden check
  faultsTriggered: string[]; faultsNotTriggered: string[];
  final: { build: boolean; test: boolean; checks: Record<string, boolean> };
  totals: { costUsd: number; costComplete: boolean; tokensIn: number; tokensOut: number;
            uncachedIn: number; cacheReadIn: number; cacheWriteIn: number; durationMs: number };
  steps: Record<string, {           // summed over all runs of the case
    calls: number; resumed: number; costUsd: number; tokensIn: number; tokensOut: number;
    uncachedIn: number; cacheReadIn: number; cacheWriteIn: number;
    toolCalls: number; readCalls: number; distinctReads: number;
    rereads: number;                // reads of a file already read by an earlier call of the same step
    durationMs: number;
  }>;
  perCall: { step: string; run: number; attempt: number; resumed: boolean; costUsd: number;
             tokensIn: number; tokensOut: number; readCalls: number; rereads: number;
             firstCacheReadIn: number; model: string;
             models: { model: string; uncachedIn: number; cacheReadIn: number; cacheWrite5mIn: number;
                       cacheWrite1hIn: number; tokensOut: number; costUsd: number | null }[] }[];
                                    // models: the call's result modelUsage, for the price fit (B7)
  harnessError?: string;
}
```

Values come from each run's `metrics.json` and, for reads, from the agent transcripts in the run
directories (B8's reader). A rewind is organic when its findings name no hidden check (the hidden
runner prints `HIDDEN-CHECK <id> FAILED` lines; the harness matches them).

## B7. Report

`report <dir>` reads every `result.json` below it and prints, per scenario, one row per strategy:
cases, completed, final checks passed, mean and min–max of cost, tokens in (and the cached
share), tokens out, wall time; mean plan cost per round after the first and implement cost per
attempt after the first (the loop-back calls only: the comparison that matters); mean reads and
re-reads in loop-back calls. Then a short totals section across scenarios per strategy.

**Prices.** Per-model rates (uncached input, cache read, cache write with 1-hour TTL, output;
USD per million tokens) are not hard-coded: `eval/prices.ts` fits them by least squares to the
SDK's own `modelUsage[model].costUSD` and token counts over all calls available (the case's
transcripts, or a home's), and falls back to a small table when a model has fewer than 4 calls.
Measured for `claude-opus-5-5` from production transcripts: cache read 0.20, cache write (1h)
8.00, output 20.00. Every cost the report and `analyze` print is split into these components.

**Expired-cache projection.** A resumed session reloads its full history; when the gap since the
previous call exceeds the prompt cache's 1-hour TTL, that history is written to the cache again
instead of read from it. For every `warm` case the report also shows a projected cost with an
expired cache: for each resumed call, the cache-read input tokens of its first model call are
re-priced at the model's fitted cache-write rate instead of its cache-read rate (Prices,
above). Shown as a separate row `warm (cache expired, projected)`.
This needs the per-call first-model-call cache-read count: `perCall` in B6 gains
`firstCacheReadIn: number` and `model: string`. Markdown
by default, JSON with `--format json`. Missing or failed cases are listed, not dropped silently.

## B8. `analyze`

`analyze --home <dir>` measures re-reading in a real factory home without running anything:
for each task with more than one `plan` call or more than one `implement` call (across its run
directories, `agent-plan.jsonl` / `agent-implement.jsonl`, and the `plan` artifacts' rounds), one
line per call: run, round/attempt, cost, tokens in/out, Read calls, distinct files read, files
also read by the previous call of that step, and the share of the call's input tokens that went
to tool results of re-read files (approximate: the character length of those tool results / 4).
Then totals per step: loop-back calls, their cost, and their mean overlap with the previous call.
The transcript reader is shared with B6.

---

# Build order

1. Part A runner and usage (A2) with tests.
2. Part A sessions record, strategies in `plan`/`implement`, prompts, config, docs (A1, A3–A8).
3. Part B transcript reader and `analyze` (B8), with unit tests on a synthetic transcript.
4. Part B fixtures, scenarios, hidden checks, `eval-round`, harness, report (B1–B7), with unit
   tests for the pure parts (round/active computation, result aggregation, report rendering).

`npm run typecheck` and `npm test` pass after each step.
