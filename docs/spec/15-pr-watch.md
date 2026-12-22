## 15. PR watching (FAC-8)

A project file may turn on a **PR watcher** with a `pr-watch` block (§8). Without the block nothing is watched. `factory slack` runs one watcher per project that has it, beside the GitHub issues poller (§3).

**Scope: the factory's own tasks only.** The watcher lists the repository's open pull requests (`gh pr list`, read-only, at most 100) every `interval-minutes` and acts on a pull request only when all of these hold: its head branch is `factory/<ID>-…` and it is not from a fork; task `<ID>` exists and belongs to this project; the newest `runs/<ID>/<n>/pr.json` names this pull request's URL; the task's `source` is a Slack thread. Every other pull request is ignored.

**Merged pull requests (FAC-50).** Each poll also lists the repository's merged pull requests (the same read-only listing with `--state merged`, the 100 most recent). A merged pull request sets its task to `done` when: its head branch is `factory/<ID>-…` and it is not from a fork; task `<ID>` belongs to this project and is in `validation`; the newest `runs/<ID>/<n>/pr.json` names this pull request's URL; and the task has no live run. The task log gets a `pr-watch: pull request <url> was merged — status done` line and the task's Slack thread (if any) one short note and the status reaction `:rocket:` (replacing `:mag:`; a failure to set it is logged and does not stop the rest). Open and closed-unmerged pull requests never do this. A task already `done` is skipped, so a second poll changes nothing. A failure to list the merged pull requests is recorded as `list merged: …` and one failing pull request as `<url>: …`; neither stops the rest of the poll, and a failed open listing does not skip the merged pass. It needs no setting beyond the `pr-watch` block and runs from the same automatic poll.

**Triggers.** Each open, non-draft pull request is classified in this order: `conflict` (GitHub reports a merge conflict); `checks-failed` (at least one failing check); `green` (no conflict, no failing and no pending check); otherwise `none` (unknown mergeability or pending checks are looked at again on the next poll). Only enabled triggers act.

**Workflows.** `revision` (default of `conflict` and `checks-failed`) writes a run order (`requestedBy: pr-watch`, with a request text naming the pull request and the failing checks, and the trigger's `instructions` as `guidance`), sets the task's flow to `revision` and starts it from `pr-checkout` (§4.2). `notify` (default of `green`) posts in the task's thread, with the `instructions` if any, and starts no run. `pr-review` (allowed on `green` only; a config with it on `conflict` or `checks-failed` is rejected) runs the PR review gate (§16) on the pull request, posts the outcome in the thread (merged, failed, or for an ineligible pull request the `notify` text plus the reasons) and is off unless a project sets it:

```yaml
pr-watch:
  green: { enabled: true, workflow: pr-review }
```

The task must be in `validation`, `auto: yes`, have no live run and no stop marker; otherwise it is left alone.

**Invocation cap.** Each trigger starts at most `max-invocations` workflows per pull request (default 3, per trigger overridable). A pull request is started at most once per head commit, so a run that is queued or that pushed nothing is not repeated on every poll. After the cap the watcher starts nothing for that pull request and trigger; it posts once in the thread and writes once to the task log. The counts are kept in `<home>/work/<ID>/pr-watch.json` (`{ url, triggers: { <trigger>: { count, lastHead, capped? } } }`); a pull request with a new URL starts at zero. The count is written before the workflow starts.
