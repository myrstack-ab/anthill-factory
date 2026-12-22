Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 3. Trigger and Slack behaviour

- The bot acts only on an `app_mention` event in a channel listed in the
  factory config. It reads no other messages.
- On a mention it sets the status reaction `:mailbox:` (with `:ant:`) on the
  thread's top-level message, then reads the whole thread the mention is in (or the single message when
  the mention is not in a thread).
- All bot replies go to that thread.
- Apart from the status reactions, an interactive session shows `:brain:` on each user message it has
  accepted until the reply is posted (per message, not on the top-level message; see 4.7). Only the harness
  sets it.
- Status reactions (`Channel.setStatus`): the thread's top-level message always
  carries `:ant:` (the factory is involved) and exactly one status reaction;
  a change adds the new reaction and removes the previous one, and a reaction
  already present or absent is not an error. The mapping:

  | Reaction | State |
  |---|---|
  | `:mailbox:` | reported and can be acted on (a mention received, a task filed or reopened) |
  | `:wrench:` | a task run picked up, or resumed after input |
  | `:question:` | awaiting user input (a task run suspended) |
  | `:mag:` | pull request submitted, task in verification |
  | `:bug:` | failed or crashed (an abort) |
  | `:x:` | rejected, closed, stopped on request, or concluded without carrying out the request |
  | `:white_check_mark:` | completed (an investigation concluded, a retry submitted, an interactive session ended) |
  | `:rocket:` | shipped: PR-Watch saw the task's pull request merged and set the task `done` |
  | `:speech_balloon:` | an interactive session is open on the thread; the checkmark replaces it when the session ends |

  A failing reaction call never fails a run: it is logged or reported in the run's errors.

- A mention runs only the thread pipeline, so a task exists as soon as it is
  filed. Running filed or retried tasks is the job of the **dispatcher**: a
  FIFO queue in the `factory slack` process that runs at most
  `dispatch.concurrency-limit` task runs at once (default 2). It holds at most
  `dispatch.pending-limit` further jobs (default 5), queued or waiting for
  input: ongoing jobs are at most `concurrency-limit + pending-limit`. A task
  over that total is not started; it is set to `blocked` and the thread is
  told "not started … Mention me in this thread again to retry". A task that
  waits for input (§4.3) stops counting against the running limit and the next
  queued task starts; a later mention in the same thread resumes it and is
  never refused. If all ongoing jobs wait, nothing starts (accepted deadlock).
- Every thread read returns the whole thread, the factory's own posts included (the root and the replies), in thread order, each marked `factory: true` (a factory post). There is no option: every reader gets the same thread. Agent prompts show each message once: a message shown in another block (the request, an earlier question, the ideation transcript) is left out of the `thread` block, and a ts is never repeated. Logic that needs a person's words (sign-off and ideation answers, the requester, the unsupervised quote, the shutdown confirmation, the trigger fallback, a debug link) ignores factory posts. The trigger, catch-up and session-relay filters are unchanged: a factory post never starts a run and is never relayed into a session.
- A thread with an open interactive session (§4.7) is the exception: every human message in it, a mention or not, goes to the session with the sender's name, outside the queue. The listener also reads `reaction_added`: a `:octagonal_sign:` on the top-level message closes the session. The app needs the scopes `reactions:read` and `users:read` (sender names); without them names fall back to user ids and the stop sign does nothing.
- A later mention in the same thread files only requests whose source message
  has no task yet (matched on `source`, §5), and starts a new run for every
  task from that thread that is `blocked` or `waiting`, or `triaged` with
  `auto: no`, except a task a controller request stopped (`stopped.json`, §4.2), which
  only a controller `resume_task` starts. A `waiting` task's run starts at the step it is suspended at
  (§4.1), except that a mention naming a task (`go FAC-31`, or a link to its plan
  message) starts only that task, several waiting tasks with none named start
  none (the factory asks which one), and a task whose `after` is unfinished is
  held (§4.6). A thread with neither ends with `stop` ("no new requests").
  A mention that answers an existing task (a sign-off answer, a reply to an
  `auto: no` question) files nothing: `extract` sees the thread's tasks and
  does not list answers to them as requests; the answer reaches the task
  through its re-run.
- Every mention goes to the `controller` agent first, the single entry point of the factory (§4.2).
  It files new work, operates tasks that are already filed (implement, run, retry, resume, force
  or change one) and reports on tasks and runs; a request to operate a task files nothing and does
  not re-run the thread's other tasks. It only records what is to be done and the harness starts
  the tasks and runs it recorded (§4.2). The task may be named by key, e.g. `FAC-12`, from any
  thread of the channel, or be one of the thread's own ("force it"). Sign-off answers, questions
  about the project's code and the other workflows follow the controller as its `then` (§4.2).
