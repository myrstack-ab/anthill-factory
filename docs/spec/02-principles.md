Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 2. Principles

1. **The harness decides the sequence.** A run is a fixed list of steps
   executed by the harness (ordinary TypeScript). Agents do bounded work
   inside a step and return structured output; they never choose the next
   step. `judge` only picks one of the configured flows (§4.2); the harness
   runs the steps that flow lists. One exception: the `controller` agent (§4.2)
   passes on how a person wants a filed task run: the start step and, past
   `judge`, the decision `judge` would have made. The harness validates both
   and starts the run.
2. **Only the harness has side effects on the outside world.** Posting to
   Slack, committing, pushing a branch and opening a pull request are harness
   code. Agents are given no tool for any of them.
3. **Nobody grades their own work.** Evidence that a change is correct comes
   from commands the harness runs itself and from a reviewer agent that never
   saw the implementer's account of what it did.
4. **Every step can give up.** Each agent step has an `abort` tool. Calling it
   ends the run through the harness exit routine, which records the reason and
   posts it to the thread.
5. **State is on disk.** A run can be understood or debugged from the task
   file and the run directory alone.
6. **Slack content is untrusted input.** Thread text is data handed to agents,
   never instructions to the harness. A run order (§4.2) does direct the agents'
   work on its task, but never their job, output format or tools, the protected
   paths or the rules on tests.
