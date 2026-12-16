# Anthill Factory — Route, sketches and sign-off Specification

> The maintained contract for the route, sketches and sign-off is [FACTORY_SPEC.md](FACTORY_SPEC.md) §4.5, §5 and §6; this document records the design as it was specified.

A task's **route** is the set of optional steps it goes through, decided once
per task from the nature of the change. This document specifies the route, the
two optional steps it controls — `sketch` (mock-ups posted to the thread as
pictures) and `sign-off` (a person approves in the thread before the build
starts) — the task **work directory** that carries their results to later
steps and later runs, and how a run that waits for a person resumes.

The rest of the factory is in [FACTORY_SPEC.md](FACTORY_SPEC.md); section
references `§n` without a file name are to this document, `F§n` to
FACTORY_SPEC.md. The vocabulary (plan field, slot, attachment, work directory)
is shared with Anthill's task loop (`anthill-claude/docs/specs/spec-item-plan.md`,
`spec-task-loop.md` §2), so the two models can converge.

## 1. The task pipeline with a route

| # | Step | Kind | Runs when |
|---|---|---|---|
| 1 | `judge` | agent, read clone | always; decides `auto`, criteria and the plan fields (§2) |
| 2 | `sketch` | agent, writes the work directory, reads the clone | `sketch` is `single` or `options` and the current round has no sketches (§4) |
| 3 | `sign-off` | harness + agent, no tools | `signoff: yes` and the `signoff` slot is empty (§5) |
| 4 | `prepare` | harness | always |
| 5 | `implement` | agent, write worktree | always; also reads the work directory (§6) |
| 6 | `gates` | harness | always |
| 7 | `prove` | harness | per F§7.3 |
| 8 | `review` | agent, read worktree | always; also reads the work directory (§6) |
| 9 | `open-pr` | harness | always |
| 10 | `report` | harness | always |

A step that does not apply returns `continue` at once and writes nothing.
`taskSteps()` returns this array; the route never reorders it.

## 2. Plan fields

Two task frontmatter fields hold the route:

| Field | Values | Meaning |
|---|---|---|
| `sketch` | `none`, `single`, `options` | `single`: one mock-up, a go/no-go answer. `options`: 2–4 numbered mock-ups, the answer picks one. `none`: no mock-up. |
| `signoff` | `yes`, `no` | `yes`: the run waits at `sign-off` for a person's approval before `prepare`. |

- A plan field that holds a value is **decided**; the factory obeys it. An
  absent field is **undecided**; `judge` decides it and writes it to the task.
  `judge` never changes a decided field, so a person may set either field in
  the task file before a run and it stands.
- `sketch` other than `none` forces `signoff: yes` (the harness sets it;
  mock-ups are always signed off).
- `judge` decides:
  - `sketch: options` — the change alters what a user sees or does (UI, UX,
    visible copy, a CLI's output, an API's shape) and the request leaves the
    design open;
  - `sketch: single` — such a change whose design the request settles;
  - `sketch: none` — every other change;
  - `signoff: yes` — additionally for a non-routine change: a new feature, a
    change to data or behaviour that is hard to undo, or a request whose
    intent the description had to interpret.
- The plan fields are absent until `judge` has run, like `auto`.

The task file gains a `## Plan` section between Description and Acceptance:
dated entries, one per `judge` run that decided a field, each giving the
decided values and the reason in one or two sentences.

```markdown
---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: waiting
auto: yes
sketch: options
signoff: yes
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
…

## Plan
- 2026-12-16 sketch: options, signoff: yes — visible UI change; the request does not say how the empty state should look.

## Acceptance
…
```

`judge`'s output schema gains
`plan: { sketch: 'none' | 'single' | 'options'; signoff: boolean; reason: string }`.
The harness writes only the undecided fields, then applies the
`sketch ⇒ signoff` rule, and appends the Plan entry when it wrote a field.

## 3. Work directory, slots and attachments

Each task has a work directory `<home>/work/<ID>/` (created on first write,
never deleted by a status change). Unlike a run directory (F§6), it persists
across runs: it carries what one run produced to later steps and later runs.

A **slot** is a named result in the work directory: the file `<slot>.md`. A
slot is **filled** when that file exists and is non-empty, or when an
**attachment** fills it: a pointer file `<slot>.attach` holding one line, the
path of an existing document (absolute, or relative to the factory home). A
slot must not have both. Consumers never read `.attach` files themselves; they
read a slot through the work-directory module:

