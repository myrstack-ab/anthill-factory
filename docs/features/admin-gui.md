# Admin GUI

A read-only web dashboard of what the factory is doing: which tasks are ongoing, stuck or done. It
never writes tasks or runs, so it is safe to leave open.

## What it gives you

- **Overview** at `/`, refreshed every 15 s: *Ongoing* and *Completed* tasks. Stuck tasks (blocked,
  waiting, refused, crashed, dry run, inconsistent, unreadable) come first, each with the reason
  and the action that unsticks it. Tasks with an open PR are under *Completed* (merges are not tracked).
- **Task detail** at `#/tasks/<ID>`: fields, summary, log events and runs (timeline, PR, branch,
  cost, artifacts).
- **JSON API**: `GET /api/v1/overview` and `GET /api/v1/tasks/:id` (404 for an unknown or
  malformed id).

## How to use it

1. Run `npm run watch` (`factory watch`); the watch starts the web server.
2. Open <http://127.0.0.1:4280/>. Host and port are `web.host` / `web.port` in `factory.yml`.
3. Click a task, or open `/#/tasks/FAC-25`; or `curl http://127.0.0.1:4280/api/v1/overview`.

There is no login, HTTPS or CORS: keep it on loopback (a non-loopback host logs a warning). The
server gets no Slack tokens, and the watch restarts it on every update or crash.

## Key files

- `src/web/server.ts`: Fastify server and IPC with the watch.
- `src/web/api.ts`: JSON contract; `overview.ts`, `detail.ts` read `tasks/` and `runs/`.
- `src/web/bundle.ts`, `src/web/ui/`: the React UI. `src/web/cli.ts`: entry point.

Contract: [docs/specs/watch.md](../specs/watch.md).
