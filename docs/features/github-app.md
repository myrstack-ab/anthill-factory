# GitHub App

The factory can act on GitHub as a GitHub App instead of as a person. It clones, fetches, pushes and
opens pull requests as the app, and its commits name the app's bot user (`<app-slug>[bot]`). No
personal credentials need to live on the machine, and pull requests are clearly attributable to the
factory. Without the app configured, the factory uses whatever git and GitHub CLI authentication the
machine already has.

Design decisions and rationale: [docs/specs/github-app.md](../specs/github-app.md).

## How to use it

1. In the app's settings, grant the repository permissions **Contents** (read and write),
   **Pull requests** (read and write), **Issues** (read and write, for the GitHub issues sync) and
   **Metadata** (read). Add **Workflows** (read and write) if tasks may change `.github/workflows/`.
2. Install the app on the owner (organisation or user) of every project repository, and of the
   factory's own checkout if you run `npm run watch`.
3. Generate a private key (**General → Private keys**) and keep the `.pem` outside the repository.
4. Add to the git-ignored `.env` beside `factory.yml`:

   ```
   GITHUB_APP_ID=123456
   GITHUB_APP_PRIVATE_KEY_PATH=/path/to/app.private-key.pem
   ```

   A relative key path is resolved against the directory `.env` is loaded from.

On start the factory logs `GitHub access as the GitHub App`. Then run a task and check that the
pull request is opened by the app and its commits are authored by `<app-slug>[bot]`.

## What it does

- Mints short-lived installation tokens itself and caches them until shortly before expiry.
- Passes a token only to the factory's own network git commands (clone, fetch, push) and its
  GitHub CLI calls (pull requests, issues). Project commands (install, build, test) and agents never
  receive it, and the credentials are removed from the CLI's process environment at start.
- Rewrites SSH remotes (`git@github.com:<owner>/…`) of an owner the app is installed on to HTTPS
  with the token. Repositories of other owners keep the machine's authentication.
- Uses the bot identity for every factory commit and merge.

## Key files

- `src/git/github-app.ts`: the app client (JWT, installations, token cache, bot identity) and the
  `githubEnv` environment additions.
- `src/git/github.ts`: push and pull request commands run with the token.
- `src/git/issues.ts`, `src/git/workspace.ts`, `src/watch/cli.ts`: other callers that receive it;
  `workspace.ts` also chooses the commit identity.
- `src/cli.ts`: reads the configuration at start.
- Tests: `test/git/github-app.test.ts` (injected `fetch`, generated RSA key).

## Acceptance criteria

- With both variables set, clone, fetch, push and PR creation authenticate as the app and commits
  carry the bot identity.
- With neither set, the machine's authentication is used unchanged.
- With only one set, or an unreadable key file, the CLI exits with code 2 naming the variable.
- Project commands and agents never see the app's credentials or tokens.
