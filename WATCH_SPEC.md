# Anthill Factory â€” Watch (self-updating run) Specification

`factory watch` runs the Slack listener as a child process and keeps it on the newest verified
version of the factory's own checkout. When the checkout's upstream branch gains commits, the
watch verifies them, lets the running work finish, updates the checkout, and starts the listener
again. It is started and stopped by hand in a terminal: it needs no service manager, scheduler
or OS setup, so a factory instance runs on whatever machine it is started on for as long as the
terminal is open.

This document is the contract for the watch. The rest of the factory is in
[FACTORY_SPEC.md](FACTORY_SPEC.md).

## 1. Processes

```
npm run watch [-- --config <factory.yml>]
  â””â”€ watch process  (src/watch/*.ts)     polls the remote, verifies, updates, restarts
       â””â”€ listener  (factory slack)      a child with an IPC channel to the watch
```

- The watch starts the listener with `child_process.spawn(process.execPath, ['--import', 'tsx',
  'src/cli.ts', 'slack', '--config', <file>], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] })`
  from the checkout root. The listener's run and error lines go to its log file `<home>/logs/factory.log`; only its startup line, errors before the log opens and Node's crash print reach the terminal.
- The two processes talk over the Node IPC channel only. Signals are never used between them:
  on Windows a signal to a child is a hard kill.
- The watch writes its own lines to stdout as `<ISO time> watch: <text>`.
- **Web server.** Next to the listener the watch runs a second child, a small Fastify server
  (`src/web/`), started with `node --import tsx src/web/cli.ts --config <file>` from the checkout
  root, with the same stdio and IPC channel. It answers `GET /hello` with
  `{ "message": "hello world" }`, `GET /api/v1/overview` (read-only JSON of ongoing and completed
  tasks, contract in `src/web/api.ts`), `GET /api/v1/tasks/:id` (read-only JSON of one task: its fields, summary, log events and runs with timeline, PR, branch, cost and artifact names; 404 `ApiError` for an unknown or malformed id, which is checked against `<prefix>-<n>` before any file access) and serves a React dashboard at `/` (`src/web/ui/`) whose tasks link to a hash-routed detail page (`#/tasks/<ID>`, with a link back to the overview), bundled
  in memory with esbuild when the server starts; a failed bundle exits 1 and the watch retries with
  backoff. It never writes tasks or runs. Before it is exposed beyond loopback it needs login, HTTPS
  and an allowed-origin setting; a non-loopback `web.host` logs a warning. It listens on
  `web.host`:`web.port` (§8; default `127.0.0.1:4280`, reachable from the same machine only) and
  gets no Slack tokens in its environment. It has no authentication; decide access control before
  it serves real data on another host.
- The web server says `{ "type": "ready" }` once it listens and `{ "type": "drained" }` after a
  `{ "type": "drain" }` from the watch; it then closes its connections and exits 0. It also exits
  when the IPC channel closes (the watch died) or on SIGINT/SIGTERM, so no orphan is left.
  A listen failure (port in use) exits 1, a configuration error exits 2.
- The web server is supervised like the listener (§5): an exit the watch did not ask for is
  restarted with backoff (5 s doubling, at most 5 min), exit code 2 included — the watch never
  gives up on it, and a broken web server never stops the listener. A drain that has not ended
  in an exit after 10 s kills it.

## 2. Listener drain (the IPC contract)

The `slack` command, when `process.send` exists (it was started with an IPC channel), accepts
one message from its parent:

| Message | Listener does |
|---|---|
| `{ type: 'drain' }` | Stops starting new runs. The run in flight finishes. Mentions queued and not yet started, and mentions that arrive while draining, are not run: each is appended to the deferred-mentions file (Â§3) and acknowledged as usual. When the run in flight and every task run have ended, the listener stops the Slack connection, sends `{ type: 'drained' }`, and exits with code 0. |

The listener sends `{ type: 'shutdown' }` to the parent when a person confirmed, in Slack, a
shutdown of the whole factory (FACTORY_SPEC §4.2, controller tool `shutdown_factory`). The
watch then stops as on SIGTERM (§5). The message only hands the request over; the listener
does not wait for the drain, which waits for the run that sent it. Started by hand (no
parent), the listener stops as on SIGINT.

While draining, the Slack connection stays open, so a mention posted during a long run is
recorded instead of lost.

The listener sends `{ type: 'ready' }` to the parent once it is listening. The watch sends
`drain` only after `ready`: a drain requested earlier is held until `ready` arrives (or the
listener exits).

SIGINT / SIGTERM (Ctrl+C in the terminal reaches both processes) keeps its meaning for the
listener: stop listening, finish the run in flight and the queued mentions, exit. A signal that
arrives while the listener is draining leaves the drain to finish.

## 3. Deferred mentions

