---
name: onboard-project
description: Onboard a new project (a GitHub repository) into the factory so Slack threads in its channel turn into pull requests against it. Use when asked to add, onboard or set up a project or repo for the factory, or to bind a Slack channel to one.
---

# Onboard a project

The keys, their meaning and the Slack channel steps live in [README.md](../../../README.md) —
sections **Adding a project**, **Slack setup** (steps 5–6) and **Where to run it**. Read them
there; this skill is only the procedure for filling them in from the target repo.

1. **Read the repo, don't guess.** Shallow-clone it to the scratchpad and read its README,
   agent docs (`AGENTS.md`, `CLAUDE.md`), manifest (`package.json`, `go.mod`, …) and CI config.
   Take `base` from the default branch (`gh repo view <owner/name> --json defaultBranchRef`).
2. **Pick the commands the repo itself documents** for install, typecheck/build, lint and test.
   A placeholder script (e.g. `npm test` that exits 1) is not the test command; find the real one.
   Note toolchains the commands need beyond the project's language (Go, Playwright, …).
3. **Prove the baseline passes** where the factory runs (README **Where to run it**): run install,
   build, lint and test in a clean clone on that host. The factory refuses a project whose tests
   fail before any change. Failures that appear only on another OS are not a blocker; failures
   on the factory host are — report them instead of onboarding.
4. **Write `projects/<name>.yml`**, using an existing file in `projects/` as the template.
   `stack` is a short pointer: name the runtime and frameworks and point at the repo's own docs;
   don't restate them. `protected` covers CI, env files, and deploy or secret scripts.
5. **Bind the channel** in `factory.yml` `slack.channels` (skip if already bound) and confirm the
   bot is invited to it.
6. **Validate** by starting the factory (`npm run factory -- slack`); an invalid config stops it
   and names the key. Then mention the bot in the channel with a small request.
