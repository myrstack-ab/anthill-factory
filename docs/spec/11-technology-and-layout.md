Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 11. Technology and layout

- Node.js ≥ 22, TypeScript, ES modules, run with `tsx`. Dependencies:
  `@anthropic-ai/claude-agent-sdk`, `@slack/bolt` (Socket Mode), `zod`,
  `yaml`, `playwright` (headless Chromium for rendering pictures). Tests: `node --import tsx --test`.
- Git through the `git` CLI, pull requests through the `gh` CLI, both called
  by the harness via one `exec` helper (shell command, cwd, timeout → exit
  code, combined output).
- Two in-memory queues per factory process: mentions run one at a time (the
  thread pipeline only), and the dispatcher (`dispatch/dispatcher.ts`) runs
  task runs within `dispatch.concurrency-limit`. Read-only steps use the
  task's own worktree `<home>/worktrees/<ID>-base`; git commands that write
  the shared clone run one at a time. Two factory processes never share a factory home.
- Project commands run in the shell environment the factory process was
  started from, so the project's toolchain must be on that environment's
  `PATH`, and the factory runs on an operating system where the project's own
  test suite passes.

```
src/
  types.ts              Step, StepResult, RunContext, RunEnding, Task, Criterion
  config.ts             load + validate factory.yml and projects/*.yml
  exec.ts               run a shell command with timeout
  tasks/store.ts        create, read, update task files; id allocation; log lines
  runs/rundir.ts        run directory: artifact read/write, timeline
  runs/diagnosis.ts     what earlier runs left: last ending, judge's refusal, live or crashed, earlier code
  work/workdir.ts       task work directory: slots, attachments, suspended.json
  work/slots.ts         spec, sketches and sign-off slot formats, round directories
  work/order.ts         run orders with their overrides, the controller's open question
  pipeline/runner.ts    runPipeline(steps, ctx, { startAt? }) → RunEnding
  pipeline/thread.ts    thread pipeline + per-task loop
  pipeline/task.ts      task pipeline + exit routine
  channel/channel.ts    Channel interface: setStatus, readThread, post, postFiles
  channel/status.ts     status reaction names and the status → reaction mapping
  channel/console.ts    Channel over a JSON thread file and stdout
  channel/slack.ts      Channel over Bolt, app_mention listener, queue
  git/workspace.ts      clone/fetch, worktree add/remove, commit, merge, diff, changed files
  git/github.ts         push branch, open PR
  agents/runner.ts      AgentRunner on the Claude Agent SDK
  render/render.ts      renderToPng: an html or svg file to a PNG in headless Chromium
  agents/prompt.ts      prompt loading and rendering, data blocks, the shared agent call
  steps/<name>.ts       one file per step in §4.2
  steps/mention.ts      the triggering message, task keys in a text, the tasks a request may act on
  steps/controller.ts   the controller agent (the entry point of every mention), its tools, the thread message
  steps/escalation.ts   a worker agent's escalation: the per-task controller session, its outcomes, the limit
  feedback/report.ts    the /feedback report folder: writer, and list/read/archive for the controller's feedback tools
  steps/open-tasks.ts   the open tasks and what each waits for, for the controller's list_tasks
  steps/sign-off.ts     the sign-off gate (createSignOffGate) and its two definitions
  steps/references.ts   the context, spec, sign-offs and approved sketch handed to implement and review
  prompts/<step>.md     controller, extract, judge, plan, sketch, sign-off, implement, review, investigate; job (scheduled job runs)
  jobs/schedule.ts      parseSchedule, nextRun: hourly/daily/weekly and 5-field cron, UTC (§17)
  jobs/job.ts           job file frontmatter schema, parseJobFile, loadProjectJobs
  jobs/state.ts         run.json and resume.json of a job run under <home>/jobs/runs
  jobs/tools.ts         the outcome tools open_pr, file_task, report; branch guard; mandatory-outcome check
  jobs/run.ts           startJobRun, resumeJobRun, the Slack report
  jobs/scheduler.ts     the one-minute tick and the serial queue
  jobs/listen.ts        loads the jobs and starts the scheduler in `factory listen`
  report.ts             render report.md
  metrics.ts            per-run metrics facade: record, summarise, write metrics.json
  retry.ts              runRetry(taskId, deps): a new run of one task
  cli.ts                `factory slack` | `factory run` | `factory retry` | `factory attach`
  watch/cli.ts          `npm run watch`: args, lock, signal handling, the check loop (§14)
  watch/updater.ts      fetch, compare, verify-in-worktree, fast-forward, npm ci on lockfile change
  watch/supervisor.ts   the listener child: spawn, drain over IPC, restart with backoff
  watch/notify.ts       update notices via chat.postMessage over fetch
  web/server.ts         the Fastify web server: GET /hello, GET /api/v1/overview, the UI files (§14)
  web/detail.ts         reads one task's file, log and runs for GET /api/v1/tasks/:id (read-only)
  web/ui/task.tsx       the task detail page (hash route `#/tasks/<ID>`; route.ts parses it)
  web/api.ts            the JSON contract of the overview (types only)
  web/overview.ts       reads tasks/ and runs/, classifies each task (read-only)
  web/bundle.ts         bundles the React UI in memory with esbuild
  web/ui/               the React single-page dashboard (index.html, main/app/dashboard/client, styles.css)
  web/cli.ts            the entry point the watch spawns for it
