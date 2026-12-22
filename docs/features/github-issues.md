# GitHub issue import

Turn a GitHub issue into a factory task without retyping it in Slack.

## What it does and why

Teams already file work as GitHub issues. With the `github-issues` block on a project, the factory picks up
issues marked as ready and treats each one like a Slack task: it opens a thread in the project's Slack channel,
the judge routes the task (one-shot, solution, …), and updates and go/no-go requests appear in that thread.
The issue gets a `SUBMITTED_TO_FACTORY` label and a comment saying what happens next, so nobody imports it twice.

Once imported, the factory's task is the master: later edits to the issue are not honored.

## How to use it

1. **Config.** Add the block to the project file:

   ```yaml
   github-issues:
     enabled: true
     label: READY          # default READY
     interval-minutes: 5   # default 5
   ```

2. **Auto-import label.** `factory slack` polls (GitHub has no websocket for issues) and imports every open
   issue that carries the label and not yet `SUBMITTED_TO_FACTORY`. Put the label on an issue to submit it.
3. **On demand.** Tell the controller "import issue #12". It imports that issue now and bypasses the label
   check. Issues that are already tasks, already labelled `SUBMITTED_TO_FACTORY`, or closed are skipped.
4. **Re-import.** Remove `SUBMITTED_TO_FACTORY` from the issue.

The host's GitHub CLI login needs rights to create labels and to edit and comment on issues.

## Key files

- `src/intake/github-issues.ts`: the poller and the import into a task and Slack thread.
- `src/git/issues.ts`: the GitHub side (listing issues, labels, comments) through the GitHub CLI.

## Acceptance criteria

- A labelled open issue becomes one task and one Slack thread, and is marked `SUBMITTED_TO_FACTORY`.
- "import issue #12" imports an unlabelled issue, but never one that is closed or already imported.
- With no `github-issues` block, nothing is polled.

## See also

- [Trigger and Slack, GitHub issues trigger](../spec/03-trigger-and-slack.md)
- [Configuration](../spec/08-configuration.md)