`<home>/deferred-mentions.jsonl`, one JSON `Mention` per line (`thread`, `messageTs`, `user`, as
the listener receives it). The `slack` command, when it starts, reads the file and removes it;
once the Slack client is initialised and before the Socket Mode connection opens, it queues each
mention in file order, so they run ahead of every new arrival. Replayed mentions are not
acknowledged again. A line that does not parse is logged and skipped. The file is in the factory
home, so git ignores it.

## 3a. Catch-up after downtime

Socket Mode delivers an event only to an open connection; Slack does not promise to deliver an
event posted while no listener is connected (a crash, a reboot, a stopped service). The listener
keeps `<home>/slack-intake.json`: the last time it was known to be connected (written once its
catch-up has run, every minute after that, and when it closes the connection) and the newest
1000 message keys it took in (`<channel>/<ts>`), which seed its duplicate check on the next start.

On start, after interactive sessions are restored, the listener reads each bound channel's history
from two minutes before that time (at most 24 hours back; an older gap is logged): top-level
messages, and replies in threads started up to seven days earlier. A human message it never took in
that mentions the bot is taken in like an `app_mention`, acknowledged and queued; a top-level
message that matches a trigger rule starts its workflow. Messages from bots, edits, the bot's own
posts and keys already seen are ignored, so an event Slack also delivers late runs once. Without
the file (the first start) nothing is read back. A channel whose history cannot be read is logged
and skipped. Needs the `channels:history` / `groups:history` scopes the app already has.

## 4. Update cycle

The watch checks for an update once at start and then `watch.interval-minutes` (default 5)
after each check ends; checks never overlap:

1. `git fetch` the upstream of the checkout's current branch (`@{u}`). No upstream, a detached
   HEAD, or a fetch failure â†’ log one line, skip this cycle.
2. Compare `HEAD` with `@{u}`. Equal, or `@{u}` is not a descendant of `HEAD` (diverged or
   behind) â†’ nothing to do; a diverged checkout is logged once per new `@{u}` sha.
3. A working tree with uncommitted changes to tracked files â†’ log once per `@{u}` sha, skip.
4. A `@{u}` sha already refused (step 5; refused in this process, or a
   `<home>/watch/refused/<sha>.log` exists) â†’ skip.
5. **Verify** the new sha before touching the running factory: a temporary detached worktree
   of the checkout at `@{u}` under `<home>/watch/verify/`, in which the watch runs `npm ci`,
   `npm run typecheck`, `npm test` and `npm run check-config`, without the GitHub App, Slack and model credentials the
   watch holds (`VERIFY_ENV_REMOVED`), so they run as in a fresh checkout. Any failure â†’ the sha is refused: log the command and the
   tail of its output, write it to `<home>/watch/refused/<sha>.log`, notify (Â§6), remove the
   worktree. Success â†’ remove the worktree, continue.
6. **Drain**: send `{ type: 'drain' }`; wait for the listener to exit. There is no timeout:
   a run ends within its own step time limits.
7. **Update**: `git merge --ff-only <verified sha>` (the sha step 5 verified, even when `@{u}`
   has moved since). If `package-lock.json` changed between the old and
   new `HEAD`, run `npm ci`. Failure â†’ log, notify, and start the listener on whatever the
   checkout now holds (the next cycle retries).
8. **Restart** the listener (Â§5) and notify `updated <old short sha> â†’ <new short sha>`.

If the update changed any file under `src/watch/`, the watch logs that the watch itself was
updated and restarts on the new code only when it is started again; the listener always runs
the new code.

**Web server in the cycle.** After the listener has drained, the watch drains the web server
(`drain`, hard kill after 10 s), then applies the update, then starts the listener and the web
server again, also when the apply failed. The web server therefore keeps serving during a long
listener drain and is down only for the merge and `npm ci`. It restarts on every verified update,
whether or not the update touched `src/web/`. A skipped or refused sha touches neither child.

## 5. Listener lifecycle

- **Configuration.** Every listener start, a restart after a crash or an update included, is a new
  process (`node --import tsx src/cli.ts slack --config <file>`) that loads `factory.yml` and the
  `projects/<name>.yml` of its channels; the watch holds no config values. A config change on disk
  (for instance a merged `config-change` pull request, FACTORY_SPEC §4.2) therefore applies at the
  next listener start, and a sha whose config fails `npm run check-config` is refused in step 5 of §4
  instead of ending in a listener that exits 2.

- An exit that the watch did not request (crash, non-zero code, or zero without a drain) â†’
  restart after a backoff of 5 s, doubling per consecutive crash, at most 5 min; a listener
  that stayed up 10 min resets the backoff. The same exit code 2 (configuration error) five
  times in a row â†’ the watch logs it and exits 2.
