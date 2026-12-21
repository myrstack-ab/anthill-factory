# Watch: self-updating run and shutdown

`factory watch` (`npm run watch`) runs the Slack listener and keeps it on the newest verified
version of the factory's own checkout. It needs no service manager: start it in a terminal, stop it
with Ctrl+C. Updates arrive without anyone restarting anything, and a broken commit never reaches
the running factory.

## What it does

- Fetches the checkout's upstream every `watch.interval-minutes` (default 5).
- **Verifies** a new commit first, in a throwaway worktree: `npm ci`, typecheck, tests and
  `check-config`, without the factory's credentials. A failing sha is refused, logged to
  `<home>/watch/refused/<sha>.log` and never retried.
- **Drains** the listener: the run in flight finishes, mentions that arrive meanwhile are saved and
  replayed after the restart. No work is lost.
- **Updates** with a fast-forward merge (plus `npm ci` if the lockfile changed), then restarts the
  listener and the admin GUI server.
- Restarts a crashed listener with backoff, allows only one watch per factory home, and can post
  updates, refusals and "stuck" alerts to the Slack channel `watch.notify`.
- On start the listener catches up on messages it missed while it was down.

## Shutting down

- **From Slack:** say "shut down the factory". The bot asks for confirmation (reply `yes` or click
  *Confirm shutdown*); only the person who asked can confirm. The watch then drains and exits 0
  without restarting; queued work resumes at the next start.
- **From the terminal:** Ctrl+C or SIGTERM does the same. A second Ctrl+C kills the listener and
  exits 1.

## How to try it

1. Set `watch:` in `factory.yml` (`interval-minutes`, optional `notify`).
2. Run `npm run watch [-- --config factory.yml]`.
3. Merge a commit upstream; within one interval the log shows `watch:` lines for verify, drain,
   update and restart.
4. Mention the bot with "shut down the factory" and confirm.

## Key files

- `src/watch/cli.ts`: entry point, lock, signals, check loop.
- `src/watch/updater.ts`: fetch, verify in worktree, fast-forward, `npm ci`.
- `src/watch/supervisor.ts`: spawns and restarts the listener and web server, IPC drain.
- `src/watch/health.ts`, `src/watch/notify.ts`: stuck/crash alerts and Slack posts.
- `src/listener-stop.ts`: the listener's stop and drain handling, including the shutdown request.
- `src/web/`: the admin GUI, see [admin-gui.md](admin-gui.md).

## Acceptance

- A verified upstream commit is applied after the running work ends; a failing one is refused.
- Mentions during a drain are replayed after the restart.
- A confirmed shutdown stops the watch with exit 0 and no restart.

Contract: [docs/specs/watch.md](../specs/watch.md).
