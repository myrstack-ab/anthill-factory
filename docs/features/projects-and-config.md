# Projects and configuration

One `factory.yml` describes an installation: which Slack channels belong to which project, which
models run each step, and how the factory is dispatched. Each project is a repository the factory
clones, works in and opens pull requests against. All runtime state lives in one directory, the
factory home, so a run can be inspected, retried or moved by looking at files.

Entry points: `factory.yml`, `factory config`, `factory run`, `factory retry`, `factory attach`.

## Prerequisites

- Node.js 22 or later, and `npm ci` run in the checkout.
- `git` and the GitHub command-line tool on the PATH, with push and pull-request rights on the
  projects (a GitHub App or the machine's own login).
- Claude Code logged in on the machine, or `ANTHROPIC_API_KEY` set.
- Headless Chromium for pictures: `npx playwright install chromium` (on Linux/WSL also
  `sudo npx playwright install-deps chromium`).

## Where to run it

Project commands (`build`, `lint`, `test`) run in the shell the factory is started from, so start
it from a shell with the project's toolchain on its `PATH`, on an operating system where the
project's own tests pass; the factory refuses a project whose tests fail before any change. Run
one factory process per factory home. The production factory is a launchd service on a Mac mini:
see [macos-server.md](../macos-server.md).

## Configuration

`factory.yml` (loaded and validated by `src/config.ts`) holds:

- `home`, `task-prefix`: the factory home and the prefix of task ids (`FAC-27`).
- `slack.channels`: channel id → project name; `slack.triggers`: rules that start a workflow from
  a matching top-level message.
- `models.*`: the model of each agent step, with defaults.
- `dispatch.concurrency-limit`, `dispatch.pending-limit`: how many runs execute and queue at once.
- `dry-run`: write the verification report but skip the push and the pull request.
- `agents.session`, `agents.cache-ttl`, `agents.warm-minutes`: agent session strategies (below).

`factory config` shows the configuration the factory loaded, so you can check a change before
restarting. A bad value is a configuration error (exit code 2) naming the key. The full key
reference is in the README, [08-configuration.md](../spec/08-configuration.md) and
[08.1-project-config-reference.md](../spec/08.1-project-config-reference.md).

## Adding a project

1. Add a channel to `slack.channels` in `factory.yml`, mapping its id to the project name.
2. Add the project's own config (its build, lint and test commands and options) under `projects/`;
   the keys are in the project config reference linked above.
3. Run `factory config` to validate, then restart the factory. It clones the repository into
   `<home>/repos/<project>/` on first use.

From the anthill-factory Slack channel you can also ask the bot to onboard a project (a git repo and a Slack
channel of the workspace). It opens a pull request on the factory repo with `projects/<name>.yml` and the
`slack.channels` entry, activates the project at once (a restart before the merge drops it until you merge the
pull request), checks the environment, and starts a test task that adds `ANTHILL_FACTORY.md` to the repo. It
never edits the live checkout.

Both `factory.yml` and `projects/` are protected paths: pipeline tasks never change them; only the onboarding pull request, which a person merges, adds to them.

## State on disk

Everything is under the factory home (default `./data`, not in the code repo's git):

- `tasks/<ID>.md`: one file per task (`src/tasks/store.ts`); `tasks/sequence` holds the last number.
- `runs/<ID>/<n>/`: one directory per run: step artifacts, agent transcripts, `report.md` and the
  `run.json` timeline (`src/runs/rundir.ts`).
- `repos/<project>/`, `worktrees/<ID>-<n>/`: the factory's clone and one worktree per run.
- `work/<ID>/`: slots kept across runs (`context`, `brief`, `spec`, …).

`factory run <ID>` starts a task, `factory retry <ID>` runs it again and
`factory attach <ID> <slot> <path>` gives it a document such as `context` or `spec`. Layout
details: [06-factory-home.md](../spec/06-factory-home.md).

## Agent session strategies

`agents.session` decides how a `plan` revision or an `implement` call with findings gets its
context:

| Value | Behaviour |
|---|---|
| `cold` (default) | A new session with the full prompt. |
| `warm` | Resumes the step's previous session with a short follow-up. |
| `notes` | A new session, told which files the previous call read. |
| `auto` | `warm` within `agents.warm-minutes` of the previous call, else `notes`. |

The first call of a step always starts fresh. `agents.cache-ttl` (`5m` or `1h`) sets the prompt
cache lifetime; `warm-minutes` must be below it. Rationale and measurements: `EVAL_SPEC.md` Part A.

## Acceptance

- A valid `factory.yml` loads and `factory config` prints it; an invalid one exits with code 2.
- A task run leaves its files only under the factory home.
- `agents.session` changes how loop-back calls start, with `cold` when unset.
