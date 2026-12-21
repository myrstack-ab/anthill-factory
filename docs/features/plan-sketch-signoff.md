# Plan, mock-ups and sign-off

Before the factory builds anything non-trivial, it writes down what it intends to do and, where it
matters, lets a person approve it. Mistakes are caught while they are cheap: in a plan or a picture,
not in a finished pull request.

## What it does

- **Plan.** The `plan` step researches the code and writes a solution design: approach, files to
  change, risks, alternatives and tests. The implementer builds from it and the reviewer checks the
  change against it. For a new feature, a change to data or interfaces, or an unclear request, the
  plan is posted in the thread for sign-off first.
- **Intent and ideation.** For open-ended requests the bot first interviews the requester, writes a
  short non-technical intent and has it signed off; the plan is then designed from the intent.
- **Mock-ups (sketch).** For changes to what users see, the factory posts one mock-up, or 2-4 numbered
  options, rendered as pictures in the thread. Mock-ups are always signed off, and the approved one is
  the design the implementer follows.
- **Sign-off gates.** At a gate the task is `waiting` and the requester is pinged. Anyone in the
  thread can answer. The pull request report names who approved what, with a link to their message.
- **Several tasks per thread.** A request can be split into tasks that build on each other (`after:
  [FAC-31]`). A later task is held until the earlier one is done. With several tasks waiting, a bare
  *go* is ambiguous, so the bot asks which one.
- **Unsupervised mode.** Asking for "unsupervised" or "autonomous" execution skips every sign-off
  (and ideation). The run may instead stop with a reason if it cannot proceed safely.

## How to exercise it

In the Slack thread of a task:

1. Request something new, for example a feature with a UI change. The bot posts the plan and/or
   mock-ups and waits.
2. **Approve:** click **Go** (only the requester's click counts), or mention the bot with *go*, or the
   option number for mock-ups.
3. **Revise:** mention the bot with what to change. A new round of the plan or mock-ups is posted.
4. **Reject:** click **Abandon** or mention the bot with *no-go*. The task is discarded.
5. **Several waiting tasks:** name the one you mean, for example *go FAC-31*.
6. **Redo from the plan:** mention the bot with "run FAC-12 again from the plan step". The plan,
   mock-ups and sign-offs are made again; the old ones are kept as `<slot>.previous.md`.
7. **Skip the gates:** say "unsupervised" in the request.

## Key files

- `src/steps/plan.ts` - writes the solution design and decides whether it needs sign-off.
- `src/steps/sketch.ts` - produces the mock-ups.
- `src/steps/ideation.ts` - the requester interview that produces the intent.
- `src/steps/sign-off.ts` - the gates: posts the artefact, waits, interprets the answer.
- `src/pipeline/buttons.ts` - handles the **Go** / **Abandon** button clicks without a model call.

## Acceptance criteria

- A task that needs sign-off does not build until the requester approves.
- A change request produces a new round; *no-go* discards the task.
- Unsupervised runs never wait for a person.

## Further reading

- [Route, plan, mock-ups and sign-off (spec 04.5)](../spec/04.5-route-plan-sketches-sign-off.md)
- [Several tasks in a thread (spec 04.6)](../spec/04.6-several-tasks-in-a-thread.md)
- README section "Plan, sketches and sign-off".
