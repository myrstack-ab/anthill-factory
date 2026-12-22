# GitHub App authentication: decisions

Part of the [Anthill Factory specification](../../FACTORY_SPEC.md). Usage is in
[docs/features/github-app.md](../features/github-app.md).

## Configuration and fallback

- `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` both set: the app is used. Neither set: machine
  authentication. Exactly one set, or an unreadable key: configuration error, exit code 2, naming
  the variable.
- The CLI reads both once at start and removes them from its process environment, so spawned
  commands and agents never see them. The agent runner's environment filter also drops
  `GITHUB_APP_*`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*` and `GIT_CONFIG_VALUE_*`.

## Tokens

- App JWT: RS256, `iat` now − 60 s (clock skew), `exp` now + 9 min (limit is 10), `iss` the App ID;
  made fresh per `/app` request.
- Installations are mapped by account login; the list is refreshed when tokens are minted and, at
  most once a minute, when an unknown owner is requested.
- One installation token per installation, covering all its repositories; cached until 5 minutes
  before `expires_at`; concurrent requests share one mint.
- A failed API request throws an error naming the endpoint, HTTP status and response message.

## Where the token goes

- `githubEnv(owner?)` returns environment additions per command, `{}` when no app is registered.
  For every installation account it sets a per-owner `http.<url>.extraheader` (basic auth with
  `x-access-token`) and `url.<url>.insteadOf` rewrites for the SSH forms, via `GIT_CONFIG_*`
  entries; with an installed `owner` it also sets `GH_TOKEN`. Scoping by owner leaves other
  owners' repositories on machine authentication.
- Only clone/fetch/push (`src/git/workspace.ts`, `src/git/github.ts`, the watch's `git fetch` in
  `src/watch/cli.ts`) and GitHub CLI calls (`src/git/github.ts`, `src/git/issues.ts`) receive it.
  Project commands, local git commands and agents never do.
- When minting fails the command is not run: functions documented as never throwing (`pushBranch`,
  `openPullRequest`) return exit code −1 with the error as output; the others throw.
- The controller-only `github` tool (`src/agents/github-tool.ts`) also takes its token from
  `githubEnv(owner)`: the token goes only into the child process environment (never argv), there is
  no fallback to the host login (it refuses when no app is registered or installed on the owner),
  and output is redacted of the token and any `gh*_` token pattern.
- The PR review gate's approve and squash-merge calls (`approvePullRequest`, `mergePullRequest` in
  `src/git/github.ts`) receive the token too.

## Commit identity

- Bot identity: `<slug>[bot] <<id>+<slug>[bot]@users.noreply.github.com>`, from `GET /app` (slug) and
  `GET /users/<slug>[bot]` (id); read once. The noreply form with the id makes GitHub attribute
  commits to the app.
- `identityFlags(worktree)` in `src/git/workspace.ts` applies to every factory commit and merge:
  the bot identity when an app is registered; otherwise none when git has `user.email`, else
  `Anthill Factory <factory@localhost>`.
