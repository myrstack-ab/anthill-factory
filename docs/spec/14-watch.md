Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 14. Watch

A self-update drain tells the listener it is a restart (`restart: true`) and the respawned listener gets `FACTORY_LISTENER_RESTART=update`, so neither posts the online/offline messages of §3; stopping the watch (Ctrl+C, SIGTERM, a shutdown request) makes the listener post `Anthill factory offline. Was running on <user>@<host>`.

`npm run watch [-- --config <factory.yml>]` runs `factory slack` as a child
process with an IPC channel and keeps it on the newest verified commit of the
checkout's upstream branch: it fetches every `watch.interval-minutes`,
verifies a new upstream sha (`npm ci`, `npm run typecheck`, `npm test`, `npm run check-config`) in a
temporary worktree, drains the listener (the run in flight finishes, queued
mentions go to `<home>/deferred-mentions.jsonl` and queued task jobs to
`<home>/deferred-tasks.jsonl`; both are replayed on the next start), fast-forwards the checkout and starts the listener again. An interactive session (§4.7) open at the drain is saved and resumes after the restart. The listener may also send the watch `{ type: 'update' }` (the session agent's `request_update`), which starts an update check at once unless one is in flight. A button click (FAC-33) arriving while the listener drains is dropped, not saved; the buttons stay on the message and work after the restart. A sha that
fails verification (a broken config included, §8) is refused and never retried. Every listener start is a new process that reads `factory.yml` and the project files of its channels, and the watch caches no config, so a merged config change applies at the update restart that follows the merge. The watch restarts a crashed
listener with backoff, holds a single-instance lock in `<home>/watch/`, and
posts update notices to `watch.notify`. It also runs a Fastify web server
(`src/web/`, dependency `fastify`) as a second child process on
`web.host`:`web.port` (default `127.0.0.1:4280`). It answers `GET /hello`,
`GET /api/v1/tasks/:id` (JSON detail of one task: fields, log events and runs; 404 for an unknown or malformed id), `GET /api/v1/overview` (JSON: `ongoing` and `completed` tasks, read-only, from `tasks/` and `runs/`) and, at `/`,
a React single-page dashboard (each task links to a detail page, `#/tasks/<ID>`) that fetches the overview every 15 seconds. Stuck tasks (blocked, waiting,
refused, crashed, dry run, inconsistent, unreadable) come first in Ongoing with the reason and the action;
tasks with an open pull request are listed under Completed, because merges are not tracked. The UI
(dependencies `react`, `react-dom`, `esbuild`) is bundled in memory at server start. There is no
authentication, no HTTPS and no CORS: these must exist before the server is exposed beyond loopback;
a non-loopback `web.host` logs a warning. The server is drained and started again with the listener on every
update, restarted with backoff after a crash without affecting the listener,
and stopped with the watch. The contract is
[docs/specs/watch.md](../specs/watch.md).
