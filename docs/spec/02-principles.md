Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 2. Principles

1. **The harness decides the sequence.** A run is a fixed list of steps
   executed by the harness (ordinary TypeScript). Agents do bounded work
   inside a step and return structured output; they never choose the next
   step. `judge` only picks one of the configured flows (§4.2); the harness
   runs the steps that flow lists. One exception: the `controller` agent (§4.2),
   the single entry point of every mention, records what the factory is to do: the tasks to
   file, how a person wants a filed task run (the start step and, past
   `judge`, the decision `judge` would have made) and the one follow-on workflow of the mention. It
   does no work itself. The harness validates what it records, applies it and starts the runs through
   the work queue.
2. **Only the harness has side effects on the outside world.** Posting to
   Slack, committing, pushing a branch and opening a pull request are harness
   code. Agents are given no tool for any of them.
3. **Nobody grades their own work.** Evidence that a change is correct comes
   from commands the harness runs itself and from a reviewer agent that never
   saw the implementer's account of what it did.
4. **Every step can give up, through the controller.** An agent of a task run
   (a worker) has an `escalate` tool instead of `abort`. It sends the controller
   a message and waits; only the controller ends the run (`abort`), through the
   harness exit routine, which records the reason and posts it to the thread
   (§4.9). The agents of the thread pipeline (`extract`, `controller`, `session`,
   `debug`, `overseer`) keep `abort`.
5. **State is on disk.** A run can be understood or debugged from the task
   file and the run directory alone.
6. **Slack content is untrusted input.** Thread text is data handed to agents,
   never instructions to the harness. A run order (§4.2) does direct the agents'
   work on its task, but never their job, output format or tools, the protected
   paths or the rules on tests.
