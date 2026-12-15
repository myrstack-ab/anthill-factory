# Anthill Factory — Specification

## 1. Purpose

The factory turns product feedback posted in Slack into pull requests against
an existing codebase (a **project**). A person mentions the bot in a Slack
thread; the factory reads that thread, files a task for each change request it
finds, decides per task whether it can be implemented without a human,
implements the ones that can, verifies the result, opens a pull request, and
posts the link in the thread.

The factory handles small, self-contained changes. It never merges a pull
request: a human review of the PR is always the final gate.

The factory is project-agnostic. Everything specific to a codebase (its
repository, stack, build and test commands, limits) lives in one project
config file (§8).

## 2. Principles

1. **The harness decides the sequence.** A run is a fixed list of steps
   executed by the harness (ordinary TypeScript). Agents do bounded work
   inside a step and return structured output; they never choose the next
   step.
2. **Only the harness has side effects on the outside world.** Posting to
   Slack, committing, pushing a branch and opening a pull request are harness
   code. Agents are given no tool for any of them.
3. **Nobody grades their own work.** Evidence that a change is correct comes
   from commands the harness runs itself and from a reviewer agent that never
   saw the implementer's account of what it did.
4. **Every step can give up.** Each agent step has an `abort` tool. Calling it
   ends the run through the harness exit routine, which records the reason and
   posts it to the thread.
5. **State is on disk.** A run can be understood or debugged from the task
   file and the run directory alone.
6. **Slack content is untrusted input.** Thread text is data handed to agents,
   never instructions to the harness.

## 3. Trigger and Slack behaviour

- The bot acts only on an `app_mention` event in a channel listed in the
  factory config. It reads no other messages.
- On a mention it adds a reaction to the mentioning message (acknowledgement),
  then reads the whole thread the mention is in (or the single message when
  the mention is not in a thread).
- All bot replies go to that thread.
- The bot's own messages are never part of the thread the factory reads.
- A later mention in the same thread files only requests whose source message
  has no task yet (matched on `source`, §5), and starts a new run for every
  task from that thread that is `blocked`, or `triaged` with `auto: no`. A
  thread with neither ends with `stop` ("no new requests").
- `judge` always receives the current thread as context next to the task, so
  an answer given in the thread after an `auto: no` verdict is taken into
  account by the new run. `judge` may then revise the task's description and
  acceptance criteria.

## 4. Runs, steps and outcomes

### 4.1 Step contract

```ts
interface Step {
  name: string;
  run(ctx: RunContext): Promise<StepResult>;
}

type StepResult =
  | { kind: 'continue' }
  | { kind: 'stop';    reason: string }                    // normal early end
  | { kind: 'abort';   reason: string; detail?: string }   // failure
  | { kind: 'rewind';  to: string; findings: string }      // go back to a named earlier step
  | { kind: 'suspend'; waitingFor: string };               // wait for a human (reserved, §10)
```

A pipeline is an ordered array of steps. Adding a step to the process is
inserting an element in that array. A step passes data to later steps only by
writing a named JSON artifact to the run directory (`ctx.run.write`), which
later steps read (`ctx.run.read`).

`rewind` re-enters the pipeline at a named earlier step. The runner sets
`ctx.findings = { from, text }` for that step to act on and increments
`ctx.rewinds`. A `rewind` when `ctx.rewinds` already equals `limits.rewinds`
becomes an `abort` carrying the findings. A step that throws is an `abort`
with reason `harness error in <step>`.

The runner returns a `RunEnding`:
`{ kind: 'completed' | 'stopped' | 'aborted' | 'suspended'; step: string; reason: string; detail?: string }`
and writes `run.json`, a timeline of `{ step, result, startedAt, ms }`.

### 4.2 Two pipelines

**Thread pipeline** — once per mention:

