# Interactive sessions

## What it does

An interactive session turns a Slack thread into a live conversation with one agent. Use it when the
automatic flows (plan, build, debug) do not fit: debugging the environment the factory runs in, inspecting
logs and run directories, or handling something non-standard.

The agent has shell and file tools in the factory checkout and the factory's task tools (list, resume,
stop and close tasks, ask for an update). Once a session is open, every message in the thread, mention or
not, from anyone, goes to the agent with the sender's name, and its replies are posted in the thread.

## Value

- One place to investigate and fix problems without leaving Slack or logging in to the host.
- The whole thread can take part; the agent knows who is speaking.
- Task control (resume, stop, close) and factory updates are available from the same conversation.
- Sessions survive an automatic update: they are saved and resume in the same thread.

## How to exercise it

1. Mention the bot with a request such as:
   - `@factory start an interactive session`
   - `@factory start an interactive session with opus`

   The model is `haiku`, `sonnet` or `opus` if named, else `sonnet` (`models.session`).
2. Write in the thread. While a message waits for its reply it shows :brain:; the top-level message shows
   :speech_balloon: while the session is open.
3. End it by asking the agent to close the session, by 30 minutes without messages, or by reacting with
   :octagonal_sign: on the top-level message. The top-level message then shows :white_check_mark: and
   the thread works as usual again.

Interactive sessions need the Slack listener; `factory run` has no session manager.

Note: the agent has a shell, so use sessions only where you trust the people in the channel.

## Key files

- `src/steps/session.ts`: the thread step that launches a session.
- `src/session/manager.ts`: the session manager (relaying messages, turns, closing, idle timer, reactions).
- `src/session/store.ts`: saving and restoring open sessions across restarts.
- `src/session/tools.ts`: the tools given to the session agent.
- `src/prompts/session.md`: the agent's prompt.

## Acceptance criteria

- "start an interactive session [with opus]" opens a session on the chosen model, defaulting to `sonnet`.
- Every later human message in the thread reaches the agent, and its reply is posted in the thread.
- :octagonal_sign: on the top-level message, an explicit request or 30 idle minutes ends the session.
- Open sessions resume in the same thread after a restart.

## Spec

Details are in [docs/spec/04.7-interactive-sessions.md](../spec/04.7-interactive-sessions.md); see also
the "Interactive sessions" section of [README.md](../../README.md).
