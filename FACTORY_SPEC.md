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
   step. `judge` only picks one of the configured flows (§4.2); the harness
   runs the steps that flow lists. One exception: the `controller` agent (§4.2)
   passes on how a person wants a filed task run: the start step and, past
   `judge`, the decision `judge` would have made. The harness validates both
   and starts the run.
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
   never instructions to the harness. A run order (§4.2) does direct the agents'
   work on its task, but never their job, output format or tools, the protected
   paths or the rules on tests.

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
  task from that thread that is `blocked` or `waiting`, or `triaged` with
  `auto: no`. A `waiting` task's run starts at the step it is suspended at
  (§4.1). A thread with neither ends with `stop` ("no new requests").
  A mention that answers an existing task (a sign-off answer, a reply to an
  `auto: no` question) files nothing: `extract` sees the thread's tasks and
  does not list answers to them as requests; the answer reaches the task
  through its re-run.
- Every mention is classified first by the `router` (§4.2). A **Controller**
  request (implement, run, retry, resume, force or change a task that is already
  filed) files nothing and does not re-run the thread's other tasks; it goes to
  the `controller` agent, and the harness starts the runs it records (§4.2). The
  task may be named by key, e.g. `FAC-12`, from any thread of the channel, or
  be one of the thread's own ("force it").
- When the `controller` needs an answer it asks in the thread and starts
  nothing. A later mention in that thread that the router takes as the answer
  goes back to it; a mention classified as anything else drops the question.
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
  | { kind: 'stop';    reason: string; status?: 'discarded' } // normal early end
  | { kind: 'abort';   reason: string; detail?: string }   // failure
  | { kind: 'rewind';  to: string; findings: string; budget?: false }      // go back to a named earlier step
  | { kind: 'suspend'; waitingFor: string; postedAt?: string; round?: number }; // wait for a person