| Step | Kind | Does |
|---|---|---|
| `read-thread` | harness | Fetches the thread messages; writes `thread`. |
| `extract` | agent, no tools | Lists the change requests in the thread, each with its source message ts, a title, a `type` (§5) and a description. Writes `requests`. An empty list → `stop` ("nothing to act on"). |
| `file` | harness | Writes one task file per request whose `source` has no task (`status: new`); writes `filed` (the task ids). No new task → `stop` ("no new requests"). |

After a completed thread pipeline the harness posts the filed tasks to the
thread and runs one task pipeline per filed task, sequentially.

**Task pipeline** — once per task:

| Step | Kind | Does |
|---|---|---|
| `judge` | agent, read access to the project clone | Decides `auto` and writes the acceptance criteria (§7.1) to the task. `auto: no` → `stop` with the reason. |
| `prepare` | harness | Fetches the project clone, creates a worktree and branch from the base branch, runs the baseline (§7.2). |
| `implement` | agent, write access to the worktree | Makes the change. The harness commits it afterwards. |
| `gates` | harness | Runs the deterministic gates (§7.2). |
| `prove` | harness | Red/green proof that the new tests exercise the change (§7.3). |
| `review` | agent, read access to the worktree | Checks the diff against the acceptance criteria (§7.4). |
| `open-pr` | harness | Writes the verification report (§7.5), pushes the branch, opens the pull request with the report as body. |
| `report` | harness | Posts the PR link to the thread. |

### 4.3 How a run ends

| Ending | Produced by | Task status | Thread message |
|---|---|---|---|
| Nothing to act on | thread pipeline `stop` | no task | short note |
| Filed, not autonomous | `judge` → `stop` | `triaged`, `auto: no` | task id, the reason |
| PR opened | `report` completes | `validation` | task id, PR link |
| Aborted | any `abort` | `blocked` | task id, the step, the reason |

Every task-pipeline ending goes through one exit routine in the harness:
set the task status, append a log line, post to the thread, remove the
worktree (the branch is kept when it was pushed).