- A status request ("what's blocked?", "what is running?", "which PRs need merging?") is answered
  by the controller from its tools; it starts nothing (§4.2).
- When the `controller` needs an answer it asks in the thread and starts
  nothing. A later mention in that thread is read by the controller with the question in view; once it ends
  with `done` the question is dropped.
- **Buttons (FAC-33).** The plan sign-off (a second message after the spec upload, because
  `files.uploadV2` takes no blocks) carries **Go** and **Abandon**; the shutdown question carries
  **Confirm shutdown** and **Cancel**. A click is a Bolt `block_actions` payload delivered over the
  Socket Mode connection once `interactivity.is_enabled` is true in the app manifest: no request URL,
  no new scope (`chat:write` covers `chat.postMessage` with blocks and `chat.update`) and no new
  event. The listener acks within 3 s, then queues the click in the same queue as the mentions, so a
  click never races a run. Action ids are in the `factory.` namespace; a click in a channel that is
  not configured is ignored, and a replayed `action_ts` is deduped. The click is handled by plain
  code (no agent): only the task's requester (plan) or the person who asked (shutdown) may click;
  another user's click does nothing. A click on an answered or stale question replaces the message
  with a note. The message is replaced with the outcome (`chat.update`), which removes the buttons.
  A click during a drain is dropped and the buttons stay. The text replies remain a working
  fallback, and the only way to ask for changes. **Manual manifest update** for an existing app: set
  `interactivity.is_enabled: true` (App Manifest, or Interactivity & Shortcuts → On), save, restart
  `factory watch`; see README *Slack setup*.

- **Filed-task prompt (FAC-54).** Every task the factory files (controller `file_task`, extract `file`
  and workflow triggers, `factory-debug`, GitHub issue import, the overseer) is announced by one
  message per task, built and posted by `src/pipeline/filed-prompt.ts` (`postFiledPrompt`): `Filed
  FAC-n (type): title`, plus ` — after …` for dependencies, and three buttons. **Suspend** cancels a
  queued run, stops a running one (stop marker plus in-process signal, as `stop_task`) and sets the
  task `blocked` until a controller `resume_task`. **Remove** does the same and sets the task
  `discarded` (refused in `validation`; a run stopped by it ends `discarded`). **OK** only removes the
  buttons and changes nothing. Any user in the channel may click; the clicker is logged. A click on a
  finished or missing task replaces the message with a note.
- `judge` always receives the current thread as context next to the task, so
  an answer given in the thread after an `auto: no` verdict is taken into
  account by the new run. `judge` may then revise the task's description and
  acceptance criteria.

### GitHub issues trigger

A project can also take its tasks from GitHub issues. The optional `github-issues` block of
`projects/<name>.yml` (§8) turns it on; without the block nothing is polled.

- **Polling, not webhooks.** GitHub has no websocket feed for issues and the factory has no public hostname,
  so `factory slack` lists the repository's issues once per `interval-minutes` (default 5) for every project
  with `github-issues.enabled`. Polls never overlap; a failed poll is logged and tried again at the next one.
- **Label.** Only open issues with the configured `label` (default `READY`) are imported. An issue that already
  carries `SUBMITTED_TO_FACTORY` is skipped; to submit it again, remove that label.
- **Import on request.** The controller's `import_github_issue(issue)` tool (§4.2) imports one named issue of the
  project's repository by number (`7`, `#7`, `owner/repo#7` or the issue URL), for example "import issue #12".
  It runs the same steps as the poll (own thread, task, dispatch, label and comment) but **bypasses the label
  check**: the issue need not carry `label`. It still skips a closed issue and one that already carries
  `SUBMITTED_TO_FACTORY`, and an issue that is already a task is reported, not imported twice. The tool returns
  the new task id, or an error when the issue cannot be fetched or the project has no enabled `github-issues`
  block. It works only under `factory slack`, and shares one queue with the poll so they cannot file an issue twice.
- **Own thread.** For each new issue the factory posts a top-level message in the project's Slack channel. That
  message is the task's thread, so updates, go/no-go requests, buttons and controller commands work as for any
  task. The task is filed with that thread as `source` and `issue: <owner>/<repo>#<number>` (§5), then dispatched
  and run through the same pipeline as a Slack-originated task: `judge` first, which picks the flow (§4.2).
- **Label and comment.** After import the factory adds the `SUBMITTED_TO_FACTORY` label (creating it when missing)
  and comments on the issue: the task id, what happens next (dispatched automatically, or waiting for someone
  to start or approve it in the Slack thread), and that later edits to the issue will not be honored because the
  factory backlog is the canonical record of the task. A failure to label or comment is logged and never loses the task.