test/                   mirrors src/; fixture.ts builds a temp remote repo, a fake
                        project and a scripted AgentRunner
slack-app-manifest.yml  the Slack app definition (Socket Mode, interactivity on for buttons)
README.md               setup and commands
```

`RunContext`:

```ts
interface RunContext {
  factory: FactoryConfig;
  project: ProjectConfig;
  channel: Channel;
  thread: { channel: string; threadTs: string };
  tasks: TaskStore;
  agents: AgentRunner;
  run: RunDir;
  task?: Task;                                   // task pipeline only
  work?: WorkDir;                                // task pipeline only: <home>/work/<ID> (§6)
  order?: RunOrder;                              // task pipeline only: the standing run order (§4.2)
  workspace?: { path: string; branch: string; baseSha: string };  // set by prepare
  continued?: { run: number; findings: { from: string; text: string } };  // set by prepare: the earlier run continued from
  findings?: { from: string; text: string };     // set by the runner on rewind
  rewinds: number;
  metrics?: RunMetrics;                          // set by the runner (§4.4)
}
```

`Channel`:

```ts
interface Channel {
  readThread(thread: ThreadRef, options?: { includeFiles?: boolean }): Promise<{ ts: string; user: string; text: string; factory?: boolean }[]>;
  post(thread: ThreadRef, text: string, options?: PostOptions): Promise<{ ts: string }>;
  postFiles(thread: ThreadRef, text: string, files: { path: string; title: string }[], options?: PostOptions): Promise<{ ts: string }>;
  setStatus?(thread: ThreadRef, status: StatusReaction): Promise<void>;   // :ant: + one status reaction on the top-level message
}
interface PostOptions { mentions?: readonly string[] }   // user ids pinged by `<@id>` in the text
```

`post` and `postFiles` resolve with the ts of the message they posted. Slack
escapes `&`, `<` and `>` in the text (no `<!channel>`, `<@…>` or link syntax survives) except the `<@id>` of the user ids in
`options.mentions`, which stay live mentions; the sign-off gates ping the
requester this way.
`postFiles` posts the text and the files as one thread reply. Slack:
`files.uploadV2` with `channel_id`, `thread_ts`, the text as
`initial_comment` and one `file_uploads` entry per file (bot scope
`files:write`); the upload reports file ids only, so the ts is that of the
thread message whose files include an uploaded id, found by scanning
`conversations.replies` (ten scans, one second apart), else the local clock
taken just before the upload. The console channel prints the text and one
line per file and returns a clock-based ts.

Commands (`npm run factory -- <command>`):

| Command | Does |
|---|---|
| `slack [--config <file>]` | Listens for mentions and runs the process for each. |
| `run --thread <file> --project <name> [--config <file>] [--dry-run]` | Runs the full process on a JSON file of thread messages with the console channel, without Slack. |
| `retry <task-id> [--config <file>] [--dry-run]` | Starts a new run of one `blocked`, `triaged` or `waiting` task (§4.3). |
| `attach <task-id> <slot> <path> [--config <file>]` | Attaches a document to an attachable slot of the task's work directory (§6); the path is resolved against the current directory. |

Exit codes: 0; 1 for a harness error; 2 for a usage or configuration error.

Both pipelines are built by factory functions that take their dependencies
(configs, channel, agent runner, clone remote) and expose their step arrays,
so a step is inserted or replaced without touching the runner, and tests run
the real pipelines with a scripted agent runner.