```ts
interface WorkDir {
  path: string;                                  // <home>/work/<ID>
  filled(slot: SlotName): Promise<boolean>;
  read(slot: SlotName): Promise<string | undefined>;   // the slot file or the attached document
  location(slot: SlotName): Promise<string | undefined>; // path of the file a consumer should read
  write(slot: SlotName, text: string): Promise<void>;  // refuses an attached slot
  attach(slot: SlotName, target: string): Promise<void>; // refuses a slot that has its own file
}
type SlotName = 'context' | 'sketches' | 'signoff';
```

| Slot | Producer | Consumers | Attachable |
|---|---|---|---|
| `context` | reserved (a later context-gathering step); a person by attachment | `sketch`, `implement`, `review` | yes |
| `sketches` | `sketch` | `sign-off`, `implement`, `review` | no |
| `signoff` | `sign-off` | `implement`, `review`, `open-pr` | no |

`factory attach <ID> <slot> <path>` attaches a document to an attachable
slot. Every agent step that consumes a filled slot gets its content (or, for
files beside it, its path) in a data block of its prompt.

Next to the slots the work directory holds `sketches/round-<k>/` (§4) and
`suspended.json` (§7), which are not slots.

## 4. `sketch`

Runs when `sketch` is `single` or `options`, and either `sketches` is empty or
the run carries findings from `sign-off` (a revision round, §5).

The agent gets: the task (description, plan, criteria), the project's `stack`,
the filled `context` slot, the previous round's `sketches` slot and the
person's feedback (the findings) on a revision round, and read access to the
project clone so mock-ups match the project's existing look (styles,
components, copy).

It writes into `<home>/work/<ID>/sketches/round-<k>/` (`k` = 1, 2, …) one file
per option, `1.<ext>`, `2.<ext>`, …, choosing the format per option:

| Format | When | Posted as |
|---|---|---|
| `html` | anything a browser shows; the default for web UI | rendered to PNG (§8) |
| `svg` | diagrams, layouts, flows | rendered to PNG (§8) |
| `md` | text-shaped results: CLI output, API shapes, messages, copy | text in the thread message |

An `html` or `svg` file is self-contained: inline CSS, inline or data-URI
images, no network requests (the renderer blocks them). `single` produces one
option; `options` produces 2–4.

Output schema:
`{ options: { n: number; file: string; title: string; summary: string; viewport?: { width: number; height: number } }[] }`.
The harness checks every file exists inside the round directory and the count
matches the plan field (a mismatch is a schema-retry, then an abort), renders
each `html`/`svg` file to `<n>.png`, and writes the `sketches` slot: the round
number and, per option, number, title, summary, source file and picture path.

The agent may call an in-process tool `preview(file)` that renders a file of
the round directory and returns the picture, so it can look at its own
mock-up before finishing.

Access: tools `Read`, `Glob`, `Grep`, `Write`, `Edit` (no `Bash`), `cwd` the
round directory, the project clone as an extra read root (§9).

## 5. `sign-off`

A general-purpose wait for a person's approval in the task's thread. Its
subject is the newest sketch round when `sketches` is filled, otherwise the
plan (description, plan entry, criteria).

**First entry** (no `suspended.json` for this step): posts the subject to the
thread and returns `suspend`.

- Sketches: one message with the pictures attached (§8) and the `md` options
  inline, each numbered with its title and summary.
- Plan: one message with the description, the plan reason and the numbered
  criteria.
- Every subject message pings the requester (the author of the task's source
  message, `<@user>`) and ends with how to answer: for `single` and plan
  subjects, "mention me with *go*, *no-go*, or what to change"; for
  `options`, "mention me with the option number, *no-go*, or what to change".
  Anyone in the thread may answer.

**Resume** (a run started at this step, §7): reads the thread messages posted
after the subject message, by anyone but the bot, and has an agent (no tools)
classify them:
`{ decision: 'approve' | 'revise' | 'reject' | 'none'; option?: number; feedback?: string; by?: string; quote?: string }`.

| Decision | Step does |
|---|---|
| `approve` | writes the `signoff` slot (subject, round, chosen option, who, when, the quoted message); for sketches appends the criterion `[human] The result matches the approved sketch, option <n> (round <k>)`; logs; `continue` |
| `revise` | sketches: `rewind` to `sketch` with the feedback as findings. Plan subject: `stop` with the feedback as reason (status `triaged`, `auto: no`; a later mention re-runs `judge` with the thread, F§3) |
| `reject` | `stop` with the quote as reason; the task becomes `discarded` |
| `none` | posts a one-line reminder of how to answer; `suspend` again |

`approve` of `options` without a number, or with a number that does not exist,
is `none` with the reminder naming the valid numbers. A new round beyond
`limits.sketch-rounds` (project config, default 3) aborts with reason
`no sign-off after <n> sketch rounds`.

