# PR watch

Keep the factory's own pull requests moving after they are opened.

## What it does and why

A pull request often needs a second round: the base branch moved and it conflicts, checks fail, or a reviewer
leaves comments. Instead of a person re-prompting, the factory follows up itself:

- **Merge conflict or failing checks:** the watcher starts a revision run from `pr-checkout` that fixes the
  branch and pushes to the same pull request.
- **Review comments:** the same revision flow reads the comments and addresses them.
- **Green:** a note is posted in the task's Slack thread (no run).

- **Merged:** the task in `validation` whose own pull request was merged is set to `done` at the next poll,
  with a task-log line and a note in the thread (FAC-50).

Only pull requests the factory opened for its own Slack tasks are watched; all others are ignored. Each trigger
runs at most `max-invocations` times per pull request and never twice for the same head commit.

## How to use it

1. **Automatic.** Add a `pr-watch` block to the project file:

   ```yaml
   pr-watch:
     interval-minutes: 5      # default 5
     max-invocations: 3       # default 3
     conflict:      { enabled: true }
     checks-failed: { enabled: true, instructions: "Run npm test locally first." }
     green:         { enabled: true }
   ```

   The task must be in `validation` with no live run. Absent block means off.
2. **By request.** In the task's Slack thread, say "address the comments on the FAC-21 PR". The task goes
   through the revision workflow with your request (and the review comments) as its guidance.

## Key files

- `src/pr-watch/watcher.ts`: lists open pull requests, classifies them, and starts a run or posts a note.
- `src/steps/revision.ts`: the revision step that checks out the pull request branch and applies the changes.

## Acceptance criteria

- A conflicting pull request of a task in `validation` gets a revision run pushed to the same branch.
- The same trigger on the same head commit does not start twice, and stops after `max-invocations`.
- Pull requests not opened by the factory are never touched.

## See also

- [PR watching spec](../spec/15-pr-watch.md)
- [Pipelines](../spec/04.2-pipelines.md)
