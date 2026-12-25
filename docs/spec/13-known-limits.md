Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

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
- **`done` is set on merge only with `pr-watch`.** With the `pr-watch` block (§15) a merge, also one by the PR review gate (§16), sets the task `done` at the next poll. Without it, and for a merge older than the last 100 merged pull requests, the task stays `validation`. A task held by `after` (§4.6)
  still starts only when a person names it (*go FAC-32*).
- **A stop reaches a run in another process at its next step.** A controller stop interrupts an agent call at once only when the run is in the listener process; a run started by `factory retry` or `factory run` ends at its next step boundary.
- **Slack message length.** A message over Slack's limit is not split.
- **Queue persistence.** Mentions queued during a run are lost when the
  process stops on a signal. A drain requested by the watch (§14) records
  them in the deferred-mentions file instead. Mentions posted while no
  listener was connected are read back from channel history on the next
  start, at most 24 hours back (docs/specs/watch.md §3).
- **Dispatcher state.** Queued and waiting jobs are in memory only: a restart
  forgets the waiting set (a resumed waiting task counts as a new job), and a
  crash loses the queue (task files remain; mention again). If every ongoing
  job waits for input nothing starts: a deadlock until someone answers.
- **Pull request follow-up.** CI and conflicts are watched only when the project turns on `pr-watch`
  (§15). With `pr-watch` a merge sets `done` at the next poll; otherwise a task stays `validation` until a person changes it.
- **GitHub issues intake.** It polls: an issue is picked up at the next poll, up to
  `interval-minutes` after it gets the label, and a poll reads at most 100 issues. Edits to an issue after
  import are ignored. The GitHub CLI login of the host needs rights to create labels, edit and comment on issues.
- **Detail lines.** Each line of an abort detail in a thread message is cut at
  300 characters; the `ending` artifact holds the full text.
- **Interactive sessions (FAC-3).** The session agent has a shell in the factory checkout; the runner's
  guard is a rule, not a sandbox. It can push `session/*` branches and open pull requests through the harness tools `push_branch` and `open_pull_request` (rules, not a sandbox); its commits carry the checkout's git identity. It cannot merge: a person reviews and merges. A stop-sign reaction added while the listener is down is missed (asking
  in the thread still closes the session). A turn is bounded only by the project's step timeout, so a long
  turn delays the drain of an update; messages that arrive meanwhile are saved and run after the restart.
- **Scheduled jobs (FAC-71).** Schedules are UTC only. Times missed while the factory is down are not caught up. Job runs are one at a time and do not use the dispatcher. A job file change needs a restart. The token budget is checked after each model call, so a run can exceed it by one call.
