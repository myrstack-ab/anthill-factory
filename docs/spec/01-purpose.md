Part of the [Anthill Factory specification](../../FACTORY_SPEC.md).

## 1. Purpose

The factory turns product feedback posted in Slack into pull requests against
an existing codebase (a **project**). A person mentions the bot in a Slack
thread; the factory reads that thread, files a task for each change request it
finds, decides per task whether it can be implemented without a human,
implements the ones that can, verifies the result, opens a pull request, and
posts the link in the thread.

The factory handles small, self-contained changes. It never merges a pull
request, except one the deterministic auto-merge gate allows (§16): otherwise a human review of the PR is
the final gate.

The factory is project-agnostic. Everything specific to a codebase (its
repository, stack, build and test commands, limits) lives in one project
config file (§8).