```

A pipeline is an ordered array of steps. Adding a step to the process is
inserting an element in that array. A step passes data to later steps only by
writing a named JSON artifact to the run directory (`ctx.run.write`), which
later steps read (`ctx.run.read`).

`rewind` re-enters the pipeline at a named earlier step. The runner sets
`ctx.findings = { from, text }` for that step to act on and increments
`ctx.rewinds`. A `rewind` when `ctx.rewinds` already equals `limits.rewinds`
becomes an `abort` carrying the findings. A rewind with `budget: false` (a
revision a person asked for at a sign-off gate, §4.5) neither counts against
nor is stopped by `limits.rewinds`; `limits.revision-rounds` bounds it. A step that throws is an `abort`
with reason `harness error in <step>`.

`suspend` ends a run that waits for a person. It is allowed only before the
step `prepare`: a `suspend` from `prepare` or a later step becomes an `abort`
with reason `suspend after prepare`, so no worktree outlives a run. On a
`suspend` in a task run the runner writes `<home>/work/<ID>/suspended.json`:
`{ step, waitingFor, postedAt?, round? }` (`postedAt` is the Slack ts of the
message the step posted and waits for answers to). A run of a `waiting` task
starts at that step: `runPipeline(steps, ctx, { startAt })` skips the steps
before it, whose results are on the task and in the work directory (§6). The
runner deletes `suspended.json` when the suspended step returns anything but
`suspend`. A `startAt` that names no step ends the run as an abort with reason
`unknown start step: <name>`.

The runner returns a `RunEnding`:
`{ kind: 'completed' | 'stopped' | 'aborted' | 'suspended'; step: string; reason: string; detail?: string; status?: 'discarded' }`
and writes `run.json`, a timeline of `{ step, result, startedAt, ms }`.

### 4.2 Two pipelines

**The router.** The thread pipeline's step `router` runs right after `read-thread`. One agent call
(model `models.router`, default `haiku`, access `none`) classifies the request as exactly one of
three types, and the thread pipeline runs only that type's sequence (`SEQUENCES` in `src/types.ts`;
`runPipeline` option `includes`; a step no sequence lists runs in all). The agent sees the thread, the
thread's existing tasks, the ts of the mentioning message, the open question of the `controller` in
this thread (below), and for each task key the mentioning message names whether it is a filed task of
the project, with its title, status, `auto`, how its last run ended and whether it was filed from this
thread:

| Type | Thread steps | Then |
|---|---|---|
| `change` | read-thread, router, extract, file | the task pipeline below, unchanged: `judge` still picks one-shot or solution |
| `question` | read-thread, router, investigate | nothing: no `extract`, no `judge`, no task file, no task run |
| `controller` | read-thread, router, controller | the runs the `controller` agent recorded, each from its start step (below); none when it asks a question |

`question` is only for a request that wants information the project's files could answer;
`controller` is for operating a filed task, whatever the wording: "implement FAC-6", "one-shot FAC-7",
"force it", or an answer to the open question. Sign-off answers, feedback in a task's own thread and
requests for different work that only refer to a task are `change`, and so is everything else (a change
request, a mix of a question and a change, chatter, any other doubt). In doubt between `controller` and
`change` for a named filed task the router picks `controller`, which can ask, while `change` would file
the task again.

The **candidate tasks** of a `controller` request are the keys in the triggering message (the one whose
ts is the mention's, else the thread's last), the keys elsewhere in the thread, the keys of the open
question, and the tasks filed from the thread. Keys are `<task-prefix>-<n>`, case-insensitive.

A question is answered by the `investigate` step below, which takes the mentioning
message verbatim (with the thread) as its question and posts the answer with its sources and no
`<ID>:` prefix. An output outside the three types, an agent abort or an agent error falls back to
`controller` when the triggering message names a filed task of another thread or the thread has an
open question, else to `change` (a deliberate exception to "an agent abort ends the run"); `controller` with no candidate task also
becomes `change`. The `router` artifact records `{ type, reason, fallback, costUsd }`. An empty thread
is a `change` with no agent call. A completed
question run posts nothing else, and a later question does not re-run the thread's blocked, waiting
or `auto: no` tasks. The task flow `investigate` below stays for questions mixed with a change and
for questions the router sent down the change path.

**Flows.** A flow is a named, ordered list of step names (`FLOWS` in
`src/types.ts`). `judge` picks the flow of a task (`flow: one-shot` or
`flow: solution` or `flow: investigate` in the task file, §5); the task pipeline runs only the steps
the task's flow lists (`runPipeline` option `includes`, checked before each
step; a skipped step has no timeline or metrics entry). A task with no flow
runs every step. A step that no flow lists (one a test inserts) runs in every flow.

| Flow | Steps | Size limits |
|---|---|---|
| `one-shot` | judge, prepare, implement, gates, prove, review, open-pr, report | the project's `limits` |
| `solution` | judge, plan, plan-sign-off, sketch, sketch-sign-off, prepare, implement, gates, prove, review, open-pr, report | at least 50 files and 5000 lines |
| `investigate` | judge, investigate | none (no change is made) |

`one-shot` is for very straightforward changes with no product ambiguity.
`solution` is for significant new abstractions, core infrastructure (database,
webserver, application lifecycle), new dependencies, significant UX research
or design, product ambiguity, or matters of taste a human should weigh in on.
A one-shot answer becomes `solution` when mock-ups or a sign-off are due.
A flow set in the task file stands.

`investigate` is for a request that expects only information back, with no action
and no code change: "How big is the button and when does the user see it?" is an
investigation; "Can we make the button bigger?" is a change request. A request that
asks for information and a change is a change request. `extract` lists a question
about the project that its files could answer as a request (`type: tweak`; questions
about the factory or a task's progress, and questions people ask each other, are
not). For `investigate`, `judge` answers `auto: true` when the question is
understandable, with no criteria; the harness's check that an `auto: true` has a
`test` or `inspect` criterion (§7.1) does not apply to it. The `investigate` step
(last in `taskSteps()`, run only by this flow) clones the project at `origin/<base>`
and asks an agent (model `models.investigate`, access `read`: `Read`, `Glob`, `Grep`)
for `{ answer, sources }`. The agent answers only from facts observed in the
repository's source, docs, config or other files: no internet research, no
speculation or theorizing; it says when the files do not hold the answer. The step
writes the artifact `investigate` and posts `<ID>: <answer>` and `Sources: <path:line>, …`
to the thread (without the `<ID>: ` prefix when a `question` run has no task); an empty answer aborts. No branch, commit or pull request is made,
and the run ends with status `done` and the log line `<run>: question answered`
(also in dry-run).

**Thread pipeline** — once per mention:

| Step | Kind | Does |
|---|---|---|
| `read-thread` | harness | Fetches the thread messages; writes `thread`. |
| `router` | agent, no tools | Classifies the request as `change`, `question` or `controller` (above). Sets `ctx.requestType`; writes `router`. |
| `extract` | agent, no tools | Lists the requests in the thread (change requests, and questions about the project that its files could answer), each with its source message ts, a title, a `type` (§5) and a description. It receives the thread's existing tasks (id, title, status, source message ts, `auto`, and for a `waiting` task its `waitingFor` and `postedAt` from `suspended.json`) and lists only new change requests: a message that answers or gives feedback on an existing task (a sign-off answer, an answer after `auto: no`) is not a request. Writes `requests`. An empty list → `stop` ("nothing to act on"). |
| `file` | harness | Writes one task file per request whose `source` has no task (`status: new`); writes `filed`: the new task ids and `retry`, the ids of the thread's tasks to run again (`blocked`, `waiting`, or `triaged` with `auto: no`; §3). Neither → `stop` ("no new requests"). |
| `investigate` | agent, read | Runs only for a `question` request: answers the mentioning message (below). Writes `investigate`. |
| `controller` | agent, tools `get_task`, `update_task`, `resume_task` only | Runs only for a `controller` request. See below. Writes `controller`. |

**Controller.** The agent (model `models.controller`, access `none`, no `cwd`) operates filed tasks for
a person: it finds out why a task stands still and has it run again the way the person wants. It has no
file or general-purpose tools; everything goes through three validated tools. A failure is an error
result that lists every problem.

- `get_task(key)` returns a filed task of this project: parameters, description, acceptance, the last log lines, the steps of its flow, its limits, how its last run ended, why `judge` turned it down, whether it has a plan and mock-ups and whether they are approved, earlier code, the standing order and what a suspended run waits for. An unknown or malformed key, or another project's task, is an error (`task not found: FAC-99`).
- `update_task(key, field, value)` changes `auto` (`yes`/`no`) or `flow` (a flow name) at once, without a run. Any other field (`status` included) or value is an error. The change is logged (`controller: auto yes (was no), asked by <user>`). It is refused once a run of the task is recorded.
- `resume_task(key, step, guidance?, decision?, code?, plan?, overrides?)` records a run; nothing runs inside the tool. A second call for the same task replaces the first. The task must come from a thread of the current channel.
- `update_task` and `resume_task` accept only candidate tasks that are `new`, `triaged`, `blocked`, `waiting` or `discarded`, or `in-progress` with a last run that crashed: it has no `ending` artifact and the process in its `process` artifact is gone. A task with a live run is refused.

The arguments of `resume_task`:

| Argument | Meaning |
|---|---|
| `step` | `judge`: the task is judged again; the agent's choice unless the person says how to run the task or overrules `judge`. A later step of the task's flow: `judge` is passed over. |
| `guidance` | What the person wants done differently; the agents of the run read it. |
| `decision` | Only past `judge`: `{ reason, flow?, sketch?, signoff?, criteria?, description? }`, what `judge` would have decided. Required unless the task is `auto: yes`. A field left out keeps the task's recorded value. |
| `code` | `fresh` or `continue`; required when an earlier run left commits that the base branch lacks and the flow implements. |
| `plan` | `keep` or `redo`; only at `judge`, and required there when the task has a plan. `keep` leaves the plan, mock-ups and sign-offs as they are. |
| `overrides` | Parameters for this task only: `files` (1–200), `lines` (1–20000), `rewinds` (0–10), `stepTimeoutMinutes` (1–120), `revisionRounds` (1–10), and `models` (`haiku`, `sonnet` or `opus` for `judge`, `plan`, `sketch`, `implement`, `review`, `investigate`). They win over the project's and the flow's limits. |

**Past the judge.** The recorded values completed by `decision` must be whole and consistent
(`decisionProblems` in `src/steps/controller.ts`), or nothing is recorded: a flow that has the step, a
`sketch` value, and criteria that meet the rule of §7.1. `one-shot` needs `sketch: none` and no
`signoff: yes`. In `solution` a start after `plan` needs a plan and, unless the spec is attached, a
decided `signoff`; a start after a sign-off gate that applies needs its approval, and a start after
`sketch` needs the mock-ups. `signoff: no` or `sketch: none` in the decision waives them. `investigate`
needs none of this. When the run is applied the task gets `auto: yes` and the decision, and the log says
`judge overruled` (it was `auto: no`) or `judge passed over`, with the reason.

**Judged again.** When `judge` has refused a run ordered at `judge`, a new order at `judge` without
guidance, or with the same guidance, is refused: the person adds something, overrules `judge`, or is asked.

**Outcome.** The agent returns `{ outcome, reply }`. With `done` the harness applies each recorded run:
the decision to the task, then the run order. With `ask` the reply is a question: no recorded run is
applied or started (a change made with `update_task` stands), and the question and the candidate keys
are kept in `<home>/controller/<channel>-<threadTs>.json` until the `controller` ends with `done` or
the router classifies a mention in the thread as another type. If the agent aborts, recorded runs are
dropped and the abort lists the updates already made. The `controller` artifact holds
`{ outcome, reply, updates, resumes, costUsd }`.

The harness then posts the reply, each change and each run (`Resuming FAC-12 from plan`, with its
decision, guidance, overrides and the run it continues from) to the thread, and the run's lines to the
task's source thread when that is another one. Each run is
`taskPipeline.run(id, sourceThread, { startAt, keepResults })`, in the task's source thread. A step
after `prepare` starts at `prepare`, because no worktree outlives a run. `startAt` wins over
`suspended.json`. Before the steps run, `resetFrom` clears `suspended.json`, sets aside the slots of
`startAt` and later steps (`plan` → `spec`, `plan-sign-off` → `signoff-plan`, `sketch` → `sketches`,
`sketch-sign-off` → `signoff-sketches`; the file `<slot>.md` becomes `<slot>.previous.md`, one
generation; attachments stay) and removes the approved-sketch criterion when the sketch sign-off is set
aside, so the named step really runs again. With `keepResults` (a run at `judge` that keeps the plan)
only `suspended.json` is cleared.

**Run order.** `<home>/work/<ID>/order.json` (`src/work/order.ts`) holds what the person asked of the
run besides its start: `{ from, requestedBy, request, guidance?, refusal?, overrides?, continueFrom? }`,
with `request` the person's message verbatim and `refusal` the reason `judge` gave for `auto: no`. It
applies to every run of the task, also one resumed after a sign-off or started by a later mention or
`factory retry`, until a run completes or discards the task or a new order replaces it. It does not
change where those later runs start (§3). The message, guidance and refusal are added to the prompts of
`judge`, `plan`, `sketch`, `implement`, `review` and `investigate`, where the message and guidance take
precedence over the task description, the thread, the spec and an earlier refusal. `router`, `extract`
and `sign-off` classify messages and do not get them.

**Continuing from earlier code.** With `code: continue` the order's `continueFrom` names the newest
earlier run whose branch holds commits that `origin/<base>` lacks. `prepare` merges that branch into the
new run's branch after the baseline and runs `install` again; a conflict aborts the run. `implement`
then gets the earlier run's ending as findings. A start after `implement` skips `implement` until a
check sends the work back; `gates` and every later step run whichever of them was named. Once merged,
`continueFrom` is removed from the order.

After the thread pipeline the harness posts the filed tasks and the tasks it
runs again to the thread, then runs one task pipeline per task, sequentially:
filed tasks first, then the re-runs. A thread whose `extract` finds no request
still re-runs its tasks that qualify under §3.

**Task pipeline** — once per task:

| Step | Kind | Does |
|---|---|---|
| `judge` | agent, read access to the project clone | Reads the task and the current thread; decides `auto` and writes the acceptance criteria (§7.1) to the task, with a revised description when the thread calls for one; in an ordered run it answers the person's message and guidance (above); decides the plan field `sketch` when undecided (§4.5). `auto: no` → `stop` with the reason. The harness overrules an `auto: yes` that has no `test` or `inspect` criterion, or a `test` criterion in a project with no `test` command. |
| `plan` | agent, read access to the project clone and the work directory | Runs when the `spec` slot is empty, or on a revision round from `plan-sign-off`: researches the code and writes the solution design to the `spec` slot; decides the plan field `signoff` when undecided (§4.5). |
| `plan-sign-off` | sign-off gate: harness + agent, no tools | Runs when `signoff: yes` and the `signoff-plan` slot is empty: posts the spec to the thread and returns `suspend`; when resumed, acts on the answer (§4.5). |
| `sketch` | agent, writes the round directory, reads the project clone | Runs when `sketch` is `single` or `options` and the `sketches` slot is empty, or on a revision round from `sketch-sign-off`: makes mock-ups from the spec, renders them to pictures, fills `sketches` (§4.5). |
| `sketch-sign-off` | sign-off gate: harness + agent, no tools | Runs when `sketch` is `single` or `options` and the `signoff-sketches` slot is empty: posts the newest sketch round to the thread and returns `suspend`; when resumed, acts on the answer (§4.5). |
| `prepare` | harness | Fetches the project clone, creates a worktree and branch from the base branch, runs the baseline (§7.2), merges an earlier run's code when the order continues from it (above). Writes `workspace` and `baseline`. |
| `implement` | agent, write access to the worktree, reads the work directory | Makes the change according to the spec, with the task's references (§4.5) as input. The harness commits it afterwards. |
| `gates` | harness | Runs the deterministic gates (§7.2). |
| `prove` | harness | Red/green proof that the new tests exercise the change (§7.3). |
| `review` | agent, read access to the worktree and the work directory | Checks the diff against the acceptance criteria (§7.4), with the task's references as input. |
| `open-pr` | harness | Writes the verification report (§7.5), pushes the branch, opens the pull request with the report as body. |
| `report` | harness | Posts the PR link to the thread. |

A step that does not apply to the task returns `continue` at once and writes
nothing. `taskSteps()` returns the steps in this order; the route (§4.5)
never reorders them.

### 4.3 How a run ends

| Ending | Produced by | Task status | Thread message |
|---|---|---|---|
| Nothing to act on | thread pipeline `stop` | no task | short note |
| Filed, not autonomous | `judge` → `stop` | `triaged`, `auto: no` | task id, the reason, how to have it judged again or force it |
| PR opened | `report` completes | `validation` | task id, PR link |
| Dry run completed | `report` completes with `dry-run` on | `triaged` | task id, the path of the report |
| Discarded | `stop` with `status: 'discarded'` (a sign-off gate on a no-go) | `discarded` | task id, `discarded`, the reason |
| Aborted | any `abort` | `blocked` | task id, the step, the reason |
| Suspended | `suspend` before `prepare` (a sign-off gate) | `waiting` | none: the step has already posted what it waits for |

Every task-pipeline ending goes through one exit routine in the harness:
set the task status, append a log line, post to the thread, delete the run
order when the run completed or discarded the task (§4.2), and remove the
worktree. The branch is always kept. When a run aborts after `prepare`, its
uncommitted work is first committed to the branch as `<ID>: unfinished work of
run <n>`, so a later run can continue from it.

A run whose process dies skips the exit routine: the task stays `in-progress`
and the worktree stays on disk. A later mention and `factory retry` pass over
such a task; the `controller` can run it again (§4.2), and the worktree's
changes are then committed to the branch in the same way.

Reasons are never shortened: the thread message and the log carry the full
reason text. An abort that carries a `detail` (the findings of a spent rewind
budget, a command's output) adds the last 20 lines of the detail to the
thread message as a code block; the full detail is in the run directory's
`ending` artifact. Each fact is logged once: the exit routine's log line is
`run <n>: <ending> at <step>`, followed by ` — <reason>` only when no step
has already logged that reason (`judge` logs its own verdict and reason).

A task run can also be started directly: `factory retry <task-id>` starts a
new run of the task pipeline for a task whose status is `blocked`, `triaged`
or `waiting`, posting to the task's source thread; a `waiting` task's run
starts at the step it is suspended at.

### 4.4 Metrics

The runner records metrics for every run of either pipeline through one
facade, `src/metrics.ts`, and writes them to `metrics.json` in the run
directory, next to `run.json`, however the run ends:

```ts
{
  taskId: string | null; type: TaskType | null;   // null for a thread run
  project: string; ending: RunEnding['kind'];
  steps: {                        // one per step, all its executions together
    step; startedAt; endedAt;     // first start, last end (ISO)
    durationMs; executions;       // time summed over the executions
    retries;                      // rewinds into the step + schema retries of its agent
    startTokens; endTokens;       // first and last agent run; null without an agent
    tokensIn; uncachedIn; cacheReadIn; cacheWriteIn; tokensOut; costUsd;
    toolCalls; readCalls;         // summed over the agent runs
    agentRuns: {
      attempt; startTokens; endTokens;
      tokensIn; uncachedIn; cacheReadIn; cacheWriteIn; tokensOut; costUsd;
      toolCalls; readCalls; resumed;
    }[];
  }[];
  totals: { startedAt; endedAt; durationMs; retries; tokensIn; tokensOut; costUsd; costComplete };
}
```

- `startTokens` is the input context in the first usage the model reports,
  about a second into the agent run. `endTokens` is the last model call's
  input plus output. Input counts include cached tokens.
- `tokensIn` is the sum of `uncachedIn` (`input_tokens`), `cacheReadIn`
  (`cache_read_input_tokens`) and `cacheWriteIn` (`cache_creation_input_tokens`),
  taken from the result message's `modelUsage` when it has them, otherwise
  from the assistant messages.
- `toolCalls` counts the agent run's tool calls, `readCalls` its `Read` calls;
  `resumed` is true when the agent run continued an earlier agent session
  (§9.1).
- `costUsd` is the SDK's estimate, not a bill. An agent run that ends without
  a result message (a timeout, a crash) has `costUsd: null` and counts as 0 in
  the sums; `costComplete` is then false and the total is a lower bound.
- `totals.durationMs` is wall-clock time, without the exit routine.

The message that concludes a task run (§4.3) ends in these totals, then the
time and any retries of each step (`report`, which posts a completed run's
message, leaves itself out). Thread-run messages carry no metrics.

A metrics write error is logged and never fails the run. The facade is an
interim stand-in for OpenTelemetry, which is to replace the file later.

### 4.5 Route: plan, sketches and sign-off gates

The route applies to the `solution` flow (§4.2); `one-shot` has no plan, mock-ups or sign-off.

A task's **route** is what happens before the build: `plan` writes the
solution design the implementer follows; optional **sign-off gates** hold the
task until a person approves in the thread; optional `sketch` posts mock-ups
as pictures. The route is decided once per task from the nature of the
change. Its results live in the task's work directory (§6) and carry over to
later steps and later runs.

| # | Step | Runs when |
|---|---|---|
| 1 | `judge` | always; decides `auto`, the criteria and `sketch` |
| 2 | `plan` | the `spec` slot is empty, or the run carries findings from `plan-sign-off` |
| 3 | `plan-sign-off` | `signoff: yes` and the `signoff-plan` slot is empty |
| 4 | `sketch` | `sketch` is `single`/`options` and the `sketches` slot is empty, or the run carries findings from `sketch-sign-off` |
| 5 | `sketch-sign-off` | `sketch` is `single`/`options` and the `signoff-sketches` slot is empty |
| 6 | `prepare` | always |
| 7 | `implement` | always; builds according to the `spec` slot and the approved sketch |

**Revision rounds and session strategies.** How a `plan` revision round and an
`implement` call with findings get their agent's context — a new session with
the full prompt (`cold`), the step's previous session resumed with a short
follow-up (`warm`), a new session told which files the previous call read
(`notes`), or `warm` while the previous call is recent and `notes` after
(`auto`) — follows `agents.session` (§8) and is specified in
[EVAL_SPEC.md](EVAL_SPEC.md) Part A.

A significant change with UI is signed off twice: first the plan and its
solution design, then the sketches, which are drawn from the approved plan.

**Plan fields.** Two task fields (§5) hold the route:

| Field | Values | Meaning | Decided by |
|---|---|---|---|
| `sketch` | `none`, `single`, `options` | `single`: one mock-up, a go/no-go answer. `options`: 2–4 numbered mock-ups, the answer picks one. `none`: no mock-up. | `judge` |
| `signoff` | `yes`, `no` | `yes`: the run waits at `plan-sign-off` for a person's approval of the spec. | `plan` |

- A plan field that holds a value is **decided**; the factory obeys it. An
  absent field is **undecided**; the step named above decides it and writes
  it to the task, and never changes a decided field, so a person may set
  either field in the task file before a run and it stands.
- `judge` decides `sketch: options` for a change that alters what a user sees
  or does (UI, UX, visible copy, a CLI's output, an API's shape) whose design
  the request leaves open; `sketch: single` for such a change whose design
  the request settles; `sketch: none` for every other change. Its output
  carries `plan: { sketch, reason }`.
- `plan` decides `signoff: yes` when the change is significant or non-obvious
  — a new feature or concept; a change to data, a schema, a public interface,
  or behaviour that is hard to undo; a choice between materially different
  designs; an interpretation of an unclear request — and `signoff: no`
  otherwise.
- Sketches are always signed off, by `sketch-sign-off`; the `signoff` field
  concerns the plan only.
- Every step that writes an undecided field appends a dated Plan entry (§5)
  with the value it wrote and the reason: `- <YYYY-MM-DD> sketch: options —
  <reason>`, `- <YYYY-MM-DD> signoff: yes — <reason>`.

**`plan`.** Runs when the `spec` slot is empty, or the run carries findings
from `plan-sign-off` (a revision round). An attached spec (§6) fills the slot,
so `plan` does not run for it. Round `k` is 1, or the previous `spec` round +
1. A round beyond `limits.revision-rounds` aborts with reason `no sign-off
after <n> plan rounds`; a revision of an attached spec aborts with reason `the
spec is an attached document: revise it and retry the task`.

The agent writes the design into a Markdown file. The draft directory
`<work>/plan-draft/` holds one file, `spec.md`; before each call the harness
writes it: round 1 a skeleton (the title, `- Round: 1`, every section below
with the body `(none)`), round `k > 1` the current `spec` slot with the round
line set to `k`. An agent (model `models.plan`; access `files`, `cwd` the
project clone fetched and checked out at `origin/<base>`, the work directory a
read root, the draft directory its only write root — §9) researches the code
and edits the draft file in place. Input: the task (description, plan fields
and Plan entries, criteria), the project's `stack`, commands, globs and
limits, the `context` slot, the draft file's path, and on a revision round the
person's feedback; the previous round is in the draft file. On a revision the
agent edits only what the feedback changes and keeps the design consistent.

Output:

```ts
{
  signoff: { needed: boolean; reason: string };
  note: string;                 // one or two sentences: round 1 the approach, later rounds what changed
}
```

After the call the harness reads the draft file and checks it: the title
`# Spec — <id>`; every section of the slot (below) exactly once and no other
`## ` section; `Summary` and `Design` not `(none)`; the round line equal to
`k`; every `Changes` line of the form ``- `<path>` — <intent>`` (an en dash, a
hyphen or a colon also read as the dash). A failed check is retried once, as a
schema failure is (§9.1): the call's session resumed with the problems when the
call ran in a named session and reported it, else a new call with the full
prompt followed by the problems. A second failure aborts with reason `plan
wrote an invalid spec: <problems>`. A revision whose document equals round
`k-1` apart from the round line aborts with reason `plan revision changed
nothing`. Otherwise the harness writes the parsed document to the `spec` slot
in the slot's own form, writes `signoff` from `signoff.needed` when undecided
(with a Plan entry), logs `plan: round <k> — <note>` (`plan: round <k>` for a
blank note) and writes the artifact `plan` (round, the parsed document, the
sign-off answer, what it wrote, the cost of both calls).

