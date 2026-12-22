Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 8. Configuration

Two YAML files, validated on load; an invalid file stops the process with the
offending key.

**Config check.** `npm run check-config` (or `factory check-config [--config <factory.yml>] [--project <name>]`)
checks `factory.yml` and every `projects/*.yml` beside it, offline, without starting anything. It reports each
problem as `<file>: <key>: <message>` and exits 2 (0 when clean, printing `ok <file>` per file). Shape: an
unreadable file, bad YAML, an unknown key or a misspelled enum value (`agents.session`, `pr-watch.*.workflow`,
`mcp.*.steps`, `slack.triggers.*.workflow`). References, checked only after the shape is valid: every server named in a project's `mcp` is defined in `factory.yml` `mcp`; every
`models.<step>` and `debug.model` is a known model (`haiku`, `sonnet`, `opus` or a `claude-…` id); every project
in `slack.channels` has its `projects/<name>.yml`; every trigger workflow exists in its project (the rule
`factory slack` applies too); a project file's `name` equals its file name; `debug` is set only on projects
other than `anthill-factory`. Loading is not stricter than before, so an installation never fails to start
because of the check. The watch runs the check when it verifies an update (§14), and the `config-change` flow (§4.2)
runs it on every change to a project file.

**`factory.yml`** — the installation:

```yaml
home: ./data
task-prefix: FAC
slack:
  channels:            # channel id → project name
    C0123ABCD: spark
  triggers:            # optional: start a workflow from a message, without a mention
    - project: spark          # required: a project named in slack.channels
      channel: C0123ABCD      # optional: one of that project's channels (default: all)
      match: '\[Error report' # required: JavaScript regex source, no flags; `[Error report` alone is invalid
      workflow: product-debug # required: a request type (change, question, controller, debug, product-debug, session); the controller makes no agent call and continues with it
models:                # model per agent step
  extract: haiku
  judge: sonnet
  review: sonnet
  implement: sonnet    # optional, default sonnet
  survey: haiku        # optional, default haiku (the survey before plan, §4.5)
  plan: opus           # optional, default opus
  sketch: sonnet       # optional, default sonnet
  investigate: sonnet  # optional, default sonnet
  accept-plan: sonnet  # optional, default sonnet (the acceptance scenarios, planned blind to the change, §7.6)
  accept: sonnet       # optional, default sonnet (the acceptance tester that uses the built project, §7.6)
  sign-off: haiku      # optional, default haiku (both sign-off gates)
  controller: sonnet   # optional, default sonnet (the Controller agent, the entry point of every mention, §4.2)
  session: sonnet      # optional, default sonnet (the interactive session agent when the launch message names no model, §4.7)
  revise: sonnet       # optional, default sonnet (the revision flow's agent, §4.2)
  product-debug: sonnet # optional, default sonnet (the product-debug thread step and its readers; a project's debug.model wins)
  factory-debug: opus  # optional, default opus (the factory-debug thread step and its readers, §4.2; anthill-factory only)
  reader: haiku        # optional, default haiku (the reader agents, §9; not a step)
  overseer: sonnet     # optional, default sonnet (the overseer that watches failed jobs, §4.8)
  escalation: sonnet   # optional, default sonnet (the controller session that answers worker escalations, §4.9)
dry-run: false         # true: open-pr writes the report and skips push and PR
agents:                # optional
  session: cold        # cold | warm | notes | auto; default cold (below)
  cache-ttl: 5m        # 5m | 1h: the prompt cache lifetime of every agent call; default 5m (below)
  warm-minutes: 4      # auto: the longest gap after which a session is resumed; below cache-ttl, default 4 (5m) or 55 (1h)
dispatch:              # optional: the task dispatcher (§3)
  concurrency-limit: 2 # integer >= 1: task runs at once (default 2); 1 when the project's commands are not parallel-safe
  pending-limit: 5     # integer >= 0: more jobs queued or waiting for input (default 5); ongoing <= concurrency + pending
overseer:              # optional: the agent that watches failed jobs (§4.8)
  enabled: true        # default true
  compact-tokens: 200000 # integer >= 20000: the context size at which it updates its journal and compacts (default 200000)
  journal-chars: 20000 # integer >= 2000: the journal's longest length before it is summarized (default 20000)
  channel: C0123ABCD   # optional: Slack channel for its systemic suggestions (default watch.notify; none: in the thread)
watch:                 # optional: the self-updating run (§14)
  interval-minutes: 5  # how often the upstream is checked (default 5)
  notify: C0123ABCD    # Slack channel for update notices; omit for none
web:                   # optional: the watch's web server (§14)
  host: 127.0.0.1      # address it listens on (default 127.0.0.1)
  port: 4280           # integer 1-65535 (default 4280)
mcp:                   # optional: remote MCP servers for agent steps (below, §9.1)
  paper:               # server name: lowercase letters, digits, -; not `factory`
    url: https://mcp.paper.design  # its streamable HTTP endpoint; https only
    steps: [sketch]    # optional: agent steps whose calls get it (at least one, from §9)
```

`mcp` hands remote MCP servers to agent calls. A call of a step listed in a
server's `steps` gets the server and may use all of its tools
(`mcp__<name>__<tool>`); other steps do not see it. The factory keeps no
credentials for these servers; a server that needs a sign-in relies on Claude
Code's own OAuth login for that name and URL, made with an interactive `claude`
of the OS user the factory runs as (§9.1). Without a login the call runs
without the server's tools. `steps` may be left out: the server is then given only to the workflows a project enables
in its own `mcp` key (below).

`agents.session` is the session strategy of a loop-back call of `plan` (a
revision round) or `implement` (a call with findings from `gates`, `prove`,
`review`, or an earlier run). The first call of either step and every other
agent step start a new session in every strategy.

| Strategy | A loop-back call |
|---|---|
| `cold` | A new agent session with the step's full prompt, which carries the previous result and the findings or feedback. |
| `warm` | Resumes the step's previous agent session with a short follow-up prompt (`plan-followup.md`, `implement-followup.md`) that carries only the findings or feedback. When there is no resumable session — no record, a record that is not `resumable`, a record of another cwd, or for `implement` of another run — the call starts a new session with the full prompt and logs `<step>: warm session unavailable, started cold`. Every non-resumed call in `warm` starts a new named session, so a later loop-back can resume it. |
| `notes` | A new agent session with the full prompt plus a notes block: the files the previous call read and the searches it ran (at most 200 entries), with the instruction to re-read only what the findings or feedback touch. |
| `auto` | As `warm` when the step's previous call ended less than `agents.warm-minutes` ago, else as `notes`: a new session with the full prompt and the notes block, logging `<step>: previous session idle <n> min, started fresh with notes` (or `<step>: warm session unavailable, started fresh with notes` when there is no resumable session). Every `plan` and `implement` call runs in a named session, so it stays resumable. The prompt cache keeps a session's history for `agents.cache-ttl`; past that, resuming writes the whole history to the cache again. |

`models.reader` is the model of the reader agents of `survey`, `plan`,
`investigate` and `implement` without a brief (§9). A reader is not a step: it
has no prompt of its own in a run, no transcript and no metrics entry; its
usage is part of its parent's agent run (§4.4). There is no switch to turn
the survey off: a flow without it is `one-shot`.

`models.overseer` is the model of the overseer (§4.8), default `sonnet`. The `overseer` block turns it
off (`enabled: false`), sets the context size that starts compaction (`compact-tokens`, default 200000,
at least 20000), the journal's length limit in characters (`journal-chars`, default 20000, at least
2000) and the Slack channel of its systemic suggestions (`channel`, default `watch.notify`). `overseer`
is also a valid entry of `mcp.<server>.steps`.

