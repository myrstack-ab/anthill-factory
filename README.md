# Anthill Factory

The factory turns product feedback posted in a Slack thread into pull requests against an existing
codebase: mention the bot in a thread and it files a task per change request, implements the ones
it can without a human, verifies the result, opens a pull request and posts the link in the thread.
It never merges, except a pull request the deterministic auto-merge gate allows (see [PR review and auto-merge](#pr-review-and-auto-merge)); the full contract is [FACTORY_SPEC.md](FACTORY_SPEC.md).

## Bootstrapping

See scripts/git-bootstrap.sh if you need to install this on a machine that doesn't have git credentials configured.
You'll need to download the private key from github and copy the script onto the target machine.
After this, you'll be able to use the fgit function to use git with the apps credentials.

## Prerequisites

- Node.js 22 or later, and `npm install` run in this directory.
- `git` and the GitHub CLI `gh` on the PATH.
- GitHub access to the project repositories: a GitHub App (below), or the machine's own git and
  `gh` authentication (`gh auth status`) with push and pull-request rights on them.
- Claude Code logged in on this machine, or `ANTHROPIC_API_KEY` set in the environment.
- Headless Chromium for rendering pictures: `npx playwright install chromium` in this directory.
  On Linux and WSL, once per machine, also its system libraries:
  `sudo npx playwright install-deps chromium`.

## Where to run it

Project commands (`build`, `lint`, `test`) run in the shell environment the factory is started
from. Start it from a shell that has the project's toolchain on its `PATH`, on an operating system
where the project's own test suite passes: the factory refuses to work on a project whose tests
fail before any change. For `spark`, whose suite passes on Linux only, that is WSL or a Linux host.

Run one factory process per factory home.

The production factory runs as a launchd service on a Mac mini: how to restart, update and change
it is in [docs/macos-server.md](docs/macos-server.md).

## Slack setup

1. Open <https://api.slack.com/apps>, choose **Create New App → From a manifest**, pick the
   workspace, and paste [slack-app-manifest.yml](slack-app-manifest.yml).
2. **Install App → Install to Workspace**. Copy the **Bot User OAuth Token** (`xoxb-…`).
3. **Basic Information → App-Level Tokens → Generate Token and Scopes**: add the scope
   `connections:write`, generate, and copy the token (`xapp-…`).
4. Create `.env` in this directory (git-ignored):

   ```
   SLACK_BOT_TOKEN=xoxb-…
   SLACK_APP_TOKEN=xapp-…
   ```

5. Invite the bot to the channel it serves: `/invite @factory` in that channel.
6. Copy the channel id (channel name → **View channel details**, at the bottom; it looks like
   `C0123ABCD`) into `factory.yml`, mapped to a project name:

   ```yaml
   slack:
     channels:
       C0123ABCD: spark
   ```

The bot posts pictures in the thread with the `files:write` scope, which the manifest lists. An
installed app that lacks the scope: add `files:write` under **OAuth & Permissions → Bot
Token Scopes** (or paste the current manifest under **App Manifest**), then **Install App →
Reinstall to Workspace**. If the **Bot User OAuth Token** shown afterwards differs, update
`SLACK_BOT_TOKEN` in `.env`.

**Feedback attachments.** Downloading the files of a `/feedback` message needs the scope `files:read` (in `slack-app-manifest.yml`). An existing install: add it under **OAuth & Permissions → Bot Token Scopes** (or paste the manifest) and reinstall. Without it a report is still stored, with an error in place of each attachment.

**Reactions and names (interactive sessions).** A stop-sign reaction closes an interactive session and the sender names relayed to it come from Slack, so the app needs the scopes `reactions:read` and `users:read` and the event `reaction_added` (all in `slack-app-manifest.yml`). An existing install: paste the current manifest under **App Manifest** and reinstall. Without them the stop sign does nothing and names fall back to user ids.

**Buttons (interactivity).** The plan sign-off and the shutdown question carry buttons (**Go** /
**Abandon**, **Confirm shutdown** / **Cancel**). Clicks reach the bot over the same Socket Mode
connection, so no request URL is needed, and no scope is added. An app created from an older
manifest must turn interactivity on once: api.slack.com/apps → your app → **App Manifest** → set
`settings: interactivity: is_enabled: true` (as in `slack-app-manifest.yml`) → **Save**, or
**Interactivity & Shortcuts** → switch **On**. Slack should not ask for a reinstall; if it does,
reinstall. Then restart `factory watch`. Until this is done a click shows Slack's own error; the
text replies keep working.

**Trigger rules.** `slack.triggers` needs the bot events `message.channels` and `message.groups`
(in `slack-app-manifest.yml`; the history scopes already cover them). An app made from an older manifest
must add them under **Event Subscriptions** and be reinstalled; until then rules do nothing. A
top-level message in a listed channel, not mentioning the bot, whose text matches a rule's regex runs
that rule's workflow (for example `product-debug` in `portal` for `\[Error report`), replying in a
thread under the message. Edits, bot posts and thread replies never trigger. Restart to load new rules.

### Control flags

A mention can start with control flags, `/name` tokens right after the bot mention, for example
`@factory /factory debug this thread`. Without a flag the mention is handled as usual. Flags are
registered in `src/control-flags.ts`; a `/word` that is not at the start or not registered is plain text.

`/factory` handles the mention in the factory's own project (`anthill-factory`) even from another
project's channel, to debug the factory on real failures. If the factory project is not configured (no
channel in `slack.channels` maps to it) or not reachable, the bot says so in the thread, and nothing is
filed or run. See [docs/spec/03-trigger-and-slack.md](docs/spec/03-trigger-and-slack.md).

The bot acts only on a mention (or a matching trigger rule) in a listed channel. It connects out to Slack over Socket Mode, so
it needs no public URL.

## GitHub App

With a GitHub App the factory clones, fetches, pushes and opens pull requests as the app, and
commits as its bot user (`<app-slug>[bot]`), without anyone's personal credentials on the machine.

1. In the app's settings, give it the repository permissions **Contents** (read and write),
   **Pull requests** (read and write), **Issues** (read and write, for the GitHub issues sync) and
   **Metadata** (read); add **Workflows** (read and write)
   if tasks may change `.github/workflows/`.
2. Install it on the owner of every project repository, and of this checkout for `npm run watch`.
3. **General → Private keys → Generate a private key**; keep the `.pem` outside the repository.
4. Add to `.env`:

   ```
   GITHUB_APP_ID=123456
   GITHUB_APP_PRIVATE_KEY_PATH=/path/to/app.private-key.pem
   ```

   A relative key path is resolved against this directory. On start the factory logs
   `GitHub access as the GitHub App` (to stderr for `run` and `retry`, to the log file under `slack`).

The factory mints hour-long installation tokens itself and passes them only to its own clone,
fetch and push commands and `gh` calls; project commands and agents never see them. Interactive sessions push `session/*` branches and open pull requests through harness tools; the token stays in the harness. SSH remotes
(`git@github.com:<owner>/…`) of an owner the app is installed on go over HTTPS with the token;
repositories of other owners use the machine's authentication. Details:
[GITHUB_APP_SPEC.md](GITHUB_APP_SPEC.md).

## Configuration

`factory.yml` is the installation:

| Key | Meaning |
|---|---|
| `home` | The factory home directory (default `./data`), relative to `factory.yml`. |
| `task-prefix` | The prefix of task ids, e.g. `FAC` gives `FAC-1`. |
| `slack.channels` | Channel id → project name. |
| `slack.triggers` | Optional rules that start a workflow from a top-level message matching a regex, with no mention. Keys: `project` (from `slack.channels`), `channel` (optional), `match` (JavaScript regex source, so `\[Error report`), `workflow`. Example: `- {project: portal, match: '\[Error report', workflow: product-debug}`. |
| `models.extract`, `.judge`, `.review` | The model of each agent step. |
| `models.configure` | The model of the `configure` step of the `config-change` flow; optional, default `sonnet`. |
| `models.implement`, `.plan`, `.sketch`, `.investigate`, `.sign-off`, `.controller` | The model of the `implement`, `plan`, `sketch` and `investigate` steps, of the agent that reads sign-off answers and of the controller; optional, default `sonnet`, `opus`, `sonnet`, `sonnet`, `haiku` and `sonnet`. |
| `models.product-debug` | The model of the `product-debug` step and of its reader agents (projects other than `anthill-factory`); optional, default `sonnet`. A project's `debug.model` overrides it. |
| `models.factory-debug` | The model of the `factory-debug` step and of its reader agents (`anthill-factory` only); optional, default `opus`. |
| `models.session` | The model of an interactive session (below) when the launch message names none of `haiku`, `sonnet`, `opus`; optional, default `sonnet`. |
| `models.revise` | The model of the `revise` step of the `revision` flow; optional, default `sonnet`. |
| `models.survey` | The model of the `survey` step, which maps the code a task touches before `plan`; optional, default `haiku`. |
| `models.classify`, `models.proof-report` | The model of the `classify` step (change types) and of the `proof-report` step (proof material and report); optional, default `haiku` and `sonnet`. |
| `models.reader` | The model of the reader agents that `survey`, `plan`, `investigate` and `implement` (without a brief) delegate reading to; optional, default `haiku`. |
| `models.overseer` | The model of the overseer (below); optional, default `sonnet`. |
| `overseer.enabled` | `false` turns the overseer off; default `true`. |
| `overseer.compact-tokens` | The context size (integer, at least 20000; default 200000) at which the overseer updates its journal and compacts its session. |
| `overseer.journal-chars` | The longest journal in characters (at least 2000; default 20000); a longer one is summarized with `haiku`. |
| `overseer.channel` | Slack channel id for the overseer's systemic suggestions; default `watch.notify`, else the thread. |
| `dry-run` | `true`: write the verification report, skip the push and the pull request. |
| `agents.session` | How a `plan` revision round or an `implement` call with findings gets its context: `cold` (default, a new session with the full prompt), `warm` (resumes the step's previous session), `notes` (a new session told which files the previous call read), `auto` (`warm` within `agents.warm-minutes` of the previous call, else `notes`); see [EVAL_SPEC.md](EVAL_SPEC.md) Part A. |
| `agents.cache-ttl` | The prompt cache lifetime of every agent call: `5m` (default) or `1h`. `agents.warm-minutes` defaults to 4 with `5m` and 55 with `1h`, and must be below the lifetime. |
| `dispatch.concurrency-limit` | How many task runs execute at once (integer, at least 1; default 2). Set it to 1 when the project's own commands (tests with a fixed port or a shared absolute path) are not safe to run in parallel. |
| `dispatch.pending-limit` | How many more jobs may be queued or waiting for input (integer, at least 0; default 5). Ongoing jobs never exceed `concurrency-limit + pending-limit`. |
| `watch.interval-minutes` | How often `npm run watch` checks the upstream branch (default 5). |
| `watch.notify` | Slack channel id for the watch's update notices; omit for none. |
| `web.host`, `web.port` | Where the watch's web server listens (default `127.0.0.1` and `4280`; port 1–65535). |

To check the configuration without starting anything, run `npm run check-config` (or
`factory check-config [--config <factory.yml>] [--project <name>]`). It validates `factory.yml` and every
`projects/*.yml`: well-formed YAML, no unknown key, no misspelled value, and that what is named exists
(models, the project file of each channel, trigger workflows, a project's `name` matching its file name). It
prints one `<file>: <key>: <message>` line per problem and exits 2, or prints `ok <file>` and exits 0.
The watch runs it when it verifies an update.

## Change types, proof and report

After `implement`, a cheap `classify` agent labels the change with one or more types: `business-logic`, `fix`, `feature`, `non-functional`, `docs`, `ui`, `config`, `infra`, `model`, `api`, `integration`, `dependencies` or `other` (with a proposal for the missing category). The pull request lists them. After the red/green `prove` step, `proof-report` has an agent that did not write the change produce proof material and a `REPORT.md` for each type that needs it: screenshots for `ui`, a load test for `non-functional`, a spec change for `business-logic`, feature documentation for `feature`. The harness commits the material under `.factory/proof/<task-id>/<kind>/` and the PR body gets a `## Proof and report` section with the reports and the screenshots. A run with a `ui` change and no screenshots fails. No proof required means no report. Set it per project in `projects/<name>.yml`; every kind is on by default:

```yaml
proof:
  dir: .factory/proof
  kinds:
    screenshots:  { proof: true, report: true }   # ui
    load-test:    { proof: false }                # non-functional: off
    spec-change:  { proof: true, report: true }   # business-logic
    feature-docs: { proof: true, report: true }   # feature
```

See `docs/spec/07-verification.md` §7.6.

## GitHub issues

Add a `github-issues` block to a project to take tasks from its GitHub issues:

```yaml
github-issues:
  enabled: true
  label: READY          # default READY
  interval-minutes: 5   # default 5
```

GitHub has no websocket for issues and the factory has no public hostname, so `factory slack` **polls**: every
`interval-minutes` it lists the open issues with the label. Each new one gets its own thread in the project's
Slack channel and a task, which the judge then routes like any Slack task (one-shot, solution, …); updates and
go/no-go requests appear in that thread. Then the factory adds the `SUBMITTED_TO_FACTORY` label to the issue and
comments with what happens next. From then on the factory's task is the master: **later edits to the issue are not
honored**. To import an issue again, remove `SUBMITTED_TO_FACTORY`. The GitHub CLI login of the host needs rights
to create labels and to edit and comment on issues. At most 100 issues are read per poll.

You can also ask the controller to import one issue now, for example "import issue #12" (its `import_github_issue` tool). It does the same as the poll but **bypasses the label check**: the issue is imported whether or not it carries the label. An issue that is already a task, carries `SUBMITTED_TO_FACTORY` or is closed is not imported again.

## PR watching

Add a `pr-watch` block to a project to have the factory follow up on its own open pull requests (only those it
opened for its own tasks; other pull requests are ignored):

```yaml
pr-watch:
  interval-minutes: 5      # default 5
  max-invocations: 3       # default 3: runs per pull request and trigger
  conflict:      { enabled: true }
  checks-failed: { enabled: true, instructions: "Run npm test locally first." }
  green:         { enabled: true }
```

Every `interval-minutes` `factory slack` lists the open pull requests. A conflicting one or one with failing
checks starts a revision from `pr-checkout` (workflow `revision`); a green one (checks pass, no conflicts) posts
in the task's thread (workflow `notify`). `workflow` can be set per trigger; on `green` it can also be `pr-review` (see [PR review and auto-merge](#pr-review-and-auto-merge)). A trigger starts at most
`max-invocations` times per pull request, then stops with one note in the thread; it never starts twice for the
same head commit. `instructions` are handed to the revision agent as guidance. Absent block means off.

`factory slack` also lists the merged pull requests on each poll and marks the matching task `done` when its own
pull request (the newest one it opened, on a `factory/<ID>-…` branch) was merged while the task is in `validation`.
The task log and thread get a note; nothing needs to be asked.

## PR review and auto-merge

A deterministic gate (no model) approves and squash-merges a pull request when hard-coded rules allow it. For now
there is one rule, `docs-only`: it passes when every changed file is documentation (`.md`, `.txt`, `.rst`, `.adoc`,
`LICENSE`, …), and fails on an empty changelist and on any code extension. The rule reads file names only, so a
code file with only comment changes is not docs. A pull request that is not eligible is left untouched. Optional
settings, per project (defaults shown):

```yaml
pull-requests:
  auto-merge:
    mode: explicit_approve   # explicit_approve: merge only when a rule passes; explicit_deny: merge unless a rule fails
    rules: [docs-only]
```

Two ways to start it:

- **On request:** ask the controller, for example "auto-merge PR #12" (its `review_pull_request` tool).
- **Automatically:** enable the PR listener (`pr-watch`) for the project and pick the gate as the `green` workflow:

  ```yaml
  pr-watch:
    green: { enabled: true, workflow: pr-review }
  ```

  It is off by default; only the factory's own green pull requests are reviewed this way. Note that prompt files
  (`src/prompts/*.md`) count as docs in the anthill-factory project.

A merge by the gate does not set the task to `done`. See FACTORY_SPEC §16.

## Adding a project

In the anthill-factory channel you can ask the bot to onboard a project: give it the repo and a Slack channel
of the workspace (it asks for what is missing, such as the install, build, lint and test commands). The
`onboard_project` tool works only in that channel. It opens a pull request on the factory repo that adds
`projects/<name>.yml` (with `slack-workspace`) and the `slack.channels` entry, activates the project at once
(a restart before you merge the pull request drops it), runs a sanity check and a dev-environment check
(and lists the server changes needed), and starts a test task that adds `ANTHILL_FACTORY.md` to the repo.

By hand: create `projects/<name>.yml` beside `factory.yml` and map a channel to `<name>` in
`slack.channels`. [projects/spark.yml](projects/spark.yml) is a complete example.

To let agents use a remote MCP server (defined under `mcp` in `factory.yml`) in a project, list it per workflow, for
example `mcp: { solution: [paper], one-shot: [paper], session: [paper] }`. A workflow with no entry gets no MCP
server (the default).

Every key, its allowed values and default are in the generated
[project config reference](docs/spec/08.1-project-config-reference.md). It is built from the schema that validates
the file, so it is always current; print it with `npm run config-reference`. See also
[PR watching](#pr-watching), [PR review and auto-merge](#pr-review-and-auto-merge) and [GitHub issues](#github-issues).

A step times out after 60 minutes by default. Set `limits.step-timeout-minutes` in the project file to change it
for the project; a task's `stepTimeoutMinutes` override (1-120) wins over both.

Globs match forward-slash paths relative to the repository root and are anchored there: `go.sum`
matches only the root file, `**/go.sum` matches it at any depth. An invalid config file stops the
process and names the offending key.

## Running

Run from this directory, where `factory.yml` and `.env` are.

```
npm run factory -- slack [--config <factory.yml>]
```

Listens for mentions (and messages matching `slack.triggers`) and handles them one at a time; a mention that arrives during a run gets `:ant:` and
`:mailbox:` at once and waits its turn. The top-level thread message then shows the task's state: `:ant:`
always, plus `:mailbox:` reported, `:wrench:` working, `:question:` waiting for input, `:mag:` pull request
in verification, `:bug:` failed, `:x:` rejected or concluded without action, `:white_check_mark:` completed, `:rocket:` shipped (PR-Watch saw the pull request merged). A mention runs only the short thread pipeline (read the thread,
route, extract, file): the task exists as soon as it is filed. The task run is started later by a
FIFO dispatcher, which runs at most `dispatch.concurrency-limit` task runs at once (default 2) and
holds at most `dispatch.pending-limit` more (default 5) queued or waiting for input, so at most
`concurrency-limit + pending-limit` jobs are ongoing (default 7). A report over that total is not
started: the task is filed as `blocked` and the thread is told to mention the bot again. A task
waiting for input (sign-off, go/no-go) stops counting against the running limit, so the next queued
task starts; the answer in the same thread puts it back in the queue. If every ongoing job waits for
input nothing new starts (an accepted deadlock) until someone answers or discards one. Each task run
and each read-only step works in its own git worktree. One line per mention and per finished task run
goes to the log file `<home>/logs/factory.log`, as do error lines (marked `ERROR` after the time) and crashes (not stdout or stderr); the terminal shows only `factory: logging to <path>`. At each start the previous log is moved to `<home>/logs/archive/factory-<timestamp>.log` and archives older than 7 days are deleted. Ctrl+C stops listening.

When the listener has started it posts `Anthill factory online. Running on <user>@<host>` (the OS user and hostname of the process) in every project channel, with a line `<project> · <repo>@<base> · issues: <label> / <n> min` (`issues: off`, and the headline ending `(issue listening is off)`, when `github-issues` is not enabled). When it stops it posts `Anthill factory offline. Was running on <user>@<host>` after the work in flight has finished. A failed post is logged to the log file and does not stop anything.

```
npm run factory -- run --thread <file> --project <name> [--config <factory.yml>] [--dry-run]
```

Runs the same process without Slack on a JSON file of thread messages
(`[{ "ts": "1700000000.000100", "user": "U1", "text": "…" }, …]`); replies are printed to stdout.
`--dry-run` writes the verification report and skips the push and the pull request.

```
npm run factory -- retry <task-id> [--config <factory.yml>] [--dry-run]
```

Starts a new run of one task whose status is `blocked`, `triaged` or `waiting`; a task with any
other status is a usage error. A `waiting` task resumes at the step it waits in. The run gets the next run directory `runs/<ID>/<n>/` and its own branch. Replies
go to the task's source thread: the Slack thread (needs `SLACK_BOT_TOKEN`), or stdout for a task
filed by `run`. Mentioning the bot again in a thread also starts a new run of every task from that
thread that is `blocked`, `waiting`, or `triaged` with `auto: no`. `judge` reads the thread as it
stands, so an answer given there is taken into account. To say how a task should run, see
[Controlling a filed task](#controlling-a-filed-task).

```
npm run factory -- attach <task-id> context|spec <path> [--config <factory.yml>]
```

Attaches a document to the task. As its `context`, the `survey`, `plan`, `sketch`, `implement` and
`review` steps read it. As its `spec`, it is the solution design the build follows, and the `survey`
and `plan` steps do not run.

## Flows

A flow is the sequence of steps a task runs. `judge` picks one: `one-shot` (judge, prepare,
implement, classify, then the checks, the proof and the pull request) for very straightforward changes with no product
ambiguity, or `solution` (adds the survey, plan, sign-offs and mock-ups below) for new abstractions, core
infrastructure, new dependencies, UX design, product ambiguity or matters of taste. `solution` allows
larger changes (50 files, 5000 lines); `one-shot` allows at least 20 files and 400 lines. To choose yourself, add
`flow: one-shot` or `flow: solution` to the task file before the run; it stands.

The flows differ in the **intent** too (below): `solution` may add an ideation stage and an intent sign-off before the plan; `one-shot` never does, and its intent is a paraphrase or verbatim copy of the request that `judge` writes.

The **controller** (a Sonnet agent, `models.controller`) is the single entry point: every mention goes to it first. It is
the control plane of the factory. It kicks work into action (it files new work with `file_task` and
starts, resumes, stops and closes filed tasks), resolves stuck work, and helps you when you cannot work out
how to move work along. It does no work itself and it does not answer questions about the application's
code. It answers questions about factory and task state from its tools (tasks, ongoing runs, run
outputs, task logs, GitHub issues, feedback reports), and reads files only for what no tool shows. It runs as a loop of at
most 30 turns, so a composite request ("file these two, stop FAC-3, rerun FAC-5 and tell me what is
running") is handled in one mention and answered in one reply. It only records the work: the factory
picks the tasks up from its regular work queue. Work then runs as before: filed tasks go through filing,
judge, plan, implement and the rest. A question about the project goes on to the investigate step: the bot answers in the thread, with
no judge and no task filed. A sign-off answer or feedback in a task's own thread goes on to the
extract and file steps, which file only requests made in the triggering message. When the controller fails, the run stops with a message in the thread.

A third flow, `investigate` (judge, then one step), answers a question about the project. Mention the
bot with a question such as "How big is the button and when does the user see it?" (not "Can we make
the button bigger?", which is a change request). A read-only Sonnet agent reads the repository's
files and posts the answer with `path:line` sources in the thread. It answers only from what the files
show: no internet research, no speculation, and it says when the files do not hold the answer. No
branch, commit or pull request is made, and the task ends `done`.

A fourth flow, `revision`, revises the open pull request of a task that is in `validation`: it
addresses feedback and comments on the pull request, fixes its merge conflicts, or makes small tweaks.
The harness checks out the pull request's branch, merges the base branch into it (a conflict is left
for the agent) and writes the pull request description and all its comments into the worktree. A
Sonnet agent, whose git is read-only, edits the files; the harness commits, runs the project's build
and test commands (a failure sends it back to the agent, at most twice) and pushes to the same branch
without force. The `prove` step is skipped for this flow, decided by the flow alone (never by the judge): a revision is not expected to add a test that fails first. The task stays in `validation`. Ask for it in the thread (below); the judge also chooses
it when it judges a task that has an open pull request.

A fifth flow, `config-change`, exists in `anthill-factory` only: mention the bot there with a request to
reconfigure a project ("reconfigure portal: lint with `npm run lint`") and the controller files a task
with that flow. After the survey, a Sonnet agent (`models.configure`) changes the project's
`projects/<name>.yml` and nothing else, working from the generated project config reference in its prompt (it must not invent keys or values); the harness then runs the config check above and sends the run
back to the agent with the problems (at most `limits.rewinds` times). The usual gates, review and pull
request follow (review receives the `config-check` result as its evidence that the config validates); this is the only flow that may change `projects/*.yml`. In another project's channel the
controller tells you to ask in the factory channel.

In the factory's own project, `anthill-factory`, the controller can hand a request on as **debug**; other
projects never see it. Mention the bot there with a request to debug a Slack thread where something went
wrong with the factory (a link to the thread, or "this thread"). From another project's channel, start the
mention with `/factory` (see Control flags). The `factory-debug` step copies the
thread and the data files of its tasks and runs, with the factory commit each run executed at, into a work
package, and a read-only opus agent (with opus reader agents, `Read`, `Glob`, `Grep` and read-only `git`;
no shell, no Slack) diagnoses the problem against the factory's current code. The bot posts the
diagnosis, its evidence and suggested next steps in the thread; the message opens with a `Status:` line
saying whether a fix was proposed and what is happening to its task (just filed and queued to run, queued, being worked on, done and so on). When the evidence points to one cause in
the factory and a concrete change removes it, the step also files that change as an ordinary task, which
runs like any other change: the judge decides its criteria, flow and whether it runs automatically. See
[FACTORY_DEBUG_SPEC.md](FACTORY_DEBUG_SPEC.md).

In every other project the controller can hand a request on as **product-debug** instead; it is mutually exclusive with
**debug**, so each project has exactly one of the two. Mention the bot with a request to debug or diagnose a
problem in the product (a bug, an error, unexpected behaviour). The `product-debug` step gives a read-only agent
(default model `sonnet`; `Read`, `Glob`, `Grep`, read-only `git`, no shell, no Slack) your message and the thread
as instructions, working on the project's code at `base`. The bot posts the diagnosis, evidence and next steps in
the thread and files no task. Set `debug.context` in `projects/<name>.yml` to inject project-specific instructions
(files to read, techniques to use), and `debug.model` to change the model.

## Interactive sessions

Mention the bot and ask for an interactive session ("start an interactive session", "open an interactive
session with opus") to get an agent that talks in the thread, for debugging the environment or handling
something non-standard. It has shell and file tools in the factory checkout and the factory's task tools
(list, resume, stop, close tasks, ask for an update). The model is the one you name (`haiku`, `sonnet`,
`opus`), else `sonnet` (`models.session`).

The agent can attach files such as screenshots to its reply: it names local files in the checkout or the factory home, and the bot uploads them into the thread with the reply. A file that is missing, unreadable or outside those places is left out and the reply says so.

From then on every message in the thread, mention or not, from anyone, goes to the agent with the sender's
name, and its replies are posted in the thread. While a message waits for its reply, the harness shows :brain: on that message and removes it when the reply arrives (the agent never sets reactions). The session ends when someone asks to shut it down, after
30 minutes without messages, or when someone reacts with :octagonal_sign: on the top-level message; the
first message of the session says so. While the session is open the top-level message shows
:speech_balloon: as its status reaction; when the session ends it becomes :white_check_mark:. Only the
harness sets it, the agent has no tool for reactions. After that the thread works as usual again.

To see or end sessions from anywhere, ask the controller: "which interactive sessions are open?" lists them
(thread, model, who started it, last activity); "end the session in <thread>" terminates one, and its thread
gets `Interactive session ended: terminated by <name>`. This needs the Slack listener, not `factory run`.

An automatic update restarts the bot: open sessions are saved and resume in the same thread afterwards (a
session quiet for 30 minutes is closed instead). A session can file tasks, push `session/<name>` branches and open pull requests (never merge: a person merges). Anyone in the channel can start one, and the agent has a
shell, so use it where you trust the people. See `docs/spec/04.7-interactive-sessions.md`.

## Thread context

Every thread read returns the whole thread, including the factory's own posts (notices, execution triggers, questions, errors and a factory-posted first message), each marked as a factory post. Agents therefore see everything said in the thread, and each message appears once in a prompt. A factory post still never starts a run.

## Overseer

The overseer is one long-lived agent session that watches every failed job: a task run that stops
without being delivered (a failed check or test, an exception, an agent that gives up or refuses, a
stop). The factory publishes a `job.failed` event on an internal message bus; the overseer handles
the events one at a time. It looks into the task, the run, the factory log and its error lines, then
posts in the job's thread what happened (also when the failure was expected, such as a task for
another project) and what it does next. If it is sure of a bug with an identifiable cause it files a
fix task (never started automatically). If it is unsure, or the fix may have side effects or changes a
concept, it asks in the thread, and a reply mentioning the bot files it. It has the controller's read
tools and a log reader, no tool that changes a task, and no way to shut the factory down.

Its journal, `<home>/overseer/journal.md`, holds notes about themes and recurring issues. It is
updated after every incident, survives restarts, and is summarized with `haiku` when it passes
`overseer.journal-chars`. The session itself is new for every start. Near `overseer.compact-tokens` the
overseer updates its journal and the session is compacted; if that is not possible the session
restarts and the journal is read back to it. Systemic suggestions go to `overseer.channel`
(default `watch.notify`), as `Overseer suggestion — <task key> (<ending>, thread <Slack link>): …`; the key and link
are left out when unknown. The controller, session agent and overseer can read a linked thread with the
read-only `read_slack_thread` tool (a live read through the Slack channel, chosen over a cached transcript
file, which would be stale and need storage). Set `overseer.enabled: false` to turn it off. Details: FACTORY_SPEC §4.8.

## Giving feedback

Tag the bot with `/feedback` first in the message: `@factory /feedback the plan ignored my screenshot`.
Attach screenshots to the same message. The factory stores one report folder,
`<home>/feedback/<channel>-<messageTs>/`, and reacts to your message with :memo:. It starts no task, run
or pull request, and posts no reply. The folder holds `report.json` (index), `feedback.md`, the whole
Slack thread (`thread.json`, `thread.md`), your attachments in `attachments/`, and copies of the
tasks, runs, work directories, sessions and controller files of the thread under `data/`. A failed
download is recorded in `report.json` and does not lose the rest. The controller can list, read and archive reports (`list_feedback`, `read_feedback`, `archive_feedback`); to file a point as a task it reads the report and calls `file_task`. An archived report moves to `feedback/archive/`.

## Controlling a filed task

To have the factory work on a task it already filed, mention the bot and say so in your own words. Name
the task by its key from any thread in the channel, or leave the key out in a thread that is about the
task. The request files nothing and does not re-run the thread's other tasks.

| You type | What happens |
|---|---|
| "implement FAC-6", "try FAC-6 again" | `judge` decides again, with what you wrote. |
| "FAC-9 again but skip the import screen" | The same, and the agents of the run follow your instruction. |
| "one-shot FAC-7" | Runs the `one-shot` flow without asking `judge`: no plan, mock-ups or sign-off. |
| "run FAC-6 through the solution workflow" | Runs the `solution` flow from the plan, without asking `judge`. |
| Click **Suspend** on the task's prompt | Every filed task is announced by a message with three buttons. Suspend cancels a queued run, stops a running one and leaves the task `blocked` until you ask the controller to resume it. |
| Click **Remove** on the prompt | Does the same, then discards the task (not while it has an open pull request). |
| Click **OK** on the prompt | Hides the buttons; nothing else changes. |
| "import issue #12" | Imports that GitHub issue of the project as a task (own thread, dispatched, labelled and commented) even without the auto-import label. Needs `github-issues` enabled. |
| "force it", "force FAC-12" | Builds a task `judge` turned down. |
| "run FAC-12 again from the plan step" | Makes the plan, mock-ups and sign-offs again; the old ones are kept as `<slot>.previous.md`. |
| "FAC-12: continue from the earlier code" | Starts from what the last run wrote instead of from the base branch. |
| "FAC-21 has merge conflicts, fix them", "address the comments on the FAC-21 PR" | For a task in `validation`: runs the `revision` flow on its open pull request, starting at `revise` and past the judge. |
| "what's blocked?", "which PRs need merging?", "status of FAC-6" | A status report: the controller reads the open tasks and ongoing runs with its `list_tasks` and `list_runs` tools and lists what each needs from you (a sign-off, an answer, a merge, a failed run), with failing checks and merge conflicts of open pull requests. "Just tell me what's blocked" leaves out tasks whose runs are in flight. It starts nothing and changes nothing. |
| "stop FAC-12", "halt the run of FAC-12" | Stops the task's run in flight at its current step and sets the task to `blocked`. It stays blocked: a mention in its thread or `factory retry` does not start it. Resume it by hand with another controller request ("resume FAC-12"). |
| "close FAC-12, it's a duplicate" | Sets the task to `discarded`; it is not implemented. A task waiting for a sign-off or queued is cancelled and stops taking a slot. A task with a run in flight must be stopped first, one in `validation` needs its pull request closed first, and a `done` task cannot be closed. |
| "close everything up to FAC-15" | The bot lists the exact keys and asks. Close happens only after you confirm ("yes"). |
| "reopen FAC-12" | Sets a closed task back to `triaged`; it starts nothing. "Resume FAC-12" runs it. |
| "list the closed tasks" | A status report that includes closed tasks. |
| "list the open interactive sessions", "end the interactive session in that thread" | Lists the project's open sessions, or terminates the one you name; it is told in its thread. Only under the Slack listener. |
| "shut down the factory" | The controller posts an "are you sure". Reply in the thread with "yes" (any letter case) and a mention of the factory, as the same person: the watch drains and exits, and stays down until `npm run watch` starts again. Any other reply cancels. The check is plain code, with no model. |
| "FAC-12 again, allow 800 lines" | Changes a limit for this task only. Files, rewinds, the step time limit, sign-off rounds and the model of a step (haiku, sonnet, opus) work too. |

A status report reads GitHub through the factory's own `gh` login, read-only: one `gh pr view` per task in `validation`. The agent has no shell `gh` and no token; it reaches GitHub only through the allowlisted `github` tool (controller only: reads of pull requests, checks, issues, runs and repository data, and `gh pr merge`, with the GitHub App token). Examples: "is PR 12 mergeable and are its checks green?", "list open issues labelled bug", "merge PR 12". Interactive sessions and the overseer do not have the tool.

The bot replies with what it will do, then starts the run. The run's replies go to the task's own
thread.

**When the bot asks back.** If your request can mean two things, or something needed is missing (a task
too vague for acceptance criteria, for example), the bot asks in the thread and starts nothing. Mention
it there with your answer; you need not repeat the request or the key. The tasks the question lists become controllable by your answer. If you mention it about
something else instead, the question is dropped.

What to know:

- Going past `judge` does not skip a missing or unapproved plan or mock-up. Say so if you want to do without one.
- When `judge` refuses a task again, add something that answers its reason, or force the task. The same request is not judged over and over, and a task you forced stays forced when it runs again.
- Instructions and changed limits stay with the task through sign-offs and later runs, until a run completes, the task is discarded or you give a new order. Your answer to a sign-off (approve or revise) supersedes the order's message and guidance, so an older "go with option 1" does not override a later "go with 2".
- Continuing from earlier code repeats the baseline and all checks. If that code conflicts with the current base branch the run aborts; ask for a fresh start then.
- Only tasks that are `new`, `triaged`, `blocked`, `waiting` or `discarded` can be controlled, and an `in-progress` task whose run crashed. Closing also refuses `validation` and `done` tasks. A task with a run in flight cannot, and a run can only be started from the channel the task was filed in.

## Plan, sketches and sign-off

The plan message is followed by a short message with **Go** and **Abandon** buttons. Only the task's
requester's click counts (anyone, when the requester is unknown). **Go** approves the plan and starts
the task, **Abandon** closes it as `discarded`; the buttons are then replaced by the outcome. No
model call is made for a click. Typing *go*, *no-go* or a change request still works, and is the only
way to ask for changes. The shutdown question has **Confirm shutdown** and **Cancel** buttons the
same way (only the person who asked may click); replying "yes" with a mention still works.

Every task has an **intent**: a short, non-technical text (at most one A4 page) on what to build and
why, not how — the problem, the reason, the desired shape, the goal and outcomes, and the significant
product decisions. The technical spec is written from it. Prescriptive solution details appear in the
intent only when the requester stated them explicitly ("track issues on GitHub instead of Jira"); they
are never invented. The request is not always the intent verbatim. `judge` decides the plan field
`ideation`: for a `solution` task whose goals or product decisions are open it is `yes`. After the
survey, the **ideation** stage (`models.ideation`, default `sonnet`) then works like a product
interview: it posts questions, assumptions and significant decisions in the thread, pinging the
requester, and waits for the answers (at most three question rounds), then writes the intent with the
decisions, constraints and context (deadlines, systems to integrate with, desired outcomes and how to
track them). The requester signs the intent off like a plan (**Go**, **Abandon**, *go*, or what to
change), and only then does `plan` design the solution, from the intent instead of the original
request. With `ideation: no` the intent is `judge`'s paraphrase or copy of the request and there is no
extra wait; `one-shot` and unsupervised mode never run ideation. The pull request's report carries the
intent, so reviewers can check the change against it.

Before the plan, the `survey` step maps the code the task touches — files, interfaces, data, tests,
conventions and docs, with `path:line` references — into the task's brief, delegating the reading to
cheap read-only reader agents (`models.reader`). `plan`, `sketch` and `implement` start from the
brief; it is made once per task and reused by revision rounds, rewinds and later runs.

Before the build, the `plan` step researches the code and writes the solution design (the
task's spec): the approach, the files to change, the effects on the rest of the system, the risks,
the alternatives and the tests. The implementer builds according to it; the reviewer checks the
change against it.

`plan` also decides whether a person signs the plan off first (`signoff: yes`): for a new feature,
a change to data, schemas, interfaces or hard-to-undo behaviour, a choice between materially
different designs, or an unclear request. `judge` decides whether the factory posts mock-ups
(`sketch: single` for one, `sketch: options` for 2–4 numbered ones): for a change to what users
see whose design is open or settled. Mock-ups are always signed off, and are drawn from the plan.
Setting `sketch:` or `signoff:` in a task file before a run decides it instead.

At each sign-off the bot posts the plan (its summary, implications, risks and changes, with the
full spec attached) or the mock-ups (rendered to pictures) in the thread, pings the requester and
waits; the task's status is `waiting`. Anyone in the thread answers by mentioning the bot with
*go*, the option number, *no-go*, or what to change. *go* moves on; a change request makes a new
round of the plan or the mock-ups; *no-go* discards the task. The pull request's report carries
the spec's summary and names who approved what, with a link to their message.

When several tasks of one thread wait for an answer, a plain *go* is not applied to any of them: the
bot lists the waiting tasks by id and asks which one. Name the task (*go FAC-31*) or link to its plan
message to answer just that one; other tasks of the thread are left alone.

### Several tasks from one thread

When one request is split into parts that build on each other, each later task records `after:
[FAC-31]` and is announced as "after FAC-31". It is held (`blocked`) while a task it comes after is
not `done` or `discarded`; mention the bot with *go FAC-32* to start it anyway, or again once the
earlier task is done. Parts that rely on a concept that does not exist yet are filed as one broader
task instead. Details: FACTORY_SPEC §4.6.

### Unsupervised mode

Ask for "unsupervised" or "autonomous" execution in the thread and the job skips every sign-off:
it takes its own recommendations, posts no plan or mock-ups for approval, and runs until it has
opened the pull request. Nothing else turns it on (not urgency, not "just do it"); a caller can
also pass the flag programmatically (`TaskRunOptions.unsupervised`), or a person can write
`unsupervised: yes` in the task file. The run stops and reports the reason in the thread, instead
of guessing, when the request is dangerous or ill-advised, or a product ambiguity remains that the
code and the thread cannot settle. Mention the bot with an answer to have it judged again.

Exit codes: 0; 1 for a harness error; 2 for a usage or configuration error.

## Watch (self-updating run)

```
npm run watch [-- --config <factory.yml>]
```

Runs `factory slack` as a child process in the same terminal and keeps it on the newest verified
commit of the checkout's upstream branch. No service manager is involved: the
factory runs for as long as the terminal is open. (Scheduled agent jobs, below, run inside the listener.)

What it does, once at start and then every `watch.interval-minutes` (default 5):

1. `git fetch`; nothing to do when the checkout is up to date, ahead or diverged, has
   uncommitted changes to tracked files, or the upstream sha was refused before.
2. Verifies the new upstream sha in a temporary worktree under `<home>/watch/verify/`:
   `npm ci`, `npm run typecheck`, `npm test`, `npm run check-config`. A failure refuses the sha for good and writes
   `<home>/watch/refused/<sha>.log`.
3. Drains the listener: the run in flight finishes, and the Slack connection stays open until
   every task run has ended; queued mentions and mentions arriving meanwhile are recorded in `<home>/deferred-mentions.jsonl`, and queued task jobs in
   `<home>/deferred-tasks.jsonl`; both run first after the restart.
4. `git merge --ff-only`, `npm ci` when `package-lock.json` changed, and starts the listener
   again.

Every listener start is a new process that reads `factory.yml` and the project files, so a merged change
to the configuration applies at the update restart that follows it.

A listener that exits on its own is restarted after a backoff (5 s, doubling, at most 5 min);
five configuration-error exits in a row stop the watch with exit code 2. With `watch.notify`
set and `SLACK_BOT_TOKEN` available, update, refusal and failure notices are posted to that
channel. Only one watch runs per factory home (`<home>/watch/watch.lock`). A change to
`src/watch/` itself takes effect when the watch is started again.

Stopping: Ctrl+C stops checking, lets the listener finish its run and queued mentions, and exits
0; a second Ctrl+C kills the listener and exits 1. SIGTERM to the watch alone drains the
listener, then exits 0. Both post `Anthill factory offline. Was running on <user>@<host>` in the project channels; a self-update restart posts neither the offline nor the online message. The full contract is [WATCH_SPEC.md](WATCH_SPEC.md).

Web server: the watch also runs a small Fastify server as a second child process. For now it
answers `GET /hello` and serves a read-only dashboard: open `http://127.0.0.1:4280/` to see Ongoing and
Completed tasks, refreshed every 15 seconds (needs JavaScript). Tasks that are stuck (blocked, waiting,
refused, crashed, dry run, inconsistent, unreadable) come first, with the reason and what to do. A
running task's step is inferred ("around"). A task with an open PR is listed under Completed
("review and merge if still open"), since merges are not tracked. The same data is JSON at
`GET /api/v1/overview`. Click a task's id or title to open its detail page (`#/tasks/<ID>`): fields, statuses, log, and every run with its timeline, PR, branch, cost and artifact names; its JSON is `GET /api/v1/tasks/:id` (404 for an unknown or malformed id). There is no authentication, so keep the default host. It listens on `web.host`:`web.port` (default
`127.0.0.1:4280`, same machine only; there is no authentication). On every verified update it is
stopped after the listener has drained and started again with it, so it is down only during the
merge and `npm ci`. A crash is restarted with backoff and never stops the listener; Ctrl+C or
SIGTERM stops it with the watch. Start the watch again once after this feature is merged: the
running watch does not reload its own code.

## Scheduled jobs

A scheduled job is an agent loop that runs on a schedule, on one project, and ends with outcomes: a pull request, follow-up tasks, a Slack report. Use it for benchmarks, feature-gap analysis or a review of submitted feedback. Each job is a markdown file `projects/<project>/jobs/<job>.md` (the factory's own jobs: `projects/anthill-factory/jobs/`); the path is protected, so only a person changes it, and the factory loads jobs at start.

```markdown
---
schedule: weekly           # hourly | daily | weekly | 5-field cron, all UTC
tools: [read, edit]        # read | edit | shell; default [read]
outcomes:                  # mandatory or optional; only listed outcomes get a tool
  open_pr: optional
  file_task: optional
  report: mandatory
token-budget: 300000       # tokens in + out
---
Compare the README with the code and open a pull request that fixes what is out of date.
File a task for anything bigger. Report what you found.
```

- **Schedule.** `hourly`, `daily` (00:00), `weekly` (Sunday 00:00), or a cron expression such as `0 9 * * 1-5`, always in UTC. Times missed while the factory is down are not caught up. Runs go one at a time.
- **Outcomes.** The agent ends the run by calling `open_pr`, `file_task` and `report`. A run fails when a `mandatory` outcome was not called. Every change reaches the repository only through `open_pr`, on a `factory/job-…` branch; a job never pushes the default branch. Filed tasks are not started: a person starts them.
- **Report.** Each run opens a thread in the project's Slack channel. At the end it lists the PRs opened and the tasks filed, then the agent's own report.
- **Budget.** When a run uses more than `token-budget` tokens it is halted (checked after each model call) and the thread says so. Ask the factory in that thread to resume the run with a new budget; the controller's `resume_job_run` tool continues it within a minute.
- **Invalid files.** A bad job file is rejected and reported per file by `factory listen` (stderr, at start) and `factory check-config` (exit 2); the other jobs still load.

The full format is in [docs/spec/17-scheduled-jobs.md](docs/spec/17-scheduled-jobs.md).

## Escalations

An agent of a task run cannot abort. When it cannot proceed it calls `escalate` with a message about the problem, and its run waits. The controller answers in a session of its own for the task (the first escalation opens it with the Slack thread, the task and its log; later ones continue it). It can reply so the agent goes on, abort the job, halt the task and relaunch it with different parameters (`resume_task`), file a task that blocks it (reported in the thread, the task waits for it; the controller judges each blocker, starts it on its own when it is safe, and otherwise pings the thread naming the blocker and the blocked task), or ask in Slack: the task is then `waiting` until the answer leads the controller to `resume_task` it. The third escalation of a step in one run cancels the run as an error. The session is `work/<ID>/escalation.json`; `models.escalation` picks its model (default `sonnet`). See [FACTORY_SPEC.md](FACTORY_SPEC.md) §4.9.

## Where state lives

All runtime state is in the factory home (`home` in `factory.yml`), which git ignores:

```
<home>/
  tasks/<ID>.md          task files: description, acceptance criteria, evidence, log
  tasks/sequence         highest allocated task number
  runs/<ID>/<n>/         one directory per task run: step artifacts, agent transcripts, report.md, run.json, metrics.json
  runs/threads/<ts>/     one directory per thread run
  repos/<project>/       the factory's own clone of each project
  worktrees/<ID>-<n>/    the git worktree of a task run, removed when the run ends; its branch is kept
  work/<ID>/             brief, plan, mock-ups, sign-offs, the standing order and the escalation session (`escalation.json`) of a task, kept across runs
  feedback/<channel>-<ts>/  one report per `/feedback` message (see "Giving feedback")
  feedback/archive/<name>/  reports marked handled by the controller
  controller/            questions the controller asked in a thread and waits for an answer to
  deferred-mentions.jsonl  mentions recorded by a drained listener, replayed on its next start
  slack-intake.json      when the listener was last connected and the messages it took in, for the catch-up after downtime
  overseer/journal.md    the overseer's journal (survives restarts)
  runs/overseer/         the overseer's agent transcripts
  logs/factory.log       the listener's log (info lines, `ERROR` lines, crashes), rotated at start
  logs/archive/          earlier logs as factory-<timestamp>.log, deleted after 7 days
  watch/                 the watch's lock, verify worktrees and refused-sha logs
```

A run can be understood from its task file and its run directory alone.

`metrics.json` (task and thread runs) holds, per step and in total, the time spent, retries, tokens
in and out, each agent's context size at its start and end, and the approximate cost in USD, with the
task's type and project. The message that concludes a task run carries the key figures. The schema is
in [FACTORY_SPEC.md](FACTORY_SPEC.md) §4.4; the facade that records it, `src/metrics.ts`, is an interim
stand-in for OpenTelemetry.

## Development

```
npm run typecheck
npm test
```

`npm run eval` runs the loop-back eval by hand, with real agents: it compares the session strategies on scripted tasks (see [EVAL_SPEC.md](EVAL_SPEC.md) Part B).

Tests call no Slack, GitHub or model. The design, the verification rules and the known limits are
in [FACTORY_SPEC.md](FACTORY_SPEC.md) (§7 Verification, §13 Known limits).
