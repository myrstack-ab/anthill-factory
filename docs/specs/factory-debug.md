# Factory debug — specification

Part of the [Anthill Factory specification](../../FACTORY_SPEC.md). Applies only to the factory's own
project, `anthill-factory`. Overview: [docs/features/factory-debug.md](../features/factory-debug.md).

## 1. What it is

`debug` is a request type the controller can hand a mention on to (`then: debug`, FACTORY_SPEC §4.2).
A person asks the bot in the `anthill-factory` channel to diagnose what went wrong in an interaction
with the factory in a Slack thread (a Slack link, or "this thread"). The controller decides that a
diagnosis is wanted; the `factory-debug` thread step produces it. When a change to the factory is
warranted, the step files an ordinary change task; its `judge` decides criteria, `auto`, flow and route.

## 2. Factory-only gating

`isFactoryProject(project)` (`src/factory-project.ts`) is true only for the project `anthill-factory`.
`requestTypesFor(isFactory)` lists the follow-on types the controller may name: all of `REQUEST_TYPES`
for the factory, all but `FACTORY_ONLY_REQUEST_TYPES` (`debug`) elsewhere. This is the only gate:

- The controller prompt describes `debug` only in the factory project, and `controllerSchemaFor(isFactory)`
  accepts `then: debug` only there. Any other answer is unusable output and aborts the run.
- The `factory-debug` step aborts with `request type debug does not exist in this project` elsewhere.

No flow, task field, controller tool or run order knows about debugging. The counterpart for every other
project is `product-debug` (docs/spec/04.2-pipelines.md); the two are mutually exclusive.

Controller rule: `debug` is for a request to diagnose a specific interaction (failed run, wrong answer,
stuck task). A question about code not tied to an interaction is `question`; a request to change behaviour
is new work; a request to re-run or operate a filed task is `controller`.

## 3. The `factory-debug` thread step

`SEQUENCES.debug = ['read-thread', 'controller', 'factory-debug']`. Source `src/steps/factory-debug.ts`;
it has no task.

1. **Target thread:** the first Slack link in the mentioning message, else the first link in the current
   thread, else the current thread.
2. **Work package** (`buildDebugPackage`, `src/debug/package.ts`) in `<thread run dir>/debug-package/`:
   the request, the target thread, copies of its task files, task runs, work files and thread runs,
   `commits.json` and a README index. The current thread run's own directory is never copied.
3. **Checkout:** a detached worktree of the factory at `origin/<base>`, removed when the step ends,
   whatever the outcome.
4. **Agent:** read-only (Read, Glob, Grep plus a read-only `git` tool; no shell, no write, no Slack
   tool), `readRoots` the package, model `models.factory-debug` (default `opus`), also for its readers.
5. **Output** (`factoryDebugSchema`): `diagnosis` (non-empty, else abort), `evidence[]`, `nextSteps[]`,
   optional `fix { title, type: bug|feature|tweak, description }`. `fix` is proposed only when the evidence
   points to one cause in the factory's code, prompts, config or docs, a concrete change removes it, and
   the current commit does not already fix it. Size and risk do not decide it.
6. **Filing:** with `fix`, one task is created (`source` from the thread and mention, description = fix
   description plus the findings, log line `filed by factory-debug`). If a task with that `source`
   already exists, none is filed and it is recorded as `existing`.
7. **Artifact** `factory-debug`: diagnosis, evidence, nextSteps, fix, target, commits, `taskId?`,
   `existing?`, `costUsd`.
8. **Thread message:** `Status: <header>`, then `Diagnosis:`, `Evidence:` and `Next steps:` (empty
   sections left out), then the metrics summary. The header comes from `debugStatus(state)` and always
   starts `diagnosis found;`, followed by: `no fix proposed; no work underway.`; for a task filed now,
   that it is queued and the judge decides whether approval is needed; for an existing task, its state
   (`new`, `triaged` with or without `auto`, `in-progress`, `waiting`, `validation`, `done`, `blocked`,
   `discarded`). There is no "already exists" line; the header names the existing task. Returns `continue`.

An agent abort or error ends the step with that result.

## 4. Thread pipeline

`createThreadPipeline` (`src/pipeline/thread.ts`) treats a completed `debug` run like a `change` run that
filed the artifact's `taskId`: it posts the filed message and starts that task. Without a `taskId`
nothing else happens. A `debug` run does not start the thread's blocked, waiting or `auto: no` tasks.

## 5. Configuration

`models.factory-debug` (default `opus`) is the model of the step and its readers. `factory-debug` stays
in `AGENT_STEPS` but is not a guided step nor an overridable model step of a run order.
