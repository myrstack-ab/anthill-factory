# Watch (self-updating run): contract

`factory watch` runs the Slack listener as a child process and keeps it on the newest *verified*
version of the factory's own checkout. It is started and stopped by hand in a terminal and needs
no service manager. Product view: [features/watch.md](../features/watch.md). The rest of the
factory: [FACTORY_SPEC.md](../../FACTORY_SPEC.md).

## 1. Processes

```
npm run watch [-- --config <factory.yml>]
  └─ watch process  (src/watch/*.ts)   polls the remote, verifies, updates, restarts
       ├─ listener  (factory slack)    child with an IPC channel
       └─ web server (src/web/cli.ts)  child with an IPC channel
```

- Children are started from the checkout root with `node --import tsx ...`, stdio inherited plus
  `ipc`. Watch and children talk over IPC only: on Windows a signal to a child is a hard kill.
- The watch logs `<ISO time> watch: <text>`.
- **Web server** (Fastify, `src/web/`; see [features/admin-gui.md](../features/admin-gui.md)):
  read-only, never writes tasks or runs, gets no Slack tokens. Serves `GET /hello`,
  `/api/v1/overview`, `/api/v1/tasks/:id` (404 `ApiError` for an unknown or malformed id, checked
  against `<prefix>-<n>` before any file access) and the React UI at `/`, bundled in memory at start
  (a failed bundle exits 1). Listens on `web.host`:`web.port` (default `127.0.0.1:4280`). It has no
  login, HTTPS or allowed origin; these are needed before exposing it beyond loopback, and a
  non-loopback host logs a warning.
- The web server sends `ready` once listening and `drained` after a `drain`, then exits 0. It also
  exits when the IPC channel closes (no orphans). Port in use exits 1; configuration error exits 2.
- Both children are supervised alike: an unrequested exit restarts with backoff (5 s doubling, max
  5 min). For the web server exit 2 is retried too: a broken web server never stops the listener.
  A web drain not ended after 10 s is killed.

## 2. Listener drain (IPC)

With an IPC channel the `slack` command accepts `{ type: 'drain' }`: stop starting runs, let the run
in flight finish, append queued and newly arriving mentions to the deferred-mentions file (§3),
then stop Slack, send `{ type: 'drained' }` and exit 0. There is no drain timeout: a run ends within
its own step limits.

- **Why the Slack connection stays open while draining:** a mention posted during a long run is
  recorded instead of lost.
- The listener sends `{ type: 'ready' }` once listening; the watch sends `drain` only after it (an
  earlier request is held).
- The listener sends `{ type: 'shutdown' }` after a person confirmed a factory shutdown in Slack
  (FACTORY_SPEC §4.2, `shutdown_factory`). The watch handles it as SIGTERM (§5). The listener does
  not wait for the drain, which waits for the run that sent it. With no parent it stops as on SIGINT.
- SIGINT/SIGTERM keeps its plain meaning for a listener: finish the run and queued mentions, exit.
  A signal during a drain leaves the drain to finish.

## 3. Deferred mentions and catch-up

`<home>/deferred-mentions.jsonl`: one JSON `Mention` per line. At start the listener reads and
removes it, then queues the mentions in file order ahead of new arrivals, without acknowledging
them again; an unparseable line is logged and skipped. Queued task jobs go to
`deferred-tasks.jsonl` (see [14-watch.md](../spec/14-watch.md)).

**Catch-up after downtime.** Socket Mode delivers only to an open connection, so events posted while
no listener ran may never arrive. The listener keeps `<home>/slack-intake.json`: last time known
connected (written after catch-up, every minute, and on close) and the newest 1000 message keys
(`<channel>/<ts>`) that seed its duplicate check. On start it reads each bound channel's history from
two minutes before that time (at most 24 h; older gaps are logged; replies in threads started up to
7 days earlier). A human message that mentions the bot and was never taken in is handled like an
`app_mention`; a top-level message matching a trigger rule starts its workflow. Bots, edits, own
posts and seen keys are ignored, so a late event runs once. No file (first start) means no read-back;
an unreadable channel is logged and skipped.

## 4. Update cycle

Checked once at start, then `watch.interval-minutes` (default 5) after each check ends; checks never
overlap.