- **Local copy is master.** An issue is imported once (the task's `issue` field is the dedupe key); later changes
  to the issue do not alter the task.

### Online and offline messages

Once the listener is connected and the GitHub issue pollers run, it posts one top-level message in
every channel of `slack.channels` (so a project with two channels gets two). The text is the headline
`Anthill factory online. Running on <user>@<host>` (the OS user and hostname of the process) and a summary line
`<project> · <repo>@<base> · issues: <label> / <n> min`. When `github-issues` is absent or
`enabled: false`, the headline ends with `(issue listening is off)` and the summary says `issues: off`.

When the listener stops for good (SIGINT, SIGTERM, a drain by `factory watch` being stopped, or a
shutdown request) it posts `Anthill factory offline. Was running on <user>@<host>` in every channel, after the in-flight work has finished and
before the process exits. A drain for a self-update restart (`{ type: 'drain', restart: true }`) and the
listener respawned after it (`FACTORY_LISTENER_RESTART=update`) post neither message.

A failed post is logged (`presence: could not post in <channel> — <reason>`), each post is capped at
10 s, and start and stop go on normally. A crash or kill posts nothing.

## Control flags in mentions

A mention may start with control flags: `<@bot> /factory debug this`. After the bot mention the parser
reads zero or more `/name` tokens (name `[A-Za-z][A-Za-z0-9-]*`, case-insensitive) and stops at the first
token that is not registered. A `/word` later in the text, or one not registered, is ordinary text. A
mention without a flag takes the normal path, unchanged. The flag must follow the mention, because Slack
treats a message that starts with `/` as a slash command.

Flags are looked up in a registry (`src/control-flags.ts`, `CONTROL_FLAGS`) that maps a name to a handler.
A handler receives the mention's target project and the set of projects with a loaded pipeline, and either
continues with a (possibly changed) target or refuses with a reason. Handlers run in flag order; the first
refusal stops. A new flag is one more registry entry; the parser and routing do not change. The flags are
kept on the mention (`Mention.flags`) and in `deferred-mentions.jsonl`.

**`/factory`** handles the mention in the factory project's (`anthill-factory`) context whatever channel it
came from, so factory-only flows such as `debug` apply; replies stay in the original thread. Tasks it files
are recorded under `anthill-factory`, and the dispatcher runs every task in the pipeline of the project
recorded on the task. If the factory project is not configured (no channel in `slack.channels` maps to it)
or not reachable, the thread gets a failure message, its status is set to `failed`, and no task is created
or run.

In a thread owned by an interactive session the raw text is relayed and flags are not read. Trigger rule
messages never mention the bot, so they carry no flags.

### Feedback reports (`/feedback`)

An `app_mention` whose text, after the leading `<@…>` mentions, starts with `/feedback` (any case,
followed by whitespace or the end) is a feedback request; the rest of the text is the message (may be
empty). It goes through the same dedupe and queue as a mention but never to the thread pipeline and never
to an interactive session (`message` events skip the relay for it too). Handling it calls
`storeFeedbackReport`: one folder `<home>/feedback/<channel>-<messageTs>/` with the message, the whole
thread, copies of the linked tasks, runs, work directories, sessions and controller files, and the
files attached to the message, downloaded with the bot token (scope `files:read`; files over 50 MB
and HTML login pages are refused). A failed download or thread read is recorded in `report.json` and
the rest is kept. Layout: §6. The controller can list, read and archive reports (§4.2). The bot then reacts to the message with `:memo:`; it posts no reply,
sets no status reaction and starts no task, run or pull request. A deferred feedback mention keeps
its `feedback` text in `deferred-mentions.jsonl`.

## Trigger rules (`slack.triggers`)

Besides `app_mention`, the listener subscribes to `message` events (bot events `message.channels` and
`message.groups`, scopes `channels:history`/`groups:history`) when `slack.triggers` has rules. A message
starts a run when it is top-level (no `thread_ts`, or `thread_ts` equal to `ts`), has no `subtype` (so
edits, deletes and joins are ignored), no `bot_id` and has a `user`, is in a channel of the rule, does not
mention the bot, and its text matches the rule's regex. The first matching rule, in config order, wins.
The run is queued like a mention (same `${channel}/${ts}` dedupe, reaction and thread, run directory
`runs/threads/<ts>`), and the `controller` step uses the rule's workflow as its follow-on without an agent call. A message that
mentions the bot is left to the `app_mention` path, so it starts one run. A deferred trigger mention keeps
its `workflow` in `deferred-mentions.jsonl`.
