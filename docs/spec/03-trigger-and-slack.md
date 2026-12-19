Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 3. Trigger and Slack behaviour

- The bot acts only on an `app_mention` event in a channel listed in the
  factory config. It reads no other messages.
- On a mention it adds a reaction to the mentioning message (acknowledgement),
  then reads the whole thread the mention is in (or the single message when
  the mention is not in a thread).
- All bot replies go to that thread.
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
- The bot's own messages are never part of the thread the factory reads.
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
- Every mention is classified first by the `router` (§4.2). A **Controller**
  request (implement, run, retry, resume, force or change a task that is already
  filed) files nothing and does not re-run the thread's other tasks; it goes to
  the `controller` agent, and the harness starts the runs it records (§4.2). The
  task may be named by key, e.g. `FAC-12`, from any thread of the channel, or
  be one of the thread's own ("force it").
- A status request ("what's blocked?", "which PRs need merging?") is a controller
  request that starts nothing: the agent reports on the open tasks and files and
  changes nothing (§4.2).
- When the `controller` needs an answer it asks in the thread and starts
  nothing. A later mention in that thread that the router takes as the answer
  goes back to it; a mention classified as anything else drops the question.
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
- `judge` always receives the current thread as context next to the task, so
  an answer given in the thread after an `auto: no` verdict is taken into
  account by the new run. `judge` may then revise the task's description and
  acceptance criteria.