## 6. References for the build

`implement` and `review` receive, when filled, the `context` slot, the
`signoff` slot, and the chosen option's source file and picture path, with the
work directory as an extra read root (§9). The implement prompt states that
the approved option is the design to build. `open-pr` adds the sign-off (who,
when, option, a link to the Slack message) to the verification report.

## 7. Suspend and resume

- `suspend` is allowed only before `prepare`: no worktree outlives a run. A
  `suspend` from a later step is an abort `suspend after prepare`.
- On `suspend` the harness writes `<work>/suspended.json`:
  `{ step, waitingFor, postedAt, round? }` (`postedAt` = the subject message's
  Slack ts), and the exit routine sets status **`waiting`** and posts nothing
  (the step already posted).
- Status `waiting` joins the task statuses: a run is suspended at a step,
  waiting for a person.
- A mention in the thread re-runs every task of the thread with status
  `waiting`, alongside the `blocked` and `auto: no` ones (F§3). Such a run
  **starts at the suspended step**: `runPipeline(steps, ctx, { startAt })`
  skips the steps before it; their results are on the task and in the work
  directory. The harness deletes `suspended.json` when the step returns
  anything but `suspend`.
- `factory retry <ID>` on a `waiting` task does the same.
- A step's `stop` may carry `status: 'discarded'`; the exit routine sets it
  instead of `triaged`.

## 8. Pictures in the thread

**Renderer** (`src/render/render.ts`): `renderToPng(file, out, viewport?)`
opens the file in headless Chromium through `playwright` (default viewport
1280×800, full-page screenshot), with every non-`file:` request aborted, and
writes the PNG. One browser per call. A render that fails or exceeds 30 s
aborts the step with the file name. Setup: `npx playwright install chromium`;
on Linux and WSL additionally `sudo npx playwright install-deps chromium`
once per machine.

**Channel** gains `postFiles(thread, text, files: { path: string; title: string }[]): Promise<{ ts: string }>`,
and `post` returns `{ ts }`. Slack: `client.files.uploadV2({ channel_id,
thread_ts, initial_comment: text, file_uploads })` — requires the bot scope
`files:write` (manifest + reinstall). Console channel: prints the text and the
file paths.

## 9. Agent access additions

`AgentRequest` gains:

- `access: 'files'` — tools `Read`, `Glob`, `Grep`, `Write`, `Edit` inside
  `cwd`, no `Bash`;
- `readRoots?: string[]` — extra directories file-reading tools may reach;
  the guard hook allows `Read`/`Glob`/`Grep` paths inside `cwd` or any read
  root, and write tools only inside `cwd`;
- `tools?: SdkTool[]` — extra in-process tools (the `preview` tool of §4).

## 10. Configuration

`factory.yml` `models` gains `sketch` and `sign-off`. A project config's
`limits` gains `sketch-rounds` (default 3).

## 11. Build waves

Each wave is three workers in order — implement, write-tests, run-tests — in
the one `anthill-factory` checkout. Build gate: `npm run typecheck`. Tests:
`npm test` (node test runner, fakes for channel and agents; a render test
skips when Chromium is not installed).

| Wave | Implementation | Tests cover |
|---|---|---|
| 1 Foundation | task model: `waiting` status, plan fields, `## Plan` section (`src/tasks/store.ts`, `src/types.ts`); work directory and slots (`src/work/workdir.ts`), `factory attach` (`src/cli.ts`); runner `startAt`, `suspend` before `prepare` only, `suspended.json`, exit routine `waiting` + `stop` status (`src/pipeline/runner.ts`, `task.ts`); thread re-run of `waiting` tasks and `retry` (`thread.ts`, `steps/file.ts`, `retry.ts`); config `sketch-rounds`, models | task round-trip with plan fields; slot fill/attach rules; resume starts at the step; re-run selection |
| 2 Pictures and access | renderer (`src/render/render.ts`, `playwright` dependency); `Channel.postFiles`, `post` returns ts (slack, console); agent `files` access, `readRoots`, extra tools in the guard and runner (`src/agents/runner.ts`); manifest `files:write`; README setup | render of html and svg, network blocked; guard path rules; console postFiles |
| 3 Steps | `judge` plan output and field rules (`steps/judge.ts`, `prompts/judge.md`); `sketch` step + prompt + `preview` tool; `sign-off` step + prompt; references in `implement`/`review` prompts; sign-off in the report (`src/report.ts`); `taskSteps()` order; fold this document into FACTORY_SPEC §4/§5/§10 | plan decided/undecided; sketch count check and slot; sign-off each decision, rounds limit, reminder; end-to-end fake run: sketch → suspend → mention → approve → PR |
