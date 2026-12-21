# Watch: self-updating run and shutdown

`factory watch` (`npm run watch`) runs the Slack listener and keeps it on the newest verified
version of the factory's own checkout. No service manager: start it in a terminal, stop it with
Ctrl+C. A broken commit never reaches the running factory.

## What it does

- Fetches upstream every `watch.interval-minutes` (default 5).
- **Verifies** a new commit in a throwaway worktree (`npm ci`, typecheck, tests, `check-config`,
  no credentials). A failing sha is refused, logged to `<home>/watch/refused/<sha>.log`, never retried.
- **Drains** the listener: the run in flight finishes; mentions arriving meanwhile are saved and
  replayed after the restart.
- **Updates** by fast-forward (plus `npm ci` if the lockfile changed), then restarts the listener
  and the [admin GUI](admin-gui.md) server.
- Restarts a crashed listener with backoff, allows one watch per home, and can post updates,
  refusals and stuck alerts to the Slack channel `watch.notify`.

## Shutting down

- **Slack:** say "shut down the factory". The bot asks for confirmation (`yes` or *Confirm
  shutdown*; only the requester can confirm). The watch drains and exits 0 without restarting.
- **Terminal:** Ctrl+C or SIGTERM does the same; a second Ctrl+C kills the listener and exits 1.

## How to try it

Set `watch:` in `factory.yml`, run `npm run watch`, merge a commit upstream and watch the `watch:`
log lines (verify, drain, update, restart). Then mention the bot with "shut down the factory".

## Key files

- `src/watch/cli.ts`: entry point, lock, signals, check loop.
- `src/watch/updater.ts`: fetch, verify, fast-forward. `src/watch/supervisor.ts`: child processes, drain.
- `src/watch/health.ts`, `src/watch/notify.ts`: alerts and Slack posts.
- `src/listener-stop.ts`: listener stop/drain and shutdown request handling.

## Acceptance
- A verified commit is applied after running work ends; a failing one is refused.
- A confirmed shutdown stops the watch with exit 0 and no restart.

Contract: [docs/specs/watch.md](../specs/watch.md).
