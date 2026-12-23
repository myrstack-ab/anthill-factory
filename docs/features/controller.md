# Controller

The controller is the single entry point of the factory. Every mention of the bot goes to it first. It is
the control plane: it files new work, starts, resumes, stops and closes filed tasks, reports on state and
asks back when a request is unclear. It does no work itself and does not answer questions about the
application's code; it records what the factory is to do, and the factory picks it up from its regular
work queue.

The value: one place to say what you want, in your own words, from any thread in the channel. A composite
request ("file these two, stop FAC-3, rerun FAC-5 and tell me what is running") is handled in one mention
and answered in one reply.

## When it acts

| Circumstance | What the controller does |
|---|---|
| New request (no task key) | Files a task with `file_task`; judge and the flow take it from there. |
| Task key given, or a thread about one task | Operates that filed task. It never files it again. |
| Ambiguous or incomplete request | Asks back in the thread and starts nothing. |

A question about the project's code goes on to the `investigate` flow; a sign-off answer or feedback in a
task's own thread goes on to extract and file; "start an interactive session" opens a session.

## Commands and example phrases

Say them in your own words; these are examples.

| Command | Example mention | Effect |
|---|---|---|
| implement / again | "implement FAC-6", "FAC-9 again but skip the import screen" | `judge` decides again; your instruction is passed to the run's agents. |
| one-shot | "one-shot FAC-7" | Runs the `one-shot` flow without asking `judge`. |
| force | "force FAC-12" | Builds a task `judge` turned down. |
| stop | "stop FAC-12" | Stops the run in flight and sets the task `blocked`; only an explicit resume starts it again. |
| close | "close FAC-12, it's a duplicate" | Sets the task `discarded`. |
| close (range) | "close everything up to FAC-15" | The bot lists the exact keys and asks; it closes only after your "yes". |
| reopen | "reopen FAC-12" | Sets a closed task back to `triaged`; starts nothing. |
| status | "what's blocked?", "status of FAC-6" | Read-only report of what each task needs from you. Starts and changes nothing. |
| shutdown | "shut down the factory" | Posts an "are you sure"; a "yes" with a mention from the same person drains the watch and exits. |
| onboard | "onboard github.com/acme/widget with #acme-dev" | Only in the anthill-factory channel. Validates the repo and channel, opens a config pull request on the factory repo, activates the project, runs sanity and dev-environment checks, and starts a test task that adds `ANTHILL_FACTORY.md`. The bot asks for any missing repo, channel or commands first. |
| limit overrides | "FAC-12 again, allow 800 lines" | Changes a limit (files, lines, rewinds, step time limit, sign-off rounds, a step's model) for this task only. |

## Asking back

If a request can mean two things, or something needed is missing, the bot asks in the thread and starts
nothing. Mention it there with your answer; you need not repeat the request or the key. Mentioning it about
something else drops the question. Close never happens on a range or description without your confirmed keys.

## How to exercise it

1. Mention the bot in the channel: `@factory stop FAC-12`.
2. Read its reply: it says what it will do, then the run's messages go to the task's own thread.
3. Ask something vague ("close the old ones") and answer its question with "yes" or the keys.

## Escalations from worker agents
Worker agents of a task run `escalate` to the controller instead of aborting (FACTORY_SPEC §4.9). The first escalation of a task opens a controller session with the thread, the task, its log and the run; later ones continue it. The controller replies so the worker continues, aborts the job, halts and relaunches the task (`resume_task`), files a blocking task and holds the task behind it (`file_blocker`), or asks in Slack, which leaves the task `waiting` until it is resumed with `resume_task`. The third escalation of a step in a run cancels the run as an error.

## Key files

- `src/steps/controller.ts`: the controller step, its tools and the recording of the actions it decides on.
- `src/agents/github-tool.ts`: the controller-only `github` tool: allowlisted `gh` reads and `pr merge` on the project's repository with the GitHub App token.
- `src/prompts/controller.md`: the controller's instructions: tools, choosing the start step, closing and stopping rules.
- `src/runs/stop.ts`: stops a run in flight and blocks the task.

## Acceptance (high level)

- Every mention reaches the controller before any other step.
- A named task is operated, never filed again; a new request is filed once.
- Ranges and descriptions never close tasks without confirmation.
- A stopped task stays `blocked` until explicitly resumed.
- `onboard_project` refuses outside the anthill-factory channel and on bad input, and then changes nothing; on success it opens the config pull request, activates the project, reports the checks and the server changes needed, and starts the `ANTHILL_FACTORY.md` tweak.

## Spec

See [docs/spec/03-trigger-and-slack.md](../spec/03-trigger-and-slack.md) (FACTORY_SPEC §4.2) for the
contract, and the README sections "Flows" and "Controlling a filed task" for usage.
