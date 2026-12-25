## 17. Scheduled jobs (FAC-71)

A scheduled job is an agent loop that runs on a schedule, on one project, and ends by calling outcome tools: open a pull request, file follow-up tasks, report to Slack. Uses: benchmarks, feature-gap analysis, review of submitted feedback. The code is `src/jobs/`. The scheduler starts in `factory listen` (`factory slack`); with no job files nothing changes.

### Job files

A job is a markdown file `projects/<project>/jobs/<job>.md`, beside `projects/<project>.yml` (the directory of `factory.yml`). The job name is the file name without `.md`. The factory's own jobs are in `projects/anthill-factory/jobs/`. The path is protected (`projects/**`), so no agent, a job included, can change a job; a person changes it and restarts the factory (jobs load at start).

```markdown
---
schedule: daily            # hourly | daily | weekly | 5-field cron, UTC
tools: [read, edit, shell] # subset of read | edit | shell; default [read]
outcomes:                  # at least one; only listed outcomes get a tool
  open_pr: optional        # mandatory | optional
  file_task: optional
  report: mandatory
token-budget: 300000       # positive integer: tokens in + out of the run
model: sonnet              # optional; default models.implement
---
Instruction to the agent …
```

The body is the instruction; it must not be empty. It is trusted (only a person can write the file) and goes into the prompt as the instruction itself. The frontmatter is a strict object: an unknown key is an error.

**Tools.** The agent's access is the smallest level covering the list: `shell` gives shell, edit and read tools (`write`), `edit` gives edit and read tools (`files`), `read` gives read tools, an empty list gives none. The shell is git read-only (no `git push`, no GitHub CLI, no remote changes) and the agent has no `github` tool. It sees only its own run's worktree of its own project.

**Validation.** On load each file is validated: the schedule, tools, outcomes (names `open_pr`, `file_task`, `report`; levels `mandatory` or `optional`), budget and body. An invalid file is rejected and reported with its file and key; the other jobs still load. A job whose project has no channel in `slack.channels` is rejected. `factory listen` logs each rejected file to stderr at start; `factory check-config` reports them and exits 2.

### Schedule syntax (UTC)

`hourly` (`0 * * * *`), `daily` (`0 0 * * *`), `weekly` (`0 0 * * 0`, Sunday), their aliases `@hourly`, `@daily`, `@weekly`, or a 5-field cron expression: minute 0-59, hour 0-23, day of month 1-31, month 1-12, day of week 0-7 (0 and 7 are Sunday). A field takes `*`, `n`, `a-b`, `*/s`, `a-b/s` and comma lists. Names (`mon`, `jan`), other field counts, out-of-range values, zero steps and descending ranges are rejected, and so is a schedule that never fires (`0 0 30 2 *`). When both day of month and day of week are restricted a day matches if either matches (standard cron). **All times are UTC.** `nextRun` returns the first matching minute strictly after a time.

### The scheduler

A tick runs at start and then 60 s after the previous tick ends. A tick queues each job whose next time has come (a job still queued or running is skipped), takes resume orders (below), then runs the queue **one run at a time**. A run in flight delays the next tick. Missed times while the factory is down are not caught up (§13).

### A run

Run id `<project>.<job>.<YYYYMMDDTHHmm>` (UTC). The harness opens a thread in the project's Slack channel (`Scheduled job <project>/<job> started (run <id>)`), makes a worktree `<home>/worktrees/<id>` on a new branch `factory/job-<job>-<stamp>` from `origin/<base>`, and runs the agent there (step `job`, `src/prompts/job.md`, git read-only, a session of its own). State is in `<home>/jobs/runs/<id>/`: `run.json`, `transcript.jsonl`, `pr-body.md`, and `resume.json` while a resume order waits.

### Outcome tools

Only the outcomes listed in the frontmatter get a tool. Each records its call in `run.json` at once.

- `open_pr(title, body)`: commits the worktree, applies the structural gates (non-empty, size limits, protected paths, no deleted test files), refuses a branch that does not start with `factory/job-` or is the base, `main` or `master`, pushes the branch and opens a pull request `<job>: <title>` against the project's base. A second call pushes more commits to the same pull request: one run opens at most one. With `dry-run` nothing is pushed and the pull request is recorded as `not pushed, dry run`. Every change a job makes reaches the repository only through this pull request; the base branch is never pushed.
- `file_task(title, type, description)`: creates a task (status `new`, source `job:<run id>`). It is not started: the report lists the ids, so a person can start them.
- `report(text)`: stores the agent's own report; the last call wins. The harness posts it.

At the end of the run the harness checks that every `mandatory` outcome was called. If not, the run is `failed` with `mandatory outcome(s) not done: …`. A skipped `optional` outcome is fine.

### The report

At the end of every run but a halted one the harness posts in the run's thread: the title line with the status, `PRs opened:` (URLs or `none`), `Tasks filed:` (ids or `none`), then the failure (when there is one), then, after a `---` line, the agent's own report when it gave one.

### Token budget, halt and resume

`token-budget` limits the tokens (input incl. cache plus output) of the assistant messages of the run, the readers' included, counted once per model message. The check runs after each model message, so a run can exceed the budget by up to one model call. When the total is greater than the budget the runner stops the run and the harness sets the status `halted`, keeps the worktree and the session, and posts `Run <id> halted: token budget of N exceeded (M used).` with the PRs and tasks so far, and a request to ask in the thread for a resume. Any other runner error or abort fails the run, and the failure is reported.

**Resume.** A person asks the factory in that thread to resume the run and gives (or approves) a new budget. The controller's `resume_job_run(tokenBudget)` tool (§4.2) refuses unless the thread has a halted run, and writes `resume.json` (`tokenBudget`, `requestedBy`, `at`). The next scheduler tick (within a minute) deletes the order and resumes the run in its worktree: same session (`resume`), the new budget, and the PRs and tasks of the earlier part kept. It ends like any run, with the same report. A resume that fails (the session is gone) fails the run.

### Cleanup

The worktree is removed when the run is `done` or `failed`; the branch is kept. A halted run keeps its worktree until it is resumed.