`agents.cache-ttl` is the prompt cache lifetime of every agent call, `5m`
(default) or `1h`, passed to the SDK as `settings: { promptCacheTtl }` (§9.1).
A cache write costs 1.25x the base input price with `5m` and 2x with `1h`; a
cache read costs the same either way. The requests of one agent call follow
each other within seconds, so `5m` keeps every cache hit inside a call; `1h`
pays off only when a session is resumed 5-60 minutes after its previous call
(`warm`, `auto`). `agents.warm-minutes` defaults to 4 with `5m` and 55 with
`1h`, and must be below the lifetime: 1-4 with `5m`, 1-59 with `1h`.

An unknown value of `agents.session` or `agents.cache-ttl` is a config error
naming it; an `agents.warm-minutes` outside its range is a config error naming
it. Details: [EVAL_SPEC.md](../../EVAL_SPEC.md) Part A.

Secrets come from the environment (a git-ignored `.env`): `SLACK_BOT_TOKEN`,
`SLACK_APP_TOKEN`, and optionally `GITHUB_APP_ID` with `GITHUB_APP_PRIVATE_KEY_PATH`, which
make the factory's network git commands, `gh` calls and commits act as a GitHub App
([docs/features/github-app.md](../features/github-app.md)).

**`projects/<name>.yml`** — one per project; everything project-specific. The complete list of keys, allowed values, defaults and descriptions is the [project config reference](08.1-project-config-reference.md) (§8.1); the annotated example below is illustrative.

**Project config reference (§8.1).** `src/config-reference.ts` renders §8.1 from `projectConfigSchema` in `src/config.ts` (`z.toJSONSchema`), the same schema that validates the file, so the two cannot drift. Each key carries a `.describe()` in the schema; a key without one, or a schema construct the renderer does not know, throws. `npm run config-reference` (or `factory config-reference`) prints it; the checked-in file is regenerated with `npm run --silent config-reference > docs/spec/08.1-project-config-reference.md`. A test fails when the file differs from the schema. The `configure` agent (§9) gets the reference in its prompt and may use only the keys and values it lists.

