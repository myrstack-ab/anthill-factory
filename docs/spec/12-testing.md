Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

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
| Pipelines | every ending of §4.3, rewinds from gates, proof and review, re-runs on a later mention, `retry`, two tasks from one thread, the status reaction at each transition |
| Metrics | per-step values and totals, usage read from a fake SDK stream, `metrics.json` of stopped and aborted runs, a failed write, the message text |
| Web server | `GET /hello`, `GET /api/v1/overview`, `GET /api/v1/tasks/:id` (200, 404, traversal ids) with `readTaskDetail`, the task detail page and `fetchTask`, the UI files and headers through `fastify.inject` (no port), `readOverview` for every state, the dashboard components, `fetchOverview` and `buildUi`, config exit codes, the `web` config defaults and errors, the watch's second child: start, restart on update, crash backoff, stop |
| Slack channel | thread reading with pagination, the bot's own messages kept and marked `factory: true`, each message once, outgoing-text neutralising, live mentions, `postFiles`, status reactions (add, remove, idempotence, one emoji) |
| Scheduled jobs (FAC-71) | `test/jobs/`: schedule parsing and next run (UTC, rollovers, rejected input); job file validation and per-file rejection; a run with a scripted runner (outcome tools, worktree and branch, protected-path refusal, mandatory outcomes, the Slack report, halt on budget, resume); the scheduler with `FakeTimers`; the runner's token budget; the controller's `resume_job_run`; `check-config` reporting a bad job file |
| Route | plan fields decided and undecided, the `sketch ⇒ signoff` rule; sketch count check, retry and slot; sign-off on each decision, the rounds limit, the reminder; a fake run sketch → suspend → mention → approve → PR |

Not covered by tests, verified only by live runs: the Claude Agent SDK binding
(`agents/runner.ts`) apart from its usage metering and schema retry, pushing
and opening a pull request (`git/github.ts`), and the Slack connection and event delivery.
