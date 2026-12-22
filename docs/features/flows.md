# Flows and steps

A **flow** is the ordered list of steps a task runs. It lets the factory spend effort in proportion to
the change: a typo fix does not need a survey and a design sign-off, and a new abstraction should not
be built blind. The **judge** picks the flow, and you can override it.

Full contract: [docs/spec/04.2-pipelines.md](../spec/04.2-pipelines.md). Overview: the *Flows*
section of [README.md](../../README.md).

## The flows

| Flow | For | Steps |
|---|---|---|
| `one-shot` | Very straightforward changes with no product ambiguity | judge, prepare, implement, gates, prove, accept, review, open-pr, report |
| `solution` | New abstractions, core infrastructure, new dependencies, UX design, product ambiguity, matters of taste | adds survey, ideation, plan, sketch and their sign-offs before prepare |
| `investigate` | A question about the project | judge, investigate: the answer is posted with `path:line` sources; no branch, commit or PR |
| `revision` | Feedback, comments or merge conflicts on an open PR of a task in `validation` | judge, pr-checkout, revise, revision-checks, push-revision |

- `one-shot` keeps the project's size limits; `solution` allows larger changes (50 files, 5000 lines).
- `revision` pushes to the same PR branch without force, retries at most twice on failing checks, and
  leaves the task in `validation`.

## The judge

The `judge` step reads the request and decides the flow, the acceptance criteria and whether the task
runs automatically. Its value is that a person does not have to triage: obvious work goes straight
through, risky or ambiguous work gets design and sign-off first. For a task with an open PR it can
choose `revision`. Source: `src/steps/judge.ts`.

## The steps

| Step | What it does and why | Source |
|---|---|---|
| survey | Maps the code the task touches, so the design starts from facts | `src/steps/survey.ts` |
| plan | Turns request and survey into a design and a list of changes, for sign-off | `src/steps/plan.ts` |
| implement | An agent makes the change in an isolated worktree, to the criteria | `src/steps/implement.ts` |
| review | An independent reviewer checks the change against the criteria and returns findings | `src/steps/review.ts` |
| prove | Runs the project's checks and gathers evidence that each criterion holds | `src/steps/prove.ts` |
| open-pr | Commits, pushes and opens the pull request, with intent and evidence in the body | `src/steps/open-pr.ts` |

The runner that executes a flow's steps, skips those the flow does not list and rewinds on failures is
`src/pipeline/runner.ts`. Flow definitions (`FLOWS`) are in `src/types.ts`. Rationale for the design
steps: `SURVEY_SPEC.md`, `PLAN_SPEC.md`, `ROUTE_SPEC.md`.

## Exercising a flow

- Pin a flow in the task file before the run: `flow: one-shot`, `flow: solution`,
  `flow: investigate` or `flow: revision`. A flow set there stands; the judge does not override it.
- Ask in the thread: "one-shot FAC-7", or "run FAC-6 through the solution workflow".
- Mention the bot with a question ("How big is the button?") to get the `investigate` flow.
- Ask for changes on an open PR in the task's thread to start a `revision`.

## Acceptance criteria

- A task with `flow: one-shot` never runs survey, plan or ideation.
- A task with `flow: solution` runs the survey and plan before implement.
- An `investigate` run makes no branch, commit or pull request.
- A `revision` run leaves the task in `validation`.
