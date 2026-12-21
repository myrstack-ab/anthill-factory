# Admin GUI

A read-only web dashboard that shows what the factory is doing: which tasks are ongoing, which are
stuck and why, and which are done. It never writes tasks or runs, so it is safe to leave open.

## What it gives you

- **Overview** at `/`: *Ongoing* and *Completed* tasks, refreshed every 15 seconds. Stuck tasks
  (blocked, waiting, refused, crashed, dry run, inconsistent, unreadable) come first, each with the
  reason and the action that unsticks it. Tasks with an open pull request are listed under
  *Completed*, because merges are not tracked.
- **Task detail** at `#/tasks/<ID>`: the task's fields, summary, log events and its runs (timeline,
  PR, branch, cost, artifact names), with a link back to the overview.
- **JSON API** for the same data: `GET /api/v1/overview` and `GET /api/v1/tasks/:id` (404 for an
  unknown or malformed id; the id is checked against `<prefix>-<n>` before any file is read).

## How to use it

1. Run `npm run watch` (or `factory watch`); the watch starts the web server next to the listener.
2. Open <http://127.0.0.1:4280/>. Host and port come from `web.host` / `web.port` in `factory.yml`
   (defaults `127.0.0.1` and `4280`).
3. Click a task, or go straight to `http://127.0.0.1:4280/#/tasks/FAC-25`.
4. Or query the API: `curl http://127.0.0.1:4280/api/v1/overview`.

## Things to know

- The server gets no Slack tokens. The UI is bundled in memory at start; a failed bundle exits 1
  and the watch retries with backoff.
- There is no login, HTTPS or CORS. Keep it on loopback; a non-loopback `web.host` logs a warning.
- It is supervised by the watch: drained and restarted on every update, restarted after a crash
  without touching the Slack listener, and stopped with the watch.

## Key files

- `src/web/server.ts`: the Fastify server, IPC with the watch (`ready`/`drain`/`drained`).
- `src/web/api.ts`: the JSON contract. `src/web/overview.ts` and `src/web/detail.ts` read
  `tasks/` and `runs/` and classify tasks.
- `src/web/bundle.ts`: in-memory UI bundle. `src/web/ui/`: the React app (`dashboard.tsx`, `task.tsx`).
- `src/web/cli.ts`: the entry point the watch spawns.

## Acceptance

- The overview lists stuck tasks first with a reason and action.
- `#/tasks/<ID>` and `/api/v1/tasks/:id` show one task; a bad id gives 404.
- Nothing in the dashboard changes factory state.

Contract: [docs/specs/watch.md](../specs/watch.md).
