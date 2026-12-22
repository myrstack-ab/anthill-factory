# GitHub App authentication

Part of the [Anthill Factory specification](FACTORY_SPEC.md).

The factory can authenticate to GitHub as a GitHub App. Its own network git commands (clone,
fetch, push) and its `gh` calls then act as the app, and its commits name the app's bot user.
Without the app configured, those commands use whatever git and `gh` authentication the machine
has.

## Configuration

Two environment variables, usually in the git-ignored `.env` beside `factory.yml`:

| Variable | Meaning |
|---|---|
| `GITHUB_APP_ID` | The app's numeric App ID (app settings → General). |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Path of the app's private key (`.pem`), resolved against the directory `.env` is loaded from (the factory checkout). |

Both set: the app is used. Neither set: machine authentication. Exactly one set, or a key file
that cannot be read, is a configuration error (exit code 2) naming the variable. The CLI reads
both variables once at start and removes them from its process environment, so commands and
agents it starts never see them.

The app needs the repository permissions Contents (read and write), Pull requests (read and
write), Issues (read and write, for the GitHub issues sync) and Metadata (read), plus Workflows (read and write) for changes under
`.github/workflows/`. It must be installed on the owner (organisation or user) of every project
repository, and of the factory's own checkout for `npm run watch`.

## Tokens

`src/git/github-app.ts` holds the app client:

1. **App JWT.** RS256-signed with the private key: `iat` now − 60 s, `exp` now + 9 min, `iss` the
   App ID. A fresh one is made for each request to an `/app` endpoint.
2. **Installations.** `GET /app/installations` (paginated) maps each installation's account
   login to its installation id. The list is read on first use, again whenever tokens are
   minted, and again (at most once a minute) when an owner is asked for that it does not hold.
3. **Installation tokens.** `POST /app/installations/{id}/access_tokens`, one per installation,
   covering all repositories the installation grants. A token is cached until 5 minutes before
   its `expires_at`. Concurrent requests for the same token share one request.
4. **Bot identity.** `GET /app` gives the app slug; `GET /users/<slug>[bot]` gives the bot user id.
   The commit identity is `<slug>[bot] <<id>+<slug>[bot]@users.noreply.github.com>`; read once.

A failed GitHub API request throws an error naming the endpoint, the HTTP status and the
response message.

## Where the token goes

The controller-only `github` tool (`src/agents/github-tool.ts`) also takes its token from
`githubEnv(owner)`: `GH_TOKEN` goes only into the child `gh` environment (never the argv), there is
no fallback to the host login (it refuses when no app is registered or the app is not installed on
the owner), and output is redacted of the token and of any `gh*_` token pattern.

A process-wide registration (`setGitHubApp`) holds the client; the CLI and the watch set it at
start when the app is configured. `githubEnv(owner?)` returns the environment additions for one
command, `{}` when no app is registered:

- For every installation account `<login>`, as `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
  `GIT_CONFIG_VALUE_<n>` entries:
  - `http.https://github.com/<login>/.extraheader` =
    `AUTHORIZATION: basic <base64("x-access-token:<token>")>`;
  - `url.https://github.com/<login>/.insteadOf` = `git@github.com:<login>/` and
    `ssh://git@github.com/<login>/`, so SSH remotes of that owner go over HTTPS with the token.

  Repositories of other owners keep the machine's authentication.
- With `owner` given and installed: `GH_TOKEN` = that installation's token.

Only these commands receive it:

| Command | Where |
|---|---|
| `git clone`, `git fetch origin --prune`, `git fetch origin <branches>` | `src/git/workspace.ts` (`ensureClone`, `fetchOrigin`, `fetchBranches`) |
| `git push -u origin <branch>` | `src/git/github.ts` (`pushBranch`) |
| `gh pr create`, `gh pr view`, `gh api` | `src/git/github.ts`, with the repository's owner |
| `gh pr review --approve`, `gh pr merge --squash` (PR review gate, FAC-32) | `src/git/github.ts` (`approvePullRequest`, `mergePullRequest`), with the repository's owner |
| `gh issue list`, `gh label create`, `gh issue edit`, `gh issue comment` | `src/git/issues.ts`, with the repository's owner |
| the watch's `git fetch` of its checkout | `src/watch/cli.ts`, via an `exec` wrapper adding the env to commands starting `git fetch` |

Project commands (install, build, lint, test), local git commands and agents never receive it.
The agent runner's environment filter also drops the `GITHUB_APP_*` variables, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*` and
`GIT_CONFIG_VALUE_*`. When minting fails, the command is not run: functions documented as never
throwing (`pushBranch`, `openPullRequest`) return exit code −1 with the error as output; the
others throw.

## Commit identity

`identityFlags(worktree)` in `src/git/workspace.ts` gives the `-c user.name=… -c user.email=…`
flags of every factory commit and merge (`commitAll`, `mergeBranch`, the `revision` flow): the
app's bot identity when an app is registered; otherwise none when git has `user.email`
configured, else `Anthill Factory <factory@localhost>`.

## Tests

`test/git/github-app.test.ts`, with an injected `fetch` and a generated RSA key: the JWT verifies
against the public key and carries the claims above; tokens are cached and refreshed near
expiry; concurrent calls mint once; `githubEnv` produces the entries above per owner and
`GH_TOKEN` for an installed owner only; reading the configuration covers both, neither, one and
an unreadable key.