The `spec` slot:

```markdown
# Spec — FAC-12

- Round: 1

## Summary
## Design
## Changes
- `src/pages/projects.tsx` — show the call to action in the empty state
## Implications
## Risks
## Alternatives
## Testing
```

**Sign-off gates.** One step type, built by `createSignOffGate(def)` from a
gate definition; `plan-sign-off` and `sketch-sign-off` are its two instances,
and a further gate is one more definition:

```ts
interface SignOffGate {
  name: string;                        // step name: 'plan-sign-off' | 'sketch-sign-off'
  slot: SlotName;                      // the decision slot it fills
  subject: 'plan' | 'sketches';        // written to the slot's Subject line
  applies(task: Task): boolean;        // the route includes this gate
  revise: string;                      // the step a revision rewinds to ('plan' | 'sketch')
  roundOf(input): Promise<number>;     // the subject's current round
  post(input): Promise<{ text: string; files: { path: string; title: string }[] }>;  // the subject message
  options(input): Promise<number[]>;   // option numbers an answer may pick; [] for go/no-go
  approved(input, decision): Promise<{ slotBody: string; criteria?: { method; text }[]; log: string }>;
}
```

A gate runs when `applies(task)` and its slot is empty; otherwise it returns
`continue` at once.

- **First entry** (no `suspended.json` for this step): posts the subject
  message — `<@requester> ` (the author of the task's source message), the
  gate's text, a blank line, and how to answer: "Mention me with the option
  number, *no-go*, or what to change." when the gate has options, otherwise
  "Mention me with *go*, *no-go*, or what to change." — with the gate's files
  attached, and returns `suspend` with `waitingFor` `sign-off of <plan|sketch>
  round <k>`, `postedAt` (the message's ts) and the round. Anyone in the
  thread may answer.
- **Resume** (a run started at this step, §4.1): takes the thread messages
  posted after the subject message — the channel never returns the bot's own
  — and has the `sign-off` agent (no tools) classify them:
  `{ decision: 'approve' | 'revise' | 'reject' | 'none'; option?; feedback?; by?; quote? }`.
  With no such message the decision is `none` and no agent runs. The agent's
  transcript and metrics carry the gate's step name.

| Decision | Gate does |
|---|---|
| `approve` | writes its slot (`approved`), appends the gate's criteria the task lacks, logs the gate's line, `continue` |
| `revise` | logs `<gate>: round <k> to revise — <feedback>` and returns `rewind` to `revise` with the feedback as findings and `budget: false`; at round `limits.revision-rounds` it aborts with reason `no sign-off after <n> <plan\|sketch> rounds` instead |
| `reject` | `stop` with the quoted message as reason and `status: 'discarded'` |
| `none` | posts a one-line reminder, `<ID>: still waiting for sign-off — mention me with …`, and returns `suspend` again with the same `postedAt` |

An option number is required only when the gate has options: an `approve`
without a number, or with a number no option has, is then `none`, and the
reminder reads `<ID>: there is no option <x> — mention me with the option
number (1, 2 or 3), *no-go*, or what to change.` A `revise` without feedback
is `none`.

- **`plan-sign-off`** — applies when `signoff: yes`; slot `signoff-plan`;
  revises `plan`; go/no-go. Its text is `<ID>: plan for "<title>" — round <k>.
  I start once you sign off.`, then the spec's Summary, Implications, Risks
  and Changes, each under a bold heading and cut at 1500 characters (a spec
  without these sections says the spec is attached). The full `spec` slot is
  attached as `<ID>-spec-round-<k>.md` (a copy in `<home>/work/<ID>/spec/`).
  Approval logs `plan-sign-off: plan round <k> approved by <user>`.
- **`sketch-sign-off`** — applies when `sketch` is `single` or `options`;
  slot `signoff-sketches`; revises `sketch`; options for `options`, go/no-go
  for `single` (an approval chooses option 1). Its text is `<ID>: sketches
  for "<title>" — round <k>, <n> options. I build it once you sign off.`
  (`a sketch … 1 option` for `single`), then per option
  `<n>. *<title>* — <summary>`, an `md` option's text below its line as a
  code block; the pictures are attached, each titled `<n>. <title>`.
  Approval appends the criterion `[human] The result matches the approved
  sketch, option <n> (round <k>)` and logs `sketch-sign-off: option <n>
  (round <k>) approved by <user>`.

A sign-off slot:

```markdown
# Sign-off

- Subject: sketches
- Round: 2
- Option: 1
- Title: <title>
- Source: sketches/round-2/1.html
- Picture: sketches/round-2/1.png
- By: U0123ABCD
- When: 2026-12-16T10:02:11Z
- Link: https://slack.com/archives/C0123ABCD/p1734343331000100?thread_ts=…&cid=C0123ABCD

## Quote
<the deciding message>
```

`signoff-plan` has `- Subject: plan` and the plan round, without the option
lines. `judge` keeps the approved sketch's `[human]` criterion in the criteria
it writes on a later run.

**`sketch`.** Runs when `sketch` is `single` or `options` and either the
`sketches` slot is empty or the run carries findings from `sketch-sign-off` (a
revision round). Round `k` is 1, or the previous round + 1; a round beyond
`limits.revision-rounds` aborts with reason `no sign-off after <n> sketch
rounds`.

- The agent gets the task (description, plan, criteria), the project's
  `stack`, the `spec` slot (the mock-ups follow the plan), the filled
  `context` slot, on a revision round the previous round's `sketches` slot
  and the person's feedback, and read access to the project clone (fetched
  and checked out at `origin/<base>`) so the mock-ups match the project's
  existing look. Access `files`, `cwd` the round directory
  `<home>/work/<ID>/sketches/round-<k>/` (emptied first), the clone and on a
  revision the previous round directory as read roots.
- It writes one file per option, `1.<ext>`, `2.<ext>`, …: `html` for anything
  a browser shows (the default for web UI), `svg` for diagrams, layouts and
  flows — both rendered to a picture — or `md` for text-shaped results (CLI
  output, API shapes, messages, copy), posted as text. An `html` or `svg` file
  is self-contained: inline CSS, inline or data-URI images, no network
  requests. `single` produces one option, `options` 2–4.
- An in-process tool `preview(file, width?, height?)` renders an `html` or
  `svg` file of the round directory and returns the picture, so the agent can
  look at its mock-up before it answers.
- Output: `{ options: { n; file; title; summary; viewport?: { width; height } }[] }`.
  The harness checks the count against the plan field, the numbering 1, 2, …,
  and that every file exists inside the round directory with extension
  `.html`, `.svg` or `.md`. A failed check calls the agent once more with the
  problems listed; a second failure aborts with reason
  `sketch output failed the checks twice`.
- The harness renders every `html`/`svg` option to `<n>.png` in the round
  directory (a failed render aborts with reason `render failed: <file>`),
  writes the `sketches` slot, logs `sketch: round <k>, <n> options` and writes
  the artifact `sketch`.

The `sketches` slot (paths relative to the work directory):

```markdown
# Sketches

- Round: 2
- Plan: options

## Option 1: <title>
- Summary: <summary>
- Source: sketches/round-2/1.html
- Picture: sketches/round-2/1.png
```

An `md` option has `- Picture: none`.

**References for the build.** `implement` and `review` receive, when filled,
the `context` slot, the `spec` slot (headed by whether a person signed it
off), the `signoff-plan` and `signoff-sketches` slots as data blocks, and the
approved option's source file and picture path, with the work directory as a
read root. The implement prompt says to implement according to the spec —
departing only where the code proves it wrong, and saying so in its summary —
and that the approved option is the design to build. The review prompt makes a
departure from a spec a person signed off a blocking scope finding, a
departure from an unsigned spec a non-blocking one, and a visible departure
from the approved sketch a blocking one. `open-pr` adds the spec's summary and
both sign-offs — who, when, which plan round or option, a link to the Slack
message, the quote — to the verification report (§7.5).

**Pictures.** `src/render/render.ts` `renderToPng(file, out, viewport?)` opens
the file in headless Chromium through `playwright` (default viewport 1280×800,
full-page screenshot), aborts every non-`file:` request, and writes the PNG;
one browser per call, 30 s limit. The channel posts pictures and the spec with
`postFiles` (§11).

## 5. Task model

One markdown file per task, `tasks/<ID>.md`, in the factory home (§6).

```markdown
---
id: FAC-12
title: Empty state on the projects page has no call to action
type: tweak
status: triaged
auto: yes
flow: solution                  # optional: one-shot, solution or investigate (§4.2); judge sets it when undecided
sketch: none
signoff: no
project: spark
source: slack:C0123ABCD/1734251000.001200/1734251033.004500
---

## Description
What was asked, in the requester's terms, with the relevant quotes.

## Plan
- 2026-12-15 sketch: none — a copy fix with no visible design choice.
- 2026-12-15 signoff: no — a routine change whose design follows from the request.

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
| `status` | `new`, `triaged`, `in-progress`, `validation`, `done`, `blocked`, `discarded`, `waiting` |
| `auto` | `yes`, `no`; absent until `judge` has run |
| `sketch` | plan field: `none`, `single`, `options`; absent until `judge` decides it (§4.5) |
| `signoff` | plan field: `yes`, `no`; absent until `plan` decides it (§4.5) |
| `project` | the project config name |
| `source` | `slack:<channel>/<thread-ts>/<message-ts>` |

Status meanings: `new` filed; `triaged` judged; `in-progress` a run holds it;
`validation` a pull request is open; `done` the pull request merged, or an `investigate` question answered;
`blocked` a run aborted; `discarded` rejected by a human or PR closed
unmerged; `waiting` a run is suspended at a step, waiting for a person. The
reasons for `auto: no` and `blocked` are log lines.

The body has these `## ` sections in this order: Description, Plan,
Acceptance, Evidence, Log. Plan is optional: a file without it is valid, and
the store writes it only when it has entries. Plan entries are dated lines
`- <YYYY-MM-DD> <text>`, one per step run that decided a plan field (`judge`
for `sketch`, `plan` for `signoff`), giving the value it wrote and the reason
(§4.5). A person may set `sketch` or `signoff` in the file; no step changes a
field that holds a value.
Acceptance lines have the form `<n>. [<method>] <text>`.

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
  work/<ID>/               the task's work directory, kept across runs
  controller/<channel>-<threadTs>.json  the controller's open question in a thread (§4.2)
```

The work directory holds the task's **slots** — named results one run leaves
for later steps and later runs. A slot is the file `<slot>.md`, or an
attachment `<slot>.attach` holding the path of an existing document
(absolute, or relative to the factory home); never both. A slot is filled
when its file is non-empty or its attachment points at an existing file.
Steps read and write slots through `src/work/workdir.ts`; the `spec`,
`sketches` and sign-off formats are in `src/work/slots.ts` (§4.5).

| Slot | Producer | Consumers | Attachable |
|---|---|---|---|
| `context` | a person, `factory attach <ID> context <path>` | `plan`, `sketch`, `implement`, `review` | yes |
| `spec` | `plan`, or a person, `factory attach <ID> spec <path>` (then `plan` does not run) | `plan-sign-off`, `sketch`, `implement`, `review`, `open-pr` | yes |
| `sketches` | `sketch` | `sketch-sign-off`, `implement`, `review` (through `signoff-sketches`) | no |
| `signoff-plan` | `plan-sign-off` | `implement`, `review`, `open-pr` | no |
| `signoff-sketches` | `sketch-sign-off` | `judge` (its criterion), `implement`, `review`, `open-pr` | no |

Beside the slots it holds `spec/<ID>-spec-round-<k>.md` (the spec as posted
for each plan round), `sketches/round-<k>/` (one directory per sketch round:
the option files and their pictures), `plan-draft/spec.md` (the file the
`plan` agent writes the design into, §4.5), `suspended.json` while a run of the
task waits (§4.1), `order.json` while a run order stands (§4.2) and
`sessions.json`, the last agent call of `plan` and of `implement`:

```ts
{
  plan?: SessionRecord; implement?: SessionRecord;
}
interface SessionRecord {
  id: string;          // the SDK session id; a record is written only when the SDK reported one
  cwd: string;         // the cwd of the call
  resumable: boolean;  // the call ran in a named session the SDK kept, under the id it reported
  run: number;         // the run number
  round?: number;      // plan: the spec round the call wrote
  attempt?: number;    // implement: 1 + rewinds
  reads: string[];     // the files the call read, de-duplicated, in order of first read
  searches: string[];  // its Grep and Glob calls
  at: string;          // ISO time the call ended
}
```

Every `ok` call of `plan` or `implement` writes its step's record
(`src/work/sessions.ts`); the `warm` and `notes` strategies (§8) read it, and
`warm` resumes only a `resumable` record.
`resetFrom` (§4.2) removes the record of `plan` and of `implement` when the
step is the start step or later in the task's flow, and the exit routine
deletes the file together with `order.json`.

The branch of a task run is `factory/<ID>-<slug>` for run 1 and
`factory/<ID>-<slug>-<n>` for run `n` > 1, so a later run never collides with
a branch an earlier run pushed.

Globs in the project config (`tests`, `protected`) match forward-slash paths
relative to the repository root and are anchored there: `go.sum` matches only
the root file, `**/go.sum` matches it at any depth.

A run directory holds the step artifacts as `<name>.json`, agent transcripts
as `agent-<step>.jsonl`, `report.md`, `run.json`, and `metrics.json` (§4.4).
Besides the steps' own artifacts a task run has `process` (`{ pid }`, written
at the start: it tells a crashed run from a live one), `order` (the run order
it started with, when there is one), `workspace` (`{ branch, baseSha }`, from
`prepare`) and `ending`.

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
- the change plausibly fits the size limits of the chosen flow (§4.2).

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
| `size` | files changed ≤ `limits.files` and lines added + removed ≤ `limits.lines`, as raised by the task's flow (§4.2) |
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
commit, the `gates` and `prove` artifacts, and the task's references (§4.5:
the spec, the sign-offs, the approved sketch). It never receives the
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
- the spec's summary, when the task has a spec (§4.5);
- each sign-off a person gave before the build (§4.5), plan first: who (Slack
  user id), when, the plan round or the option and sketch round, a link to
  their message, and their message quoted;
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
  review: sonnet
  implement: sonnet    # optional, default sonnet
  plan: opus           # optional, default opus
  sketch: sonnet       # optional, default sonnet
  investigate: sonnet  # optional, default sonnet
  sign-off: haiku      # optional, default haiku (both sign-off gates)
  router: haiku        # optional, default haiku (the request router, §4.2)
  controller: sonnet   # optional, default sonnet (the Controller agent, §4.2)
dry-run: false         # true: open-pr writes the report and skips push and PR
agents:                # optional
  session: cold        # cold | warm | notes | auto; default cold (below)
  cache-ttl: 5m        # 5m | 1h: the prompt cache lifetime of every agent call; default 5m (below)
  warm-minutes: 4      # auto: the longest gap after which a session is resumed; below cache-ttl, default 4 (5m) or 55 (1h)
watch:                 # optional: the self-updating run (§14)
  interval-minutes: 5  # how often the upstream is checked (default 5)
  notify: C0123ABCD    # Slack channel for update notices; omit for none
web:                   # optional: the watch's web server (§14)
  host: 127.0.0.1      # address it listens on (default 127.0.0.1)
  port: 4280           # integer 1-65535 (default 4280)
```

`agents.session` is the session strategy of a loop-back call of `plan` (a
revision round) or `implement` (a call with findings from `gates`, `prove`,
`review`, or an earlier run). The first call of either step and every other
agent step start a new session in every strategy.

| Strategy | A loop-back call |
|---|---|
| `cold` | A new agent session with the step's full prompt, which carries the previous result and the findings or feedback. |
| `warm` | Resumes the step's previous agent session with a short follow-up prompt (`plan-followup.md`, `implement-followup.md`) that carries only the findings or feedback. When there is no resumable session — no record, a record that is not `resumable`, a record of another cwd, or for `implement` of another run — the call starts a new session with the full prompt and logs `<step>: warm session unavailable, started cold`. Every non-resumed call in `warm` starts a new named session, so a later loop-back can resume it. |
| `notes` | A new agent session with the full prompt plus a notes block: the files the previous call read and the searches it ran (at most 200 entries), with the instruction to re-read only what the findings or feedback touch. |
| `auto` | As `warm` when the step's previous call ended less than `agents.warm-minutes` ago, else as `notes`: a new session with the full prompt and the notes block, logging `<step>: previous session idle <n> min, started fresh with notes` (or `<step>: warm session unavailable, started fresh with notes` when there is no resumable session). Every `plan` and `implement` call runs in a named session, so it stays resumable. The prompt cache keeps a session's history for `agents.cache-ttl`; past that, resuming writes the whole history to the cache again. |

`agents.cache-ttl` is the prompt cache lifetime of every agent call, `5m`
(default) or `1h`, passed to the SDK as `settings: { promptCacheTtl }` (§9.1).
A cache write costs 1.25x the base input price with `5m` and 2x with `1h`; a
cache read costs the same either way. The requests of one agent call follow
each other within seconds, so `5m` keeps every cache hit inside a call; `1h`
pays off only when a session is resumed 5-60 minutes after its previous call
(`warm`, `auto`). `agents.warm-minutes` defaults to 4 with `5m` and 55 with
`1h`, and must be below the lifetime: 1-4 with `5m`, 1-59 with `1h`.

An unknown value of `agents.session` or `agents.cache-ttl` is a config error
naming it; an `agents.warm-minutes` outside its range is a config error naming
it. Details: [EVAL_SPEC.md](EVAL_SPEC.md) Part A.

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
limits:                       # files and lines are raised by the `solution` flow (§4.2)
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 20
  revision-rounds: 3          # optional, default 3: rounds per sign-off gate
```

A run order can change the limits and the models for one task (§4.2).

## 9. Agents

`judge` also returns `flow: { name: one-shot | solution | investigate, reason }` (§4.2); it is stored as the task's `flow`, logged as `judge: flow <name> — <reason>` and written to the `judge` artifact.

| Step | Access | Output |
|---|---|---|
| `router` | none | `{ type: 'change' \| 'question' \| 'controller'; reason: string }` (§4.2) |
| `controller` | none, extra tools `get_task`, `update_task`, `resume_task` | `{ outcome: 'done' \| 'ask'; reply: string }` (§4.2) |
| `extract` | none | `{ requests: { sourceTs, title, type, description }[] }` |
| `judge` | read (project clone) | `{ auto: boolean; reason: string; criteria: { method, text }[]; description?: string; plan: { sketch: 'none' \| 'single' \| 'options'; reason: string } }` |
| `plan` | files (project clone; reads the work directory; writes only the draft directory) | `{ signoff: { needed: boolean; reason: string }; note: string }`; the design is the draft file `spec.md` (§4.5) |
| `sketch` | files (round directory; reads the project clone), extra tool `preview` | `{ options: { n; file; title; summary; viewport? }[] }` (§4.5) |
| `sign-off` | none (runs inside `plan-sign-off` and `sketch-sign-off`) | `{ decision: 'approve' \| 'revise' \| 'reject' \| 'none'; option?; feedback?; by?; quote? }` (§4.5) |
| `implement` | write (worktree; reads the work directory) | `{ summary: string }` |
| `review` | read (worktree and the work directory) | §7.4 |
| `investigate` | read (project clone) | `{ answer: string; sources: string[] }` (§4.2) |

Each agent step has a model in `factory.yml` `models`; `implement`, `plan`,
`sketch`, `investigate`, `sign-off`, `router` and `controller` default to `sonnet`, `opus`, `sonnet`, `sonnet`, `haiku`,
`haiku` and `sonnet` when it names none.

Access levels grant these built-in tools; every level but `none` needs `cwd`:

| Access | Tools |
|---|---|
| `none` | none |
| `read` | `Read`, `Glob`, `Grep` |
| `files` | `Read`, `Glob`, `Grep`, `Write`, `Edit` |
| `write` | `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash` |

Steps call agents through one interface so tests can substitute a fake:

```ts
interface AgentRequest<T> {
  step: string;
  system: string;
  prompt: string;
  access: 'none' | 'read' | 'files' | 'write';
  cwd?: string;
  readRoots?: string[];                           // extra directories the read tools may reach
  writeRoots?: string[];                          // the directories the write tools may reach, instead of cwd
  tools?: SdkTool[];                              // extra in-process tools (SDK `tool()` definitions)
  schema: z.ZodType<T>;
  model: string;
  transcriptPath: string;
  timeoutMs?: number;                             // default: the project's step timeout
  onAttempt?: (usage: AgentUsage) => void;       // tokens and cost of each attempt (§4.4)
  session?: { id: string; resume: boolean };     // a named agent session (§9.1)
}
interface AgentActivity {
  tools: Record<string, number>;                 // tool_use blocks per tool name, all attempts
  reads: string[];                               // files read, in call order, duplicates kept: Read file_path
                                                 // values and the files of reading shell commands (§9.1)
  searches: string[];                            // `Grep <pattern> [in <path>]` / `Glob <pattern> [in <path>]`
}
type AgentResult<T> =
  | { kind: 'ok'; output: T; costUsd: number; sessionId?: string; activity: AgentActivity }
  | { kind: 'abort'; reason: string }
  | { kind: 'error'; message: string };
interface AgentRunner { run<T>(req: AgentRequest<T>): Promise<AgentResult<T>>; }
```

A step maps `abort` and `error` to an `abort` step result. Prompts are
markdown files under `src/prompts/`, one per step, with `{{name}}`
placeholders; `plan-followup.md` and `implement-followup.md` hold the prompts
of a resumed `plan` and `implement` call (§8 `agents.session`).

### 9.1 Claude Agent SDK binding

`AgentRunner` is implemented on `@anthropic-ai/claude-agent-sdk` `query()`.
Confirmed against version 0.3.348 (`scratch/slice.ts`):

- Built-in tools are limited with `options.tools` to the access level's
  tools (§9). `allowedTools` lists the same names, `mcp__factory__abort`, and
  `mcp__factory__<name>` for each of the request's extra `tools`.
- `permissionMode: 'dontAsk'`, `settingSources: []`, `settings: { promptCacheTtl }`
  from `agents.cache-ttl` (the runner option `cacheTtl`, default `5m`), `cwd`
  set to the clone, worktree or other working directory;
  `additionalDirectories` set to the request's `readRoots` followed by its
  `writeRoots` (each resolved against `cwd`) when there are any.
- The `abort` tool is an in-process tool: `createSdkMcpServer({ name: 'factory', tools: [...extraTools, tool('abort', …, { reason: z.string() }, handler)] })`
  passed as `mcpServers: { factory }`. An extra tool named `abort`, or two
  extra tools with one name, make the run an `error`.
- Structured output: `outputFormat: { type: 'json_schema', schema }` where
  `schema` is `z.toJSONSchema(zodSchema)` with the `$schema` key removed (the
  SDK rejects it). The result message (`type: 'result'`, `subtype: 'success'`)
  carries `structured_output`, which the runner validates with the zod schema.
- An agent that called `abort` still returns a structured output afterwards.
  The runner checks the abort flag first and discards that output.
- Without `ANTHROPIC_API_KEY` the SDK uses the machine's Claude Code login.
- Sessions: a request without `session` runs with `persistSession: false`. A
  request with `session` runs with `persistSession: true`; `resume: false`
  sets `sessionId: id` (a new session with that id), `resume: true` sets
  `resume: id` (continues it). `systemPrompt` is passed in both cases. A
  session is stored under the Claude config directory keyed by `cwd`, so a
  resume needs the `cwd` of the call that created it.
- An output that fails validation is retried once, then is an `error`. The
  retry of a request with `session` resumes the session the first attempt
  reported (`resume: <session_id>`) with only the prompt
  `Your output was rejected because it did not match the required schema:\n<error>\nReturn an output that matches the schema.`
  When the first attempt reported no `session_id`, and for a request without
  `session`, the retry is a new session without a name whose prompt is the
  full prompt followed by the rejection and the error. A step that rejects an
  output by its own check (`plan`'s draft file, §4.5) retries by the same rule
  through `callAgent`'s `retry` text.
- An `ok` result carries `sessionId`, the `session_id` the SDK reported on
  any message, and `activity`, collected from the `tool_use` content blocks of
  the `assistant` messages of all attempts. Collection never throws. A `Bash`
  or `PowerShell` call adds to `reads` the files its command reads, by the
  heuristic `bashReadPaths` (`src/agents/activity.ts`): the command split on
  `&&`, `||`, `;`, `|` and newlines; in each part run by `cat`, `head`,
  `tail`, `sed`, `nl`, `less`, `wc`, `grep`, `rg`, `Get-Content`, `gc` or
  `type`, the arguments that are not options, not the `sed` script or
  `grep`/`rg` pattern, and not numbers. Such a call counts once in
  `readCalls` when it yields a file.
- A `PreToolUse` hook on every agent run with a `cwd` checks file-tool paths
  (`file_path`, `path`, `notebook_path`, a rooted `Glob` pattern): the read
  tools (`Read`, `Glob`, `Grep`) may reach `cwd`, any of `readRoots` and any
  of `writeRoots`; the write tools (`Write`, `Edit`, `NotebookEdit`) only
  `writeRoots` when the request has any, else only `cwd`; every other tool
  only `cwd`. A `Glob` pattern that
  climbs with `..` is refused. For the shell it refuses `gh` and any `git`
  command carrying `push` or `remote`. The runner removes `GH_TOKEN` / `GITHUB_TOKEN`
  from the agent's environment. This is a rule, not a sandbox: the
  implementer's shell runs with the operating-system rights of the factory
  process.
- A step-timeout is enforced with an `AbortController`; a timed-out agent run
  is an `error`.
- An agent `error` becomes an abort `agent error in <step>` whose detail is
  the error message (a usage limit, a crashed process).
- Every SDK message is appended to `transcriptPath` as a JSON line.

## 10. Planned steps

The step contract is sized for these; none is built yet.

| Step | Position | Behaviour |
|---|---|---|
| `context` | after `judge`, before `plan` | Gathers what the task needs to know (related code, earlier decisions, documents) into the `context` slot (§6), which a person can also fill by attachment. |
| `change-summary` | before `open-pr` | Writes a short companion document for the reviewer: what changed and why, in plain language, with before/after comparisons where they help. |
| `ci-watch` | after `report` | Follows the PR's CI and merge state; sets `done` or `discarded`; reports CI failures to the thread. |

## 11. Technology and layout

- Node.js ≥ 22, TypeScript, ES modules, run with `tsx`. Dependencies:
  `@anthropic-ai/claude-agent-sdk`, `@slack/bolt` (Socket Mode), `zod`,
  `yaml`, `playwright` (headless Chromium for rendering pictures). Tests: `node --import tsx --test`.
- Git through the `git` CLI, pull requests through the `gh` CLI, both called
  by the harness via one `exec` helper (shell command, cwd, timeout → exit
  code, combined output).
- One run at a time per factory process; mentions that arrive during a run
  queue in memory. Two factory processes never share a factory home.
- Project commands run in the shell environment the factory process was
  started from, so the project's toolchain must be on that environment's
  `PATH`, and the factory runs on an operating system where the project's own
  test suite passes.

```
src/
  types.ts              Step, StepResult, RunContext, RunEnding, Task, Criterion
  config.ts             load + validate factory.yml and projects/*.yml
  exec.ts               run a shell command with timeout
  tasks/store.ts        create, read, update task files; id allocation; log lines
  runs/rundir.ts        run directory: artifact read/write, timeline
  runs/diagnosis.ts     what earlier runs left: last ending, judge's refusal, live or crashed, earlier code
  work/workdir.ts       task work directory: slots, attachments, suspended.json
  work/slots.ts         spec, sketches and sign-off slot formats, round directories
  work/order.ts         run orders with their overrides, the controller's open question
  pipeline/runner.ts    runPipeline(steps, ctx, { startAt? }) → RunEnding
  pipeline/thread.ts    thread pipeline + per-task loop
  pipeline/task.ts      task pipeline + exit routine
  channel/channel.ts    Channel interface: ack, readThread, post, postFiles
  channel/console.ts    Channel over a JSON thread file and stdout
  channel/slack.ts      Channel over Bolt, app_mention listener, queue
  git/workspace.ts      clone/fetch, worktree add/remove, commit, merge, diff, changed files
  git/github.ts         push branch, open PR
  agents/runner.ts      AgentRunner on the Claude Agent SDK
  render/render.ts      renderToPng: an html or svg file to a PNG in headless Chromium
  agents/prompt.ts      prompt loading and rendering, data blocks, the shared agent call
  steps/<name>.ts       one file per step in §4.2
  steps/router.ts       classify a mention: change, question or controller
  steps/controller.ts   the controller agent, its three tools, the thread message
  steps/sign-off.ts     the sign-off gate (createSignOffGate) and its two definitions
  steps/references.ts   the context, spec, sign-offs and approved sketch handed to implement and review
  prompts/<step>.md     router, controller, extract, judge, plan, sketch, sign-off, implement, review, investigate
  report.ts             render report.md
  metrics.ts            per-run metrics facade: record, summarise, write metrics.json
  retry.ts              runRetry(taskId, deps): a new run of one task
  cli.ts                `factory slack` | `factory run` | `factory retry` | `factory attach`
  watch/cli.ts          `npm run watch`: args, lock, signal handling, the check loop (§14)
  watch/updater.ts      fetch, compare, verify-in-worktree, fast-forward, npm ci on lockfile change
  watch/supervisor.ts   the listener child: spawn, drain over IPC, restart with backoff
  watch/notify.ts       update notices via chat.postMessage over fetch
  web/server.ts         the Fastify web server: GET /hello, GET /api/v1/overview, the UI files (§14)
  web/api.ts            the JSON contract of the overview (types only)
  web/overview.ts       reads tasks/ and runs/, classifies each task (read-only)
  web/bundle.ts         bundles the React UI in memory with esbuild
  web/ui/               the React single-page dashboard (index.html, main/app/dashboard/client, styles.css)
  web/cli.ts            the entry point the watch spawns for it
test/                   mirrors src/; fixture.ts builds a temp remote repo, a fake
                        project and a scripted AgentRunner
slack-app-manifest.yml  the Slack app definition
README.md               setup and commands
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
  work?: WorkDir;                                // task pipeline only: <home>/work/<ID> (§6)
  order?: RunOrder;                              // task pipeline only: the standing run order (§4.2)
  workspace?: { path: string; branch: string; baseSha: string };  // set by prepare
  continued?: { run: number; findings: { from: string; text: string } };  // set by prepare: the earlier run continued from
  findings?: { from: string; text: string };     // set by the runner on rewind
  rewinds: number;
  metrics?: RunMetrics;                          // set by the runner (§4.4)
}
```

`Channel`:

```ts
interface Channel {
  ack(thread: ThreadRef, messageTs: string): Promise<void>;
  readThread(thread: ThreadRef): Promise<{ ts: string; user: string; text: string }[]>;
  post(thread: ThreadRef, text: string, options?: PostOptions): Promise<{ ts: string }>;
  postFiles(thread: ThreadRef, text: string, files: { path: string; title: string }[], options?: PostOptions): Promise<{ ts: string }>;
}
interface PostOptions { mentions?: readonly string[] }   // user ids pinged by `<@id>` in the text
```

`post` and `postFiles` resolve with the ts of the message they posted. Slack
escapes `&`, `<` and `>` in the text (no `<!channel>`, `<@…>` or link syntax survives) except the `<@id>` of the user ids in
`options.mentions`, which stay live mentions; the sign-off gates ping the
requester this way.
`postFiles` posts the text and the files as one thread reply. Slack:
`files.uploadV2` with `channel_id`, `thread_ts`, the text as
`initial_comment` and one `file_uploads` entry per file (bot scope
`files:write`); the upload reports file ids only, so the ts is that of the
thread message whose files include an uploaded id, found by scanning
`conversations.replies` (ten scans, one second apart), else the local clock
taken just before the upload. The console channel prints the text and one
line per file and returns a clock-based ts.

Commands (`npm run factory -- <command>`):

| Command | Does |
|---|---|
| `slack [--config <file>]` | Listens for mentions and runs the process for each. |
| `run --thread <file> --project <name> [--config <file>] [--dry-run]` | Runs the full process on a JSON file of thread messages with the console channel, without Slack. |
| `retry <task-id> [--config <file>] [--dry-run]` | Starts a new run of one `blocked`, `triaged` or `waiting` task (§4.3). |
| `attach <task-id> <slot> <path> [--config <file>]` | Attaches a document to an attachable slot of the task's work directory (§6); the path is resolved against the current directory. |

Exit codes: 0; 1 for a harness error; 2 for a usage or configuration error.

Both pipelines are built by factory functions that take their dependencies
(configs, channel, agent runner, clone remote) and expose their step arrays,
so a step is inserted or replaced without touching the runner, and tests run
the real pipelines with a scripted agent runner.

## 12. Testing

Tests cover the flow lists, the judge's flow choice and the runner's `includes` option.

`npm test` runs the suite (`node --import tsx --test "test/**/*.test.ts"`);
`npm run typecheck` runs `tsc --noEmit`. Both must pass before a change to the
factory is committed.

Tests use temporary directories and temporary git repositories with a fake
project whose commands are small node scripts. No test calls Slack, GitHub or
a model: agent steps run against a scripted `AgentRunner`, the Slack channel
against a fake Web API client, and `open-pr` always in dry-run.

| Area | Covered by tests |
|---|---|
| Runner | every `StepResult` kind, the rewind budget, a thrown step, the timeline |
| Task store, config, exec | file format round-trip, id allocation, invalid config keys, exit codes and timeouts |
| Workspace and gates | worktrees and branches on a temp repo, every gate passing and failing, baseline retry, red/green proof in each outcome |
| Pipelines | every ending of §4.3, rewinds from gates, proof and review, re-runs on a later mention, `retry`, two tasks from one thread |
| Metrics | per-step values and totals, usage read from a fake SDK stream, `metrics.json` of stopped and aborted runs, a failed write, the message text |
| Web server | `GET /hello`, `GET /api/v1/overview`, the UI files and headers through `fastify.inject` (no port), `readOverview` for every state, the dashboard components, `fetchOverview` and `buildUi`, config exit codes, the `web` config defaults and errors, the watch's second child: start, restart on update, crash backoff, stop |
| Slack channel | thread reading with pagination, the bot's own messages dropped, outgoing-text neutralising, live mentions, `postFiles` |
| Route | plan fields decided and undecided, the `sketch ⇒ signoff` rule; sketch count check, retry and slot; sign-off on each decision, the rounds limit, the reminder; a fake run sketch → suspend → mention → approve → PR |

Not covered by tests, verified only by live runs: the Claude Agent SDK binding
(`agents/runner.ts`) apart from its usage metering and schema retry, pushing
and opening a pull request (`git/github.ts`), and the Slack connection and event delivery.

## 13. Known limits

- **No sandbox.** The implementer's shell is kept from pushing by a rule
  (§9.1) and runs with the rights of the factory process. It can read any file
  that process can, including the factory's `.env`.
- **Proof and build output.** The red/green proof runs `install` and `test` in
  the base-commit worktree. A project whose tests need `build` output first
  can show red for that reason alone.
- **Flaky tests in gates.** Only the baseline is run a second time. A project
  test that fails intermittently during `gates` sends the change back to the
  implementer.
- **Every build starts at `prepare`.** No worktree outlives a run, so a run from
  `gates` or `review` continues from the earlier run's branch and repeats the
  baseline and all checks. Code that conflicts with the current base branch
  cannot be continued from.
- **An overruled judge stays overruled.** While an order that started after
  `judge` stands, `judge` in a plain re-run still updates the description and
  the criteria (unusable criteria leave the recorded ones), but a refusal is
  only logged (`judge: overruled by the order of <user> — <reason>`).
- **A plain re-run starts over.** A later mention or `factory retry` of a
  `blocked` task judges it again, also when it was forced, and builds from the
  base branch. To continue from the last run's code, ask the Controller again.
- **Slack message length.** A message over Slack's limit is not split.
- **Queue persistence.** Mentions queued during a run are lost when the
  process stops on a signal. A drain requested by the watch (§14) records
  them in the deferred-mentions file instead.
- **Pull request follow-up.** Nothing watches CI or the merge: a task stays
  `validation` until a person changes it.
- **Detail lines.** Each line of an abort detail in a thread message is cut at
  300 characters; the `ending` artifact holds the full text.

## 14. Watch

`npm run watch [-- --config <factory.yml>]` runs `factory slack` as a child
process with an IPC channel and keeps it on the newest verified commit of the
checkout's upstream branch: it fetches every `watch.interval-minutes`,
verifies a new upstream sha (`npm ci`, `npm run typecheck`, `npm test`) in a
temporary worktree, drains the listener (the run in flight finishes, queued
mentions go to `<home>/deferred-mentions.jsonl` and are replayed on the next
start), fast-forwards the checkout and starts the listener again. A sha that
fails verification is refused and never retried. The watch restarts a crashed
listener with backoff, holds a single-instance lock in `<home>/watch/`, and
posts update notices to `watch.notify`. It also runs a Fastify web server
(`src/web/`, dependency `fastify`) as a second child process on
`web.host`:`web.port` (default `127.0.0.1:4280`). It answers `GET /hello`,
`GET /api/v1/overview` (JSON: `ongoing` and `completed` tasks, read-only, from `tasks/` and `runs/`) and, at `/`,
a React single-page dashboard that fetches the overview every 15 seconds. Stuck tasks (blocked, waiting,
refused, crashed, dry run, inconsistent, unreadable) come first in Ongoing with the reason and the action;
tasks with an open pull request are listed under Completed, because merges are not tracked. The UI
(dependencies `react`, `react-dom`, `esbuild`) is bundled in memory at server start. There is no
authentication, no HTTPS and no CORS: these must exist before the server is exposed beyond loopback;
a non-loopback `web.host` logs a warning. The server is drained and started again with the listener on every
update, restarted with backoff after a crash without affecting the listener,
and stopped with the watch. The contract is
[WATCH_SPEC.md](WATCH_SPEC.md).
