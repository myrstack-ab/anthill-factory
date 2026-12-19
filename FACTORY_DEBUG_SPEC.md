# Factory debug — specification

Part of the [Anthill Factory specification](FACTORY_SPEC.md). Applies only to the factory's own
project, `anthill-factory`.

## 1. What it is

`debug` is a request type of the router (FACTORY_SPEC §4.2), next to `change`, `question` and
`controller`. A person mentions the bot in the `anthill-factory` channel and asks it to debug or
diagnose what went wrong in an interaction with the factory in a Slack thread: a failed run, a wrong
answer, a stuck task. They point at the thread with a Slack link, or mean the thread they write in
("this thread").

The router decides the outcome the person wants (a diagnosis); the `factory-debug` thread step
produces it. When the diagnosis calls for a change to the factory, the step files an ordinary change
task carrying the diagnosis, and that task runs like any other: `judge` decides its criteria, `auto`,
flow and route.

Division of labour:

| Step | Decides |
|---|---|
| `router` | The kind of outcome: a change, an answer, operating a filed task, or (factory only) a diagnosis. |
| `factory-debug` | What went wrong, the evidence, and whether a change to the factory is warranted. |
| `judge` (of a filed fix task) | How to bring the change about: criteria, `auto`, `one-shot`/`solution`, sketches. |

## 2. Factory-only gating

`isFactoryProject(project)` (`src/factory-project.ts`) is true only for the project named
`anthill-factory`. `requestTypesFor(isFactory)` lists the request types the router may answer:
every type in `REQUEST_TYPES` for the factory, all but `FACTORY_ONLY_REQUEST_TYPES` (`debug`)
elsewhere. This is the only gate:

- The router's prompt describes `debug` only in the factory project (prompt variable
  `{{factoryTypes}}`, empty elsewhere), and its output schema (`routerSchemaFor(isFactory)`) accepts
  `debug` only there. An answer outside `requestTypesFor` is treated like an invalid answer (the
  router's fallback type).
- The `factory-debug` step aborts with `request type debug does not exist in this project` when it
  runs in another project.

No flow, task field, controller tool or run order knows about debugging.

## 3. Router

`SEQUENCES.debug = ['read-thread', 'router', 'factory-debug']`.

Router rule (factory only): `debug` — the request asks to debug or diagnose what went wrong in an
interaction with the factory in a Slack thread (a link to a thread, or "this thread"): a failed run, a
wrong answer, a stuck task, unexpected behaviour. A question about the factory's code that does not
concern a specific interaction is `question`; a request to change how the factory behaves is `change`;
a request to re-run or operate a filed task is `controller`.

## 4. The `factory-debug` thread step

Source: `src/steps/factory-debug.ts`, created by `createFactoryDebugStep({ remote? })`, listed in
`threadSteps()` after `investigate`. It has no task (`ctx.task` is undefined).

1. **Gate.** Not the factory project → `abort` (§2).
2. **Target thread.** The first Slack thread link (`threadFromLink`, `src/debug/package.ts`) in the
   mentioning message (`triggerMessage(thread, ctx.mentionTs)` from `src/steps/router.ts`), else the
   first link in any message of the current thread, else the current thread itself.
3. **Work package.** `buildDebugPackage` writes `<thread run dir>/debug-package/`:
   `request.md` (the mentioning message verbatim), `thread.json` and `thread.md` (the target thread,
   read through `ctx.channel`), `data/` (copies of the target thread's task files `tasks/<ID>.md`, their
   `runs/<ID>/**` and `work/<ID>/**`, and every thread run directory `runs/threads/<ts>/**` whose `<ts>`
   is the target's thread ts or the ts of one of its messages), `commits.json` (the factory commit of
   each copied run from its `factory.json`, and the current one) and a `README.md` index. The current
   thread run's own directory is never copied (`skipRun`, its path relative to the factory home), so the
   package never contains itself.
4. **Checkout.** `cloneAtBase(ctx, remote)` (`src/steps/judge.ts`) gives a detached worktree of the
   factory repository at `origin/<base>`; it is removed when the step ends, whatever the outcome
   (`removeWorktree`, as the thread-level `investigate` does).
5. **Agent.** `callAgent` with `step: 'factory-debug'`, `access: 'read'` (Read, Glob, Grep), `cwd` the
   worktree, `readRoots: [packageDir]`, `tools: [createGitReadTool(worktree)]` (read-only git, no
   shell), `readers: { model: stepModel(ctx.factory, 'factory-debug') }`, model `models.factory-debug`
   (default `opus`). No write tools, no Slack tool. Prompt: `src/prompts/factory-debug.md`, vars
   `projectVars`, `request` (the mentioning message as a data block), `package` (the README index as a
   data block), `packageDir`.
6. **Output** (`factoryDebugSchema`):

   ```ts
   {
     diagnosis: string;          // what went wrong and why; non-empty after trim, else abort
     evidence: string[];         // facts with their source: package file, path:line, commit
     nextSteps: string[];        // suggestions for a person; may be empty
     fix?: {                     // present only when a change to the factory is warranted
       title: string;            // a task title
       type: 'bug' | 'feature' | 'tweak';
       description: string;      // the change request: what to change, where, which test shows it
     };
   }
   ```

   The agent proposes `fix` when the evidence points to one cause in the factory's code, prompts,
   config or docs, a concrete change removes it, and the current commit does not already fix it. It
   leaves `fix` out when the cause is uncertain, lies outside the factory, or is already fixed; then
   `nextSteps` says what a person could do. Size and risk do not decide it: the filed task's `judge`
   chooses `one-shot` or `solution` and `auto`.
7. **Filing.** With `fix`, the step creates one task (`ctx.tasks.create`): `title`, `type`,
   `project: ctx.project.name`, `source: taskSource(ctx.thread, ctx.mentionTs ?? ctx.thread.threadTs)`,
   `description`: `fix.description`, a blank line, then the findings text (`Diagnosis: …`,
   `Evidence:` bullets, `Debugged thread: <channel>/<threadTs>`). It appends the log line
   `filed by factory-debug`. When a task with that `source` already exists, nothing is filed and its id
   is recorded as `existing`.
8. **Artifact** `factory-debug` (`FactoryDebugArtifact`): `diagnosis`, `evidence`, `nextSteps`, `fix?`,
   `target`, `commits` (from the package), `taskId?` (filed), `existing?`, `costUsd`.
9. **Thread message.** The step posts `debugMessage(output, existing)` + `metricsSummary(ctx.metrics)`:

   ```
   Diagnosis: <diagnosis>

   Evidence:
   - <item>

   Next steps:
   - <item>
   ```

   Empty sections are left out; with `existing` a last line `A task for this already exists: <ID>.`
   is added. The step returns `continue`.

An agent abort or error ends the step with that result (the thread pipeline posts
`Could not process this thread: factory-debug — <reason>`).

## 5. Thread pipeline

`createThreadPipeline` (`src/pipeline/thread.ts`) treats a completed `debug` run like a completed
`change` run that filed the artifact's `taskId`: it posts `filedMessage` for it and starts its task run
(dispatcher or inline). Without a `taskId` nothing else is posted or started. A `debug` run does not
start the thread's blocked, waiting or `auto: no` tasks.

## 6. Configuration

`models.factory-debug` (default `opus`) is the model of the step's agent and of its reader agents.
`factory-debug` stays in `AGENT_STEPS` (it has a prompt file); it is not a guided step and not an
overridable model step of a run order, because it never runs inside a task.

## 7. Tests

- Router: in a project named `anthill-factory` the schema accepts `debug` and the prompt contains the
  `debug` rule; elsewhere neither, and a `debug` answer from a fake agent falls back.
- `requestTypesFor(true)` is `REQUEST_TYPES`; `requestTypesFor(false)` lacks `debug`.
- Step: aborts outside the factory; target resolution (link in mention, link in thread, current
  thread); package excludes the current run directory and includes earlier thread runs of the target;
  agent request has access `read`, the git tool, readRoots with the package, readers on the
  `factory-debug` model; no `fix` → message posted, no task, artifact without `taskId`; `fix` → task
  created with source, description, log line, artifact `taskId`; existing source → no second task;
  empty diagnosis → abort; worktree removed in every case.
- Thread pipeline: a `debug` run with a filed task posts the filed message and runs the task; without
  one it starts nothing.

## 8. Implementation transition (from the FAC-23 `factory-debug` flow)

This section instructs the change from the previous design, where `judge` picked a `factory-debug`
task flow. Delete it once implemented.

Already done: `src/types.ts` (no `factory-debug` flow, no `fixStep`, `REQUEST_TYPES` has `debug`,
`SEQUENCES.debug`), `src/factory-project.ts` (`requestTypesFor`, `FACTORY_ONLY_REQUEST_TYPES`;
`flowsFor`, `flowRefusal`, `FACTORY_ONLY_FLOWS` removed).

**Slice A — remove the flow (code and tests only, no docs):**
- `gates.ts`, `prove.ts`, `review.ts`: rewind to `'implement'` instead of `fixStep(...)`.
- `src/pipeline/task.ts`: drop `createFactoryDebugStep` from `taskSteps()`; `codeStands` and the
  `includes` filter use `'implement'`; drop the `fixStep` import. Keep the `factory` artifact per run.
- `src/steps/judge.ts`: remove `judgeSchemaFor`, `FACTORY_FLOWS_TEXT`, the `factoryFlows` var, the
  `isFactory` parameters and the `flowRefusal` stop; use `judgeSchema`; signatures
  `planFieldsText(task, limits?, prUrl?)` and `judgeVars(ctx, task, messages, prUrl?)`; flows listed
  for size limits come from `FLOW_NAMES`. `src/prompts/judge.md`: remove the `{{factoryFlows}}` line.
- `src/steps/controller.ts`: remove every `isFactory` parameter and the factory gating
  (`updatableFor`, `decisionSchemaFor`, `resumeShapeFor`, `resumeSchemaFor`, `decisionProblems`,
  `createControllerTools`, `buildControllerCall`, `flowsText`) in favour of `FLOW_NAMES`; keep the
  exported names callers and tests use, minus the parameter.
- `src/tasks/store.ts`: remove the two `flowRefusal` checks.
- `src/work/order.ts`: remove `factory-debug` from `OVERRIDABLE_MODEL_STEPS`.
  `src/agents/prompt.ts`: remove it from `GUIDED_STEPS` (keep it in `AGENT_STEPS`).
- Tests: drop the factory-debug flow cases from `test/steps/judge-route.test.ts`,
  `test/steps/controller.test.ts`, `test/tasks/store.test.ts`, `test/pipeline/task.test.ts`; update
  call signatures; rewrite `test/factory-project.test.ts` for `requestTypesFor`.

**Slice B — the router type and the thread step (code, tests and all docs):**
- `src/steps/router.ts` and `src/prompts/router.md` (§2, §3).
- `src/steps/factory-debug.ts` rewritten as the thread step (§4); `src/debug/package.ts`
  (`request: { text }` in place of title/description, `exclude` replaced by `skipRun`, thread run dirs
  per §4.3); `src/prompts/factory-debug.md` rewritten: read-only diagnosis, the `fix` proposal rules,
  no editing; keep its untrusted-data and package-reading guidance.
- `src/pipeline/thread.ts` (§5, `threadSteps`).
- Tests: `test/steps/factory-debug.test.ts`, `test/debug/package.test.ts`, `test/steps/router.test.ts`,
  `test/pipeline/thread.test.ts` (§7).
- Docs, all stating what the design is: `docs/spec/04.2-pipelines.md` (router table gains `debug`;
  the `factory-debug` paragraph describes the thread step and links this spec; remove the
  `factory-debug` row from the flow table and from the flow sentence), `FACTORY_SPEC.md` (index row
  4.2 flows list; add this spec to the index if the index lists sub-specs), `docs/spec/05-task-model.md`
  (flow comment without factory-debug), `docs/spec/06-factory-home.md` (the debug package lives in the
  thread run directory), `docs/spec/08-configuration.md`, `docs/spec/09-agents.md` (the agent row:
  access read, git tool, readers, output per §4.6), `README.md` (the factory-debug paragraph: a request
  type of the router, not a flow).