- **Stopping the watch.** First Ctrl+C (SIGINT) or SIGTERM: the watch stops checking for
  updates and waits for the listener to exit (the listener got the same Ctrl+C from the
  terminal; on SIGTERM to the watch alone, the watch sends `drain`) and for an update check in
  flight to end; the listener is not started again. Then it exits 0. A second
  Ctrl+C kills the listener and exits 1.
- **Shutdown from Slack.** A `shutdown` message from the listener (§2) is handled as SIGTERM:
  drain, then exit 0 with no restart. Queued mentions and tasks resume at the next start.

## 6. Notification

When `watch.notify` names a Slack channel id and `SLACK_BOT_TOKEN` is set (environment or
`.env`), the watch posts its notification lines there with `chat.postMessage` (plain `fetch`
to `https://slack.com/api/chat.postMessage`, no Bolt): updated (noting when the update changed
`src/watch/`, which runs only after the watch restarts), refused (with the refused-log path),
update failed. A failed post is logged and ignored. Without `watch.notify` nothing is posted.

**Stuck alerts** (`src/watch/health.ts`). A skip that keeps every later update out until someone
acts is *blocking*: `git-failed` (git cannot run in the checkout, e.g. its directory is gone),
`detached`, `no-upstream`, `diverged` (local commits), `dirty`, and `fetch-failed` once it has
happened `FETCH_FAILURES_BEFORE_ALERT` (3) cycles in a row. Entering a blocking state, or
switching to another one, posts `not updating — <detail>. To fix: <remedy>.`; staying in it
posts `still not updating` every 24 h; the first cycle that is not blocked afterwards (up to
date, updated, refused) posts `updating again`. A failed apply leaves this state alone. A new
watch process starts with no state, so it alerts again on a checkout that is still stuck.

**Crash alerts.** A listener or web server that crashes `CRASH_LOOP_ALERT` (3) times in a row
posts once per streak, and posts again when it next becomes ready. When the listener's
configuration errors make the watch give up (§5), it posts that before exiting.

## 7. Single instance

On start the watch creates `<home>/watch/watch.lock` holding its pid and start time. A lock
whose pid is alive refuses the start with exit 2 and names the pid; a stale lock is replaced.
The lock is removed on exit.

## 8. Configuration

`factory.yml` gains an optional section:

```yaml
watch:
  interval-minutes: 5        # how often the upstream is checked
  notify: C0CSXFQ7BPG        # Slack channel for update notices; omit for none
web:
  host: 127.0.0.1            # address the web server listens on (default 127.0.0.1)
  port: 4280                 # its port, an integer 1-65535 (default 4280)
```

Validated with the rest of `factory.yml`; an invalid value stops the watch with exit 2 naming
the key.

## 9. Layout and testing

```
src/watch/
  cli.ts        entry point (`npm run watch`): args, lock, signal handling, the loop
  updater.ts    fetch, compare, verify-in-worktree, fast-forward, npm ci on lockfile change
  supervisor.ts spawn, drain, restart and backoff of the listener (child process + IPC)
  notify.ts     chat.postMessage over fetch
src/web/
  server.ts     createWebServer() (GET /hello, the overview API, the UI files) and main(): config, bundle, listen, IPC, shutdown
  api.ts        the JSON contract
  overview.ts   reads tasks/ and runs/ and classifies tasks
  detail.ts     reads one task's file, log and run directories for GET /api/v1/tasks/:id
  bundle.ts     buildUi()
  ui/           the React app
  cli.ts        the entry point the watch spawns
src/channel/slack.ts   drain support on the listener and the queue
src/cli.ts             the slack command's IPC handling and deferred-mention replay
```

`package.json` gains `"watch": "tsx src/watch/cli.ts"`.

Each module takes its effects as dependencies (an `exec` for git and npm, a `spawn` for the
child, a clock/timer), so tests drive the update cycle against a temporary git remote and a
fake child without Slack, npm or real waiting. Tests cover: no update; an update verified and
applied with drain before merge; a refused sha never retried; a dirty or diverged checkout
skipped; `npm ci` only on a lockfile change; crash restart with backoff; drain deferring
queued and newly arriving mentions to the file; replay of the file on start; the lock; the web server
(`/hello` through `fastify.inject`, started at watch start, drained and restarted on an update, restarted
after a crash without touching the listener, stopped with the watch).

## 10. Self-hosting

The factory is one of its own projects: `projects/anthill-factory.yml` (repo
`myrstack-ab/anthill-factory`, commands `install: npm ci`, `build: npm run typecheck`,
`test: npm test`), served on Slack channel `C0CSXFQ7BPG`. A pull request the factory opens on
itself reaches the running factory only after a human merges it: the watch picks up the merge
on the upstream branch, verifies it, and restarts on it. The factory works on its own clone in
`<home>/repos/anthill-factory`, never on the checkout it runs from.
