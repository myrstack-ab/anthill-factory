# Watch (self-updating run): contract

`factory watch` runs the Slack listener as a child process and keeps it on the newest *verified*
version of the factory's own checkout. Started and stopped by hand; no service manager. Product
view: [features/watch.md](../features/watch.md). The rest: [FACTORY_SPEC.md](../../FACTORY_SPEC.md).

## 1. Processes

```
npm run watch [-- --config <factory.yml>]
  └─ watch process  (src/watch/*.ts)   polls the remote, verifies, updates, restarts
       ├─ listener  (factory slack)    child with an IPC channel
       └─ web server (src/web/cli.ts)  child with an IPC channel
```

- Watch and children talk over IPC only: on Windows a signal to a child is a hard kill.
- The listener's run and error lines go to `<home>/logs/factory.log`; only its startup line, errors
  before the log opens and Node's crash print reach the terminal.
- **Web server** ([admin-gui.md](../features/admin-gui.md)): read-only, no Slack tokens, UI bundled
  in memory (a failed bundle exits 1), listens on `web.host`:`web.port` (default `127.0.0.1:4280`).
  No login, HTTPS or allowed origin, so a non-loopback host logs a warning. It sends `ready` once
  listening and `drained` after `drain`, then exits 0; it exits when IPC closes (no orphans).
- Both children: an unrequested exit restarts with backoff (5 s doubling, max 5 min; 10 min up resets
  it). For the web server exit 2 is retried too: a broken web server never stops the listener.
  Listener exit 2 five times in a row: the watch exits 2. A web drain not ended after 10 s is killed.

## 2. Listener drain (IPC)

On `{ type: 'drain' }` the listener stops starting runs, lets the run in flight finish, appends
queued and newly arriving mentions to `<home>/deferred-mentions.jsonl`, then stops Slack, sends
`drained` and exits 0. No drain timeout: a run ends within its own step limits.

- **Why Slack stays connected while draining:** a mention posted during a long run is recorded, not lost.
- After a person confirms a shutdown in Slack (`shutdown_factory`) the listener sends `shutdown`;
  the watch handles it as SIGTERM (§5). The listener does not wait for the drain, which waits for the
  run that sent it. With no parent it stops as on SIGINT.

## 3. Deferred mentions and catch-up

At start the listener reads and removes the deferred file and queues its mentions ahead of new
arrivals without acknowledging them again; an unparseable line is logged and skipped.

**Catch-up.** Socket Mode delivers only to an open connection, so events posted while no listener ran
may never arrive. The listener keeps `<home>/slack-intake.json` (last time known connected, newest
1000 message keys for the duplicate check). On start it reads each bound channel's history from two
minutes before that time (at most 24 h) and handles human messages that mention the bot or match a
trigger rule and were never taken in. Seen keys, bots, edits and own posts are ignored, so a late
event runs once.

## 4. Update cycle

Checked at start, then every `watch.interval-minutes` (default 5), never overlapping.

1. `git fetch` upstream (`@{u}`). No upstream, detached HEAD, fetch failure, `HEAD` equal to `@{u}`,
   diverged/behind, uncommitted tracked changes, or an already refused sha: log, skip.
2. **Verify** before touching the running factory: a temporary detached worktree at `@{u}` runs
   `npm ci`, typecheck, tests and `check-config` *without* the GitHub App, Slack and model
   credentials the watch holds, so it behaves like a fresh checkout. Failure: refuse the sha (log
   `<home>/watch/refused/<sha>.log`), notify. `check-config` refuses a broken config here rather
   than leaving a listener that exits 2.
3. **Drain** the listener and wait for exit; then drain the web server.
4. **Update**: `git merge --ff-only <verified sha>` (even if `@{u}` moved on), plus `npm ci` if the
   lockfile changed. Failure: notify, restart on what the checkout holds; the next cycle retries.
5. **Restart** listener and web server (also after a failed apply) and notify `updated <old> → <new>`.

Verifying before draining keeps a bad commit from ever interrupting the running factory; draining
before merging keeps in-flight work on the code it started with. A change to `src/watch/` takes
effect only when the watch is started again; the listener always runs new code, and loads config
afresh at each start.

## 5. Stopping and single instance

First SIGINT/SIGTERM stops update checks, waits for the listener (on SIGTERM alone the watch sends
`drain`) and any check in flight, does not restart, exits 0. A second Ctrl+C kills the listener and
exits 1. Shutdown from Slack is handled as SIGTERM; queued work resumes at the next start.
`<home>/watch/watch.lock` (pid, start time) refuses a second watch (exit 2); a stale lock is replaced.

## 6. Notification

With `watch.notify` and `SLACK_BOT_TOKEN` the watch posts via plain `fetch` to `chat.postMessage`:
updated, refused, update failed. A failed post is ignored.

**Stuck alerts** (`src/watch/health.ts`) cover skips that block all later updates until someone acts
(`git-failed`, `detached`, `no-upstream`, `diverged`, `dirty`, `fetch-failed` after 3 cycles):
entering the state posts `not updating — <detail>. To fix: <remedy>.`, staying repeats every 24 h,
the first clear cycle posts `updating again`. A new watch starts with no state. A child crashing 3
times in a row posts once per streak.
