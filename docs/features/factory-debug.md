# Factory debug

Ask the factory to diagnose what went wrong in an earlier interaction with it — a failed run, a wrong
answer, a stuck task — and get an evidence-backed diagnosis in the thread, with a fix task filed when
a change to the factory is warranted. Available only in the `anthill-factory` project.

## Value

- Turns "why did that run fail?" into a diagnosis with sources (package files, `path:line`, commits)
  instead of manual log digging.
- Closes the loop: a clear single cause in the factory's own code, prompts, config or docs becomes an
  ordinary change task, triaged by the `judge` like any other.
- Safe: the debugger is read-only (no shell, no writes, no Slack tool).

## How to exercise it

In the `anthill-factory` channel, mention the bot and ask it to diagnose a run, for example:

> @factory diagnose what went wrong in this thread

or with a Slack link to the thread in question. The controller answers `then: debug`, and the
`factory-debug` thread step runs. The reply in the thread:

```
Status: diagnosis found; <fix state>

Diagnosis: …
Evidence:
- …
Next steps:
- …
```

If a fix is proposed, a task is filed and run like any filed change; asking again about the same thread
reports the existing task rather than filing a second one. In any other project the controller cannot
choose `debug`; those projects use `product-debug`.

## How it works, briefly

1. The controller picks `debug` (factory project only).
2. The step finds the target thread: first link in the mention, else in the thread, else this thread.
3. It builds a work package (request, thread, task files, runs, commits) and checks out the factory at
   `origin/<base>`.
4. A read-only agent produces `diagnosis`, `evidence`, `nextSteps` and optionally `fix`.
5. With `fix`, one task is filed; the thread pipeline posts it and starts its run.

## Key files

- `src/steps/factory-debug.ts` — the thread step, output schema, filing, status header.
- `src/steps/product-debug.ts` — the read-only counterpart for every other project.
- `src/debug/package.ts` — target thread resolution and the work package.
- `src/runs/diagnosis.ts` — reads what a task's earlier runs left behind, the run data a diagnosis rests on.
- `src/steps/controller.ts`, `src/factory-project.ts` — the factory-only gating.
- `src/pipeline/thread.ts` — starts the filed fix task.
- `src/prompts/factory-debug.md` — the agent prompt.

Spec: [docs/specs/factory-debug.md](../specs/factory-debug.md).

## Acceptance criteria

- In `anthill-factory` the controller can answer `then: debug`; elsewhere it cannot, and the step aborts.
- The message opens with `Status:` and always carries a non-empty diagnosis.
- A proposed fix files exactly one task per debugged thread and mention.
- The debugger never writes and its package never contains the current run.