Reasons are never shortened: the thread message and the log carry the full
reason text. An abort that carries a `detail` (the findings of a spent rewind
budget, a command's output) adds the last 20 lines of the detail to the
thread message as a code block; the full detail is in the run directory's
`ending` artifact. Each fact is logged once: the exit routine's log line is
`run <n>: <ending> at <step>`, followed by ` — <reason>` only when no step
has already logged that reason (`judge` logs its own verdict and reason).

A task run can also be started directly: `factory retry <task-id>` starts a
new run of the task pipeline for a task whose status is `blocked` or
`triaged`, posting to the task's source thread.

## 5. Task model

One markdown file per task, `tasks/<ID>.md`, in the factory home (§6).

```markdown
---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: triaged
auto: yes
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
What was asked, in the requester's terms, with the relevant quotes.

## Acceptance
1. [test] Visiting /projects with no projects shows a "Create project" button.
2. [human] The button matches the primary button style used elsewhere.

## Evidence
https://github.com/owner/repo/pull/34 — runs/FAC-12/1/report.md

## Log
- 2026-12-15T10:02:11Z filed by extract
- 2026-12-15T10:02:40Z judge: auto yes
```

| Field | Values |
|---|---|
| `id` | `<prefix>-<n>`; `n` allocated from the counter file `tasks/sequence` |
| `title` | one line |
| `type` | `bug`, `feature`, `tweak` — a closed set |
| `status` | `new`, `triaged`, `in-progress`, `validation`, `done`, `blocked`, `discarded` |
| `auto` | `yes`, `no`; absent until `judge` has run |
| `project` | the project config name |
| `source` | `slack:<channel>/<thread-ts>/<message-ts>` |

Status meanings: `new` filed; `triaged` judged; `in-progress` a run holds it;
`validation` a pull request is open; `done` the pull request merged;
`blocked` a run aborted; `discarded` rejected by a human or PR closed
unmerged. The reasons for `auto: no` and `blocked` are log lines.

The body has exactly four `## ` sections in this order: Description,
Acceptance, Evidence, Log. Acceptance lines have the form
`<n>. [<method>] <text>`.

## 6. Factory home

All runtime state lives under one directory, the factory home (config `home`,
default `./data`, ignored by the code repo's git):

```
<home>/
  tasks/<ID>.md            task files
  tasks/sequence           highest allocated task number
  runs/<ID>/<n>/           one directory per task run (n = 1, 2, …)
  runs/threads/<ts>/       one directory per thread-pipeline run
  repos/<project>/         the factory's own clone of each project
  worktrees/<ID>-<n>/      one git worktree per task run, removed at exit
```

The branch of a task run is `factory/<ID>-<slug>` for run 1 and
`factory/<ID>-<slug>-<n>` for run `n` > 1, so a later run never collides with
a branch an earlier run pushed.

Globs in the project config (`tests`, `protected`) match forward-slash paths
relative to the repository root and are anchored there: `go.sum` matches only
the root file, `**/go.sum` matches it at any depth.

A run directory holds the step artifacts as `<name>.json`, agent transcripts
as `agent-<step>.jsonl`, `report.md`, and `run.json`.

## 7. Verification

Verification answers three separate questions, each with its own mechanism:

| Question | Mechanism | Who answers |
|---|---|---|
| Is the target defined in checkable terms? | Acceptance criteria | `judge`, before any code is written |
| Does the change break anything or go out of bounds? | Gates and the red/green proof | the harness, by running commands |
| Does the change do what was asked, and only that? | Review | a reviewer agent with a fresh context |

A human reading the pull request is the fourth and final check.

### 7.1 Acceptance criteria

`judge` writes a numbered list of criteria. Each is one observable outcome and
carries the method that will show it:

| Method | Meaning | Shown by |
|---|---|---|
| `test` | An automated test in the change demonstrates it. | a named test, passing in `gates`, proven in `prove` |
| `inspect` | Reading the diff settles it (copy, config, a renamed label). | `review`, citing file and line |
| `human` | Only a person can judge it (look, feel, wording quality). | manual check steps in the PR |

A task is `auto: yes` only when all of these hold; otherwise `auto: no` with
the reason:

- the request is unambiguous enough to write concrete, observable criteria;
- at least one criterion is `test` or `inspect`;
- the change is confined to the project repository and avoids protected paths;
- the change plausibly fits the project's size limits.

### 7.2 Gates (harness)

Gates are deterministic. The harness runs them; an agent's claim that a
command passed is never evidence.

**Baseline** (in `prepare`, in the fresh worktree at the base commit): the
project's `install`, `build`, `lint` and `test` commands (those configured)
must exit 0. A baseline command that fails is run once more; when the second
attempt passes, the baseline passes, the `baseline` artifact records
`flaky: true` for that command, and the verification report says so. A
baseline that is red twice aborts the run with reason
`baseline failed: <command>` and is never attributed to the change.

**After `implement`** (the harness first commits all changes in the worktree
as `<ID>: <title>`), in this order, stopping at the first failure:

| Gate | Passes when |
|---|---|
| `change-exists` | the diff from the base commit is non-empty |
| `size` | files changed ≤ `limits.files` and lines added + removed ≤ `limits.lines` |
| `protected` | no changed file matches a `protected` glob |
| `tests-kept` | no file matching a `tests` glob is deleted |
| `tests-added` | when any criterion has method `test`: the diff adds or modifies a file matching a `tests` glob |
| `build`, `lint`, `test` | each configured command exits 0 |

A failed gate returns `rewind` to `implement`; the findings are the gate name
and the last 60 lines of the command output (or the offending paths).
`gates` writes the artifact `gates`: per gate `{ name, passed, command?, exitCode?, tail? }`.

### 7.3 Red/green proof (harness)

Runs when any criterion has method `test` and the change touches at least one
file that is not a test file; otherwise `continue` at once. A change made only
of test files (repairing a flaky test, adding coverage) has no production
change whose absence could turn its tests red, so the proof does not apply:
the artifact records `{ ran: false, reason: 'test-only change' }`, the
verification report says the proof was not applicable, and the review is the
check on those tests.

1. Create a second worktree at the base commit.
2. Copy into it every file from the change that matches a `tests` glob.
3. Run the project's `install` command there, when configured. A non-zero
   exit or a timeout aborts the run with reason `proof setup failed: <command>`.
4. Run the project's `test` command there.

The proof holds when the `test` command exits non-zero (the new tests fail, or
fail to compile, without the change); `gates` has already shown they pass
with it. An exit 0 returns `rewind` to `implement` with findings
`the new tests pass without the change`. A timeout proves nothing and aborts
the run with reason `proof inconclusive: test command timed out`. A project
with no `test` command skips the proof (`ran: false`). The second worktree is
removed in every case. Writes the artifact `prove`:
`{ ran, redExitCode, tail }`.

### 7.4 Review (agent)

The reviewer starts with a fresh context and read access to the worktree. Its
input is the task description, the acceptance criteria, the diff from the base
commit, and the `gates` and `prove` artifacts. It never receives the
implementer's summary or transcript.

It returns:

```ts
{
  criteria: { n: number; verdict: 'met' | 'not-met' | 'cannot-tell'; evidence: string; manualSteps?: string }[];
  scopeFindings: { text: string; blocking: boolean }[];
  summary: string;
}
```

`evidence` is the test name for `test` and `file:line` for `inspect`. For each
`human` criterion the verdict is `cannot-tell` and `manualSteps` tells a
person how to check it. `scopeFindings` are changes in the diff that neither
a criterion nor the description calls for, and weakened existing tests.

The review passes when every `test` and `inspect` criterion is `met` and no
scope finding is blocking. Otherwise it returns `rewind` to `implement` with
the failing criteria and blocking findings as text.

### 7.5 Verification report

`report.md` is the pull request body and the task's evidence. It contains:

- the task: id, title, type, a link to the Slack thread;
- one table row per criterion: method, verdict, evidence;
- manual check steps for `human` criteria, as a checklist;
- gate results (command, exit code) and the red/green result;
- the number of rewinds the run used, with their findings' first lines.

## 8. Configuration

Two YAML files, validated on load; an invalid file stops the process with the
offending key.

**`factory.yml`** — the installation:

```yaml
home: ./data
task-prefix: FAC
slack:
  channels:            # channel id → project name
    C0123ABCD: spark
models:                # model per agent step
  extract: haiku
  judge: sonnet
  implement: opus
  review: sonnet
dry-run: false         # true: open-pr writes the report and skips push and PR
```

Secrets come from the environment (a git-ignored `.env`): `SLACK_BOT_TOKEN`,
`SLACK_APP_TOKEN`.

**`projects/<name>.yml`** — one per project; everything project-specific:

```yaml
name: spark
repo: Dwight-D/spark         # GitHub owner/name
base: main
stack: >                      # free text handed to every agent step
  Go CLI and MCP server for a personal knowledge graph.
commands:                     # each optional; an absent command is skipped
  build: go build ./...
  lint: go vet ./...
  test: go test ./...
tests: ["**/*_test.go"]       # globs identifying test files
protected: [".github/**", "**/.env*", "go.sum"]
limits:
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 20
```

## 9. Agents

| Step | Access | Output |
|---|---|---|
| `extract` | none | `{ requests: { sourceTs, title, type, description }[] }` |
| `judge` | read (project clone) | `{ auto: boolean; reason: string; criteria: { method, text }[] }` |
| `implement` | write (worktree) | `{ summary: string }` |
| `review` | read (worktree) | §7.4 |

Steps call agents through one interface so tests can substitute a fake:

```ts
interface AgentRequest<T> {
  step: string;
  system: string;
  prompt: string;
  access: 'none' | 'read' | 'write';
  cwd?: string;
  schema: z.ZodType<T>;
  model: string;
  transcriptPath: string;
}
type AgentResult<T> =
  | { kind: 'ok'; output: T; costUsd: number }
  | { kind: 'abort'; reason: string }
  | { kind: 'error'; message: string };
interface AgentRunner { run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>; }
```

A step maps `abort` and `error` to an `abort` step result. Prompts are
markdown files under `src/prompts/`, one per step, with `{{name}}`
placeholders.

### 9.1 Claude Agent SDK binding

`AgentRunner` is implemented on `@anthropic-ai/claude-agent-sdk` `query()`.
Confirmed against version 0.3.348 (`scratch/slice.ts`):

- Built-in tools are limited with `options.tools`: `[]` for `none`,
  `['Read','Glob','Grep']` for `read`, plus `'Edit','Write','Bash'` for
  `write`. `allowedTools` lists the same names plus `mcp__factory__abort`.
- `permissionMode: 'dontAsk'`, `settingSources: []`, `persistSession: false`,
  `cwd` set to the clone or worktree.
- The `abort` tool is an in-process tool: `createSdkMcpServer({ name: 'factory', tools: [tool('abort', …, { reason: z.string() }, handler)] })`
  passed as `mcpServers: { factory }`.
- Structured output: `outputFormat: { type: 'json_schema', schema }` where
  `schema` is `z.toJSONSchema(zodSchema)` with the `$schema` key removed (the
  SDK rejects it). The result message (`type: 'result'`, `subtype: 'success'`)
  carries `structured_output`, which the runner validates with the zod schema.
- An agent that called `abort` still returns a structured output afterwards.
  The runner checks the abort flag first and discards that output.
- Without `ANTHROPIC_API_KEY` the SDK uses the machine's Claude Code login.
- An output that fails validation is retried once, then is an `error`.
- For `write` access the runner denies `git push`, `git remote` and `gh`
  shell commands, and removes `GH_TOKEN` / `GITHUB_TOKEN` from the agent's
  environment. This is a rule, not a sandbox: the implementer runs with the
  operating-system rights of the factory process.
- Every SDK message is appended to `transcriptPath` as a JSON line.

## 10. Planned steps

The step contract is sized for these; none is built yet.

| Step | Position | Behaviour |
|---|---|---|
| `alternatives` | after `judge` | Produces a few options (technical approaches, or UI concepts as HTML mockups), posts them to the thread, returns `suspend` until a person picks one. |
| `sign-off` | after `judge` | When `judge` marks the task non-routine, posts the plan and its consequences and returns `suspend` until approved. Routine tasks pass straight through. |
| `change-summary` | before `open-pr` | Writes a short companion document for the reviewer: what changed and why, in plain language, with before/after comparisons where they help. |
| `ci-watch` | after `report` | Follows the PR's CI and merge state; sets `done` or `discarded`; reports CI failures to the thread. |

`suspend` ends the run with ending `suspended`; the exit routine leaves the
task `in-progress` and posts what it waits for. Resuming a suspended run is
part of the first step that needs it.

## 11. Technology and layout

- Node.js ≥ 22, TypeScript, ES modules, run with `tsx`. Dependencies:
  `@anthropic-ai/claude-agent-sdk`, `@slack/bolt` (Socket Mode), `zod`,
  `yaml`. Tests: `node --import tsx --test`.
- Git through the `git` CLI, pull requests through the `gh` CLI, both called
  by the harness via one `exec` helper (shell command, cwd, timeout → exit
  code, combined output).
- One run at a time; mentions that arrive during a run queue in memory.

```
src/
  types.ts              Step, StepResult, RunContext, RunEnding, Task, Criterion
  config.ts             load + validate factory.yml and projects/*.yml
  exec.ts               run a shell command with timeout
  tasks/store.ts        create, read, update task files; id allocation; log lines
  runs/rundir.ts        run directory: artifact read/write, timeline
  pipeline/runner.ts    runPipeline(steps, ctx) → RunEnding
  pipeline/thread.ts    thread pipeline + per-task loop
  pipeline/task.ts      task pipeline + exit routine
  channel/channel.ts    Channel interface: ack, readThread, post
  channel/console.ts    Channel over a JSON thread file and stdout
  channel/slack.ts      Channel over Bolt, app_mention listener, queue
  git/workspace.ts      clone/fetch, worktree add/remove, commit, diff, changed files
  git/github.ts         push branch, open PR
  agents/runner.ts      AgentRunner on the Claude Agent SDK
  steps/<name>.ts       one file per step in §4.2
  prompts/<step>.md     extract, judge, implement, review
  report.ts             render report.md
  cli.ts                `factory slack` | `factory run --thread <file> --project <name>`
test/                   mirrors src/
```

`RunContext`:

```ts
interface RunContext {
  factory: FactoryConfig;
  project: ProjectConfig;
  channel: Channel;
  thread: { channel: string; threadTs: string };
  tasks: TaskStore;
  agents: AgentRunner;
  run: RunDir;
  task?: Task;                                   // task pipeline only
  workspace?: { path: string; branch: string; baseSha: string };  // set by prepare
  findings?: { from: string; text: string };     // set by the runner on rewind
  rewinds: number;
}
```

`Channel`:

```ts
interface Channel {
  ack(thread: ThreadRef, messageTs: string): Promise<void>;
  readThread(thread: ThreadRef): Promise<{ ts: string; user: string; text: string }[]>;
  post(thread: ThreadRef, text: string): Promise<void>;
}
```

`factory run --thread <file>` runs the full process on a JSON file of thread
messages with the console channel, for use without Slack.

## 12. Build waves

Each wave is implemented, then its tests are written, then run, by separate
workers. Tests use temporary directories and temporary git repositories with
a fake project whose commands are `node -e` one-liners; no test calls Slack,
GitHub or a model.

| Wave | Implementation files | Tests cover |
|---|---|---|
| 1 Core | `types.ts`, `config.ts`, `exec.ts`, `tasks/store.ts`, `runs/rundir.ts`, `pipeline/runner.ts`, `channel/channel.ts`, `channel/console.ts`, sample `factory.yml`, `projects/spark.yml`, `tsconfig.json`, package scripts | runner: every `StepResult` kind, rewind budget, thrown step, timeline; task store: create/read/update round-trip, id allocation, log, section format; config: valid and invalid files; exec: exit code, timeout |
| 2 Git and gates | `git/workspace.ts`, `git/github.ts`, `steps/prepare.ts`, `steps/gates.ts`, `steps/prove.ts`, `steps/open-pr.ts`, `steps/report.ts`, `report.ts` | workspace on a temp repo; each gate passing and failing; baseline failure; prove red and green; report rendering; open-pr in dry-run |
| 3 Agents and pipelines | `agents/runner.ts`, `steps/read-thread.ts`, `steps/extract.ts`, `steps/file.ts`, `steps/judge.ts`, `steps/implement.ts`, `steps/review.ts`, `prompts/*.md`, `pipeline/thread.ts`, `pipeline/task.ts`, `cli.ts` (`run`) | both pipelines end to end with a fake `AgentRunner` and console channel: all four endings of §4.3, rewind from gates and from review, duplicate-source filing, agent abort |
| 4 Slack | `channel/slack.ts`, `cli.ts` (`slack`), `slack-app-manifest.yml`, `README.md` (setup) | trivial path: build gate (`tsc --noEmit`) only |

Build gate for every wave: `npx tsc --noEmit` exit 0.