1. `git fetch` the upstream (`@{u}`). No upstream, detached HEAD or fetch failure: log, skip.
2. `HEAD` equals `@{u}`, or `@{u}` is not a descendant of `HEAD` (diverged/behind): nothing to do.
3. Uncommitted changes to tracked files: log once per sha, skip.
4. A sha already refused (in this process, or `<home>/watch/refused/<sha>.log` exists): skip.
5. **Verify** before touching the running factory: a temporary detached worktree at `@{u}` under
   `<home>/watch/verify/` runs `npm ci`, `npm run typecheck`, `npm test`, `npm run check-config`
   *without* the GitHub App, Slack and model credentials the watch holds, so it behaves like a fresh
   checkout. Failure: the sha is refused, the command and output tail go to the refused log, notify,
   remove the worktree. `check-config` means a broken config is refused here rather than ending in
   a listener that exits 2.
6. **Drain** the listener and wait for exit.
7. **Update**: `git merge --ff-only <verified sha>` (the verified one, even if `@{u}` moved on),
   plus `npm ci` if `package-lock.json` changed. Failure: log, notify, start the listener on what the
   checkout holds; the next cycle retries.
8. **Restart** the listener and notify `updated <old> → <new>`.

Verifying before draining keeps a bad commit from ever interrupting the running factory; draining
before merging keeps in-flight work on the code it started with.

- If the update changed `src/watch/`, the watch itself runs the new code only when started again;
  the listener always runs new code.
- **Web server in the cycle:** after the listener drained, the web server is drained (killed after
  10 s), the update applied, then both restarted, also when the apply failed. It keeps serving during
  a long listener drain and restarts on every verified update. A skipped or refused sha touches
  neither.

## 5. Lifecycle

- **Configuration:** every listener start is a new process that loads `factory.yml` and the project
  files; the watch caches no config, so a merged config change applies at the next start.
- An unrequested exit restarts after 5 s, doubling per consecutive crash, max 5 min; 10 min up resets
  it. Exit code 2 five times in a row: the watch logs it and exits 2.
- **Stopping:** first SIGINT/SIGTERM stops update checks, waits for the listener (on SIGTERM alone the
  watch sends `drain`) and any check in flight, does not restart, exits 0. A second Ctrl+C kills the
  listener and exits 1.
- **Shutdown from Slack** is handled as SIGTERM; queued mentions and tasks resume at the next start.

## 6. Notification

With `watch.notify` (a channel id) and `SLACK_BOT_TOKEN`, the watch posts via plain `fetch` to
`chat.postMessage` (no Bolt): updated (noting a `src/watch/` change), refused (with the log path),
update failed. A failed post is logged and ignored.

**Stuck alerts** (`src/watch/health.ts`). A skip that blocks all later updates until someone acts:
`git-failed`, `detached`, `no-upstream`, `diverged`, `dirty`, and `fetch-failed` after 3 cycles in a
row. Entering or changing a blocking state posts `not updating — <detail>. To fix: <remedy>.`;
staying in it posts `still not updating` every 24 h; the first unblocked cycle posts
`updating again`. A failed apply leaves the state alone. A new watch process starts with no state and
alerts again.

**Crash alerts:** a child that crashes 3 times in a row posts once per streak and again when it next
becomes ready; giving up on configuration errors (§5) is posted before exit.

## 7. Single instance

`<home>/watch/watch.lock` holds pid and start time. A live pid refuses the start (exit 2, naming the
pid); a stale lock is replaced; removed on exit.

## 8. Configuration

```yaml
watch:
  interval-minutes: 5     # upstream check interval
  notify: C0CSXFQ7BPG     # Slack channel for notices; omit for none
web:
  host: 127.0.0.1         # default 127.0.0.1
  port: 4280              # integer 1-65535, default 4280
```

Validated with the rest of `factory.yml`; an invalid value stops the watch with exit 2 naming the key.

## 9. Testing

Modules take their effects as dependencies (`exec` for git/npm, `spawn`, clock/timers), so tests in
`test/watch/` drive the cycle against a temporary git remote and a fake child with no Slack, npm or
waiting.

## 10. Self-hosting

The factory is one of its own projects (`projects/anthill-factory.yml`). A pull request it opens on
itself reaches the running factory only after a human merges it; the watch then verifies and restarts
on it. The factory works in its own clone `<home>/repos/anthill-factory`, never in the checkout it
runs from.