```yaml
name: spark
repo: Dwight-D/spark         # GitHub owner/name
base: main
stack: >                      # free text handed to every agent step
  Go CLI and MCP server for a personal knowledge graph.
commands:                     # each optional; an absent command is skipped
  build: go build ./...
  lint: go vet ./...
  test: go test ./...
tests: ["**/*_test.go"]       # globs identifying test files
protected: [".github/**", "**/.env*", "go.sum"]
limits:                       # files and lines are raised by the `solution` flow (§4.2)
  files: 10
  lines: 400
  rewinds: 2
  step-timeout-minutes: 20
  revision-rounds: 3          # optional, default 3: rounds per sign-off gate
mcp:                          # optional: MCP servers per workflow; absent or a missing workflow means no MCP
  solution: [paper]           # names from factory.yml `mcp`; keys: the flows, question, debug, product-debug, session
  one-shot: [paper]
accept:                       # optional: how the acceptance tester uses the project (§7.6)
  enabled: true               # optional, default true; false: the accept step is skipped
  kind: cli                   # required inside the block: cli | web | service | library
  start: ./spark gui --no-open --port {port}  # optional long-running program, started and stopped by the harness
  url: http://127.0.0.1:{port}/               # optional: the harness waits until it answers
  ready-timeout-seconds: 60   # optional, default 60
  notes: >                    # optional free text for the tester
    Build with `go build -o <scratch>/spark .`; use a fresh SPARK_DB in the scratch directory.
debug:                        # optional: the product-debug workflow (§4.2; not in anthill-factory)
  context: |                  # optional free text injected into the debugger's prompt
    Read docs/ARCHITECTURE.md first. Reproduce with the test suite before guessing.
  model: sonnet               # optional; else models.product-debug, else sonnet
github-issues:                # optional: absent means GitHub issues sync is off
  enabled: true               # required inside the block
  label: READY                # optional, default READY: only open issues with this label are imported
  interval-minutes: 5         # optional, default 5: minutes between two polls
```

`mcp` enables the remote MCP servers of `factory.yml` per workflow: the flows (`one-shot`, `solution`, `investigate`,
`revision`, `config-change`) and the thread workflows `question`, `debug`, `product-debug` and `session`. Every agent
call of a listed workflow gets the named servers and all their tools, next to those given by `steps`. A workflow with
no entry gets no MCP server (the default). A name not defined in `factory.yml` `mcp` fails the load; an unknown
workflow key is rejected.

`accept` tells the `accept` step (§7.6) how a person meets the project. `kind` names the surface; `start` is a
long-running program (a dev server) the harness starts in the worktree before the tester and stops after, with
`{port}` in `start` and `url` (and `PORT` in its environment) set to a free port; `url` is where it answers;
`notes` is free text for the tester: how to build and run the project, sample data, what never to touch. Without
the block the step still runs and the tester works it out from the stack and the README; `enabled: false` skips it.

`debug` configures the `product-debug` workflow, which is mutually exclusive with `factory-debug` (it exists only
in projects other than `anthill-factory`). `context` holds project-specific instructions for the debugger agent
(files to read, techniques to use); `model` overrides the debugger's model. Unknown keys in the block are rejected.

`github-issues` turns on the GitHub issues intake of §3: `factory slack` polls the project's repository
(`repo`) every `interval-minutes` and imports each open issue that has `label`. It also enables the controller's on-request import (`import_github_issue`, §3), which imports a named issue without checking `label`. Unknown keys in the block are
rejected.

`pull-requests` configures the PR review gate (§16); optional, absent means the defaults below:

```yaml
pull-requests:
  auto-merge:
    mode: explicit_approve    # explicit_approve (default) | explicit_deny
    rules: [docs-only]        # names of hard-coded rules, at least one, default [docs-only]
```

`explicit_approve`: a pull request is merged only when a listed rule passes. `explicit_deny`: it is merged
unless a listed rule fails. A bad `mode`, an unknown rule, an empty `rules` list or an unknown key is rejected.
The block starts nothing by itself: see `pr-watch` `workflow: pr-review` below to enable automatic review.

`pr-watch` turns on PR watching (§15); absent means off:

```yaml
pr-watch:
  interval-minutes: 5        # positive, default 5
  max-invocations: 3         # positive integer, default 3: runs per pull request and trigger
  conflict:      { enabled: true }                       # workflow default: revision
  checks-failed: { enabled: true, instructions: "Run npm test locally first." }   # default: revision
  green:         { enabled: true, workflow: notify }     # default: notify
```

Each trigger block needs `enabled`; `workflow` is `revision`, `notify` or (on `green` only) `pr-review`; `instructions` (non-empty) is
handed to the workflow; `max-invocations` overrides the block's cap for that trigger. A trigger without a block
is off. Unknown keys are rejected.

A run order can change the limits and the models for one task (§4.2).

**`slack.triggers`** validation: `match` must compile with `new RegExp`; `workflow` must be a request
type; `project` must be a value of `slack.channels`; `channel`, when given, must map to that project;
unknown keys are errors. `factory slack` also rejects a rule whose workflow the project has no use for
(`debug` outside the factory's project, `product-debug` inside it). Example for the portal project:
`{project: portal, match: '\[Error report', workflow: product-debug}`. The rules are read at start.
