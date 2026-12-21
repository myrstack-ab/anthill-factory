# Slack intake

## What it does

Slack intake turns a Slack thread into filed work. Someone mentions the bot in a project channel;
the factory reads the whole thread, decides what is being asked, files one or more tasks and
replies in the same thread. Reports stay where the team already talks, with no ticket to copy by
hand, and the thread's top-level message shows the task's progress through status reactions
(`:ant:` plus `:mailbox:`, `:wrench:`, `:question:`, `:mag:`, `:bug:`, `:x:`, `:white_check_mark:`).

A mention runs only the short thread pipeline (read the thread, route, extract, file), so the
task exists as soon as it is filed. Running tasks is left to the dispatcher, which queues them
and limits concurrency (`dispatch.concurrency-limit`, `dispatch.pending-limit`).

The bot acts only on a mention (or a matching `slack.triggers` rule) in a channel listed in
`factory.yml`. It connects out over Socket Mode, so no public URL is needed.

## Set it up

1. At <https://api.slack.com/apps> choose **Create New App → From a manifest**, pick the
   workspace and paste [slack-app-manifest.yml](../../slack-app-manifest.yml).
2. **Install App → Install to Workspace**; copy the Bot User OAuth Token (`xoxb-…`).
3. **Basic Information → App-Level Tokens**: generate one with scope `connections:write`
   (`xapp-…`).
4. Put both in a git-ignored `.env` next to `factory.yml`:

   ```
   SLACK_BOT_TOKEN=xoxb-…
   SLACK_APP_TOKEN=xapp-…
   ```

5. Invite the bot to the channel (`/invite @factory`).
6. Map the channel id (channel details, like `C0123ABCD`) to a project in `factory.yml`:

   ```yaml
   slack:
     channels:
       C0123ABCD: spark
   ```

Optional: `slack.triggers` rules run a workflow for a top-level message matching a regex,
without a mention; they need the `message.channels` / `message.groups` events, already in the
manifest. An app made from an older manifest must paste the current one under **App Manifest**
(scopes such as `files:write`, `files:read`, `reactions:read`, `users:read`, the
`reaction_added` event and interactivity) and reinstall.

## Use it

Start the listener from the directory holding `factory.yml` and `.env`:

```
npm run factory -- slack [--config <factory.yml>]
```

Then mention the bot in a listed channel, in a thread or on a message, for example
`@anthill the export button is broken, please fix`. A later mention in the same thread files only
new requests and restarts blocked or waiting tasks. On start and stop the bot posts an online or
offline notice in each project channel. Ctrl+C stops listening.

To try the same pipeline without Slack:
`npm run factory -- run --thread <file> --project <name> [--dry-run]`.

## Key files

- `src/channel/slack.ts`: the Slack channel: Socket Mode listener, mention and reaction events,
  replies, status reactions.
- `src/pipeline/thread.ts`: the thread pipeline that turns a mention into filed tasks.
- `slack-app-manifest.yml`: the app definition (scopes, events, Socket Mode, interactivity).

## Acceptance criteria

- A mention in a configured channel files a task and replies in that thread.
- A message in an unlisted channel, or without a mention or matching rule, is ignored.
- The top-level message carries `:ant:` and one status reaction that follows the task's state.
- A mention while a run is in progress is acknowledged and queued, not lost.

## Contract

Behaviour is specified in [03-trigger-and-slack.md](../spec/03-trigger-and-slack.md); setup
details are in the README's Slack setup and Running sections.
