# Anthill Factory — Specification

The design contract of the factory: what it does, how runs, steps, tasks, verification, configuration and agents work.
The text lives in one file per section under `docs/spec/`; section numbers (`§4.5`) are stable addresses — find one below and open its file.

| § | Topic | File | What it covers (one line) |
|---|---|---|---|
| 1 | Purpose | [01-purpose.md](docs/spec/01-purpose.md) | What the factory does: Slack feedback in, verified pull requests out |
| 2 | Principles | [02-principles.md](docs/spec/02-principles.md) | Design rules: the harness decides the sequence, agents do bounded work, evidence over claims |
| 3 | Trigger and Slack behaviour | [03-trigger-and-slack.md](docs/spec/03-trigger-and-slack.md) | `app_mention` handling, trigger rules (`slack.triggers`: top-level messages matching a regex start a workflow, `message.*` events), status reactions, thread reading and replies, button clicks (`block_actions`), factory online/offline messages in project channels, GitHub issue intake by polling (`github-issues`) and import of one issue on request, bypassing the label, `/feedback` reports (a mention starting with `/feedback` stores a report folder and starts no run) |
| 4 | Runs, steps and outcomes | [04.1-step-contract.md](docs/spec/04.1-step-contract.md) | Section heading; content is in §4.1–§4.5 |
| 4.1 | Step contract | [04.1-step-contract.md](docs/spec/04.1-step-contract.md) | The `Step` interface, `RunContext`, `StepResult` outcomes |
| 4.2 | Two pipelines | [04.2-pipelines.md](docs/spec/04.2-pipelines.md) | The controller as the single entry point and control plane of every mention (a Sonnet agent loop of at most 30 turns with read tools and tools to read tasks, runs, run outputs, task logs and GitHub issues, to file, resume, stop and close tasks; it does no work itself and answers questions about factory and task state, not application code) and its follow-on request types (`then`: `change`, `question`, `session`; `debug` in `anthill-factory`, [FACTORY_DEBUG_SPEC.md](FACTORY_DEBUG_SPEC.md); `product-debug` in every other project, mutually exclusive with `debug`), flows (`one-shot`, `solution`, `investigate`, `revision`), thread pipeline, controller tools (file tasks, operate tasks and report on open tasks, ongoing runs and their pull requests; stops a running task and sets it blocked until a controller request resumes it; shuts the factory watch down after a deterministic "yes" confirmation), judge, run order, task pipeline steps |
| 4.3 | How a run ends | [04.3-how-a-run-ends.md](docs/spec/04.3-how-a-run-ends.md) | Table of run endings: producer, task status, thread message |
| 4.4 | Metrics | [04.4-metrics.md](docs/spec/04.4-metrics.md) | `src/metrics.ts` facade and the `metrics.json` shape per run |
| 4.5 | Route: plan, sketches and sign-off gates | [04.5-route-plan-sketches-sign-off.md](docs/spec/04.5-route-plan-sketches-sign-off.md) | `survey` and the brief, the intent and the `ideation` stage (with `intent-sign-off`), `plan`, revision rounds, session strategies, plan fields, unsupervised mode, sign-off gates, `sketch`, references, pictures; brief/spec/sign-off/sketches templates |
| 4.6 | Several tasks in one thread | [04.6-several-tasks-in-a-thread.md](docs/spec/04.6-several-tasks-in-a-thread.md) | Which task a mention starts (task id or message link), the "which one" reply, `after` ordering and holds, the options chosen and why |
| 4.7 | Interactive sessions | [04.7-interactive-sessions.md](docs/spec/04.7-interactive-sessions.md) | `session` request type: an agent bound to a Slack thread that gets every message of the thread with the sender's name, with shell, file and factory tools; closes on request, after 30 idle minutes or on a stop-sign reaction; saved across restarts and updates (`request_update`) |
| 5 | Task model | [05-task-model.md](docs/spec/05-task-model.md) | The `tasks/<ID>.md` file: frontmatter fields and body sections |
| 6 | Factory home | [06-factory-home.md](docs/spec/06-factory-home.md) | Runtime state layout under `home`: tasks, runs, work directories, slots, feedback reports (`feedback/`, handled ones in `feedback/archive/`) |
| 7 | Verification | [07-verification.md](docs/spec/07-verification.md) | The three verification questions and their mechanisms |
| 7.1 | Acceptance criteria | [07-verification.md](docs/spec/07-verification.md) | Criteria written by `judge` and their methods (`test`, `inspect`, `human`, ...) |
| 7.2 | Gates (harness) | [07-verification.md](docs/spec/07-verification.md) | Baseline and gate runs of install/build/lint/test |
| 7.3 | Red/green proof (harness) | [07-verification.md](docs/spec/07-verification.md) | Proving tests fail without the change and pass with it |
| 7.4 | Review (agent) | [07-verification.md](docs/spec/07-verification.md) | The fresh-context reviewer: input, verdicts, findings |
| 7.5 | Verification report | [07-verification.md](docs/spec/07-verification.md) | `report.md`: the PR body and the task's evidence |
| 8 | Configuration | [08-configuration.md](docs/spec/08-configuration.md) | `factory.yml` (incl. `dispatch` limits, `slack.triggers` and remote `mcp` servers) and `projects/<name>.yml` (incl. `pr-watch`): keys, defaults, validation |
| 9 | Agents | [09-agents.md](docs/spec/09-agents.md) | Agent steps: access levels, structured outputs, reader agents, `AgentRunner` interface |
| 9.1 | Claude Agent SDK binding | [09.1-claude-agent-sdk-binding.md](docs/spec/09.1-claude-agent-sdk-binding.md) | `AgentRunner` on the SDK `query()`: tools, permissions, remote MCP servers, sessions, abort |
| 10 | Planned steps | [10-planned-steps.md](docs/spec/10-planned-steps.md) | Steps the contract is sized for but not built yet |
| 11 | Technology and layout | [11-technology-and-layout.md](docs/spec/11-technology-and-layout.md) | Runtime, dependencies, `exec` helper, source tree, core interfaces |
| 12 | Testing | [12-testing.md](docs/spec/12-testing.md) | Test suite scope, `npm test`, `npm run typecheck`, fakes |
| 13 | Known limits | [13-known-limits.md](docs/spec/13-known-limits.md) | Accepted gaps: no sandbox, flaky tests, re-runs, queue persistence, dispatcher deadlock, PR follow-up |
| 14 | Watch | [14-watch.md](docs/spec/14-watch.md) | `npm run watch`: keep the listener on the newest verified upstream commit; its web server serves the dashboard, `GET /api/v1/overview` and the task detail endpoint `GET /api/v1/tasks/:id` with a detail page |
| 15 | PR watching | [15-pr-watch.md](docs/spec/15-pr-watch.md) | `pr-watch` project block: the factory's own open pull requests are classified (conflict, failed checks, green) and start a workflow (`revision` or `notify`), at most `max-invocations` times per pull request and trigger; per-trigger instructions |
