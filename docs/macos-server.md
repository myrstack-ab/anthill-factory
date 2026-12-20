# Running the factory on the Mac mini

How the factory runs on its always-on Mac mini, and how to restart, update and change it.
The factory itself is described in the [README](../README.md) and the [spec](../FACTORY_SPEC.md);
this page is only about the server.

## Accounts and access

| Account | Kind | Used for |
|---|---|---|
| the admin account | macOS admin | Machine settings, Homebrew, installing the service, sudo with its password |
| `factory` | standard, no admin | Runs the factory service; the account developers SSH into |

- Remote access is **Tailscale SSH only**: `ssh factory@<mini's Tailscale name>` from a device
  signed in to the tailnet. No password or key is asked for; the tailnet's access policy decides
  who may log in as which account (the mini carries the tag `tag:factory`).
- The macOS SSH server accepts keys only (`/etc/ssh/sshd_config.d/010-factory.conf`), and no keys
  are installed, so there is no password login over SSH.
- Never give out the admin password: it gives full control of the machine and of the admin
  account's logins.

## The service

The factory runs as the launchd daemon **`tech.myrstack.factory`**
([`deploy/macos/tech.myrstack.factory.plist`](../deploy/macos/tech.myrstack.factory.plist)):

- runs `npm run watch` in `/Users/factory/code/anthill-factory` as `factory`, through
  `/bin/zsh -lc` so `~/.zprofile` puts Homebrew's `node`, `npm`, `gh` and `claude` on `PATH`
- starts at boot without anyone logged in (`RunAtLoad`), and is restarted whenever it stops, at
  most every 10 s (`KeepAlive`, `ThrottleInterval`)
- on stop it gets SIGTERM, which drains the listener (README, *Watch*), and up to 5 minutes
  (`ExitTimeOut`) before it is killed
- logs to `/Library/Logs/factory/anthill.log` and `anthill.err.log`
- the web dashboard listens on `127.0.0.1:4280`: the mini only, not the tailnet

Only one watch may run per factory home. Do not also start `npm run watch` in tmux or a terminal.

FileVault is on: after a reboot or power cut the service starts only once someone has unlocked
the Mac at the login screen.

## Restarting and stopping (the `factory` account)

`factory` may run exactly these five commands with sudo, without a password
([`deploy/macos/factory-service.sudoers`](../deploy/macos/factory-service.sudoers)). Type them as
shown; any other sudo command asks for a password, which `factory` does not have.

```
sudo launchctl kickstart -k system/tech.myrstack.factory     # restart now (kills the run in flight)
sudo launchctl kill SIGTERM system/tech.myrstack.factory     # drain, then launchd starts it again
sudo launchctl bootout system/tech.myrstack.factory          # stop until started again or the next boot
sudo launchctl bootstrap system /Library/LaunchDaemons/tech.myrstack.factory.plist   # start again
sudo launchctl print system/tech.myrstack.factory            # status: state, pid, last exit code
```

Prefer `kill SIGTERM` over `kickstart -k` when a task may be running: it lets the run finish.

## Updating the factory's code

No sudo is needed. Merge to `main` on GitHub; within `watch.interval-minutes` the watch fetches
the new commit, verifies it (`npm ci`, `npm run typecheck`, `npm test`) and restarts the listener
and web server on it. A commit that fails verification is refused and the factory stays on the
old one (`data/watch/refused/<sha>.log`).

- A change to `src/watch/` itself only takes effect when the watch restarts: after it is
  deployed, run `sudo launchctl kill SIGTERM system/tech.myrstack.factory`.
- Keep `/Users/factory/code/anthill-factory` on `main`, clean and without local commits. The
  watch does nothing while the checkout is on another branch, has uncommitted changes, or has
  diverged (the log says e.g. `branch … has no upstream`). Develop in a separate clone.

## Changing the service itself (admin)

The command, working directory, timing and log paths are in the plist, which only an admin may
install: launchd runs it as root before switching to `factory`. To change it, edit
[`deploy/macos/tech.myrstack.factory.plist`](../deploy/macos/tech.myrstack.factory.plist) and,
in an admin's clone of this repository, run:

```
sudo bash deploy/macos/install.sh
```

It checks the plist (`UserName` must be `factory`), sets `.env` and `keys/*.pem` to mode 600,
creates the log files, reloads the service and prints its status and the last log lines. It
refuses to run while a `npm run watch` started by hand is running.

The sudo rule is installed once, by an admin:

```
sudo install -o root -g wheel -m 440 deploy/macos/factory-service.sudoers /etc/sudoers.d/factory-service
sudo visudo -c
```

## Secrets and logins (all in the `factory` account)

| What | Where | Notes |
|---|---|---|
| Slack tokens, GitHub App id | `~/code/anthill-factory/.env` | mode 600; the factory loads it itself |
| GitHub App private key | `~/code/anthill-factory/keys/*.pem` | mode 600 |
| Claude login | `~/.claude/.credentials.json` | mode 600; `claude` login of `factory` |
| Remote MCP logins (Paper) | `~/.claude/.credentials.json` | see below |

`factory` has never logged in at the screen, so it has no login keychain, and a keychain would be
locked for a launchd service anyway. Claude Code then keeps its logins in
`~/.claude/.credentials.json`.

**Signing in to a remote MCP server** (`mcp` in `factory.yml`, spec §9.1), for example Paper,
once per server, as `factory` in a terminal on the mini (an admin can switch with
`sudo -u factory -i`):

```
claude mcp add --transport http paper https://mcp.paper.design --scope user
claude        # then /mcp → paper → Authenticate, and sign in in the browser
```

When macOS says "A keychain cannot be found to store …", click **Cancel**: the login is then
saved to `~/.claude/.credentials.json`, where the service can read it. Repeat the sign-in when
the server's tools stop working (a revoked login or changed password). Use a shared team account
for the service, not a personal one: every Slack user's tasks act through it.

## Tools and packages

Installed with Homebrew (native Apple Silicon, `/opt/homebrew`): `node`, `npm`, `python3`, `uv`,
`gh`, `git`, `tmux`, `jq`, `colima`, `docker`, `docker-compose`, `docker-buildx`, and the Paper
desktop app. `claude` is installed per account (`~/.local/bin/claude`). Homebrew belongs to the
admin account: ask an admin for new system packages. Anything that installs into the home
folder (`npm` with `prefix ~/.npm-global`, `uv`, `pip --user`) `factory` can do itself.

## Machine settings

Set once by an admin: never sleeps (display off after 10 minutes, which does not matter), restarts
after a power cut, wakes on network, restarts after a freeze, never logs users out for
inactivity, and does not install macOS updates on its own (they would reboot into the FileVault
unlock screen). Install macOS updates by hand when someone can unlock the Mac afterwards.

## Troubleshooting

| Symptom | Check |
|---|---|
| Factory silent in Slack | `sudo launchctl print system/tech.myrstack.factory` (state, last exit code); `tail -n 50 /Library/Logs/factory/anthill.log /Library/Logs/factory/anthill.err.log` |
| A merge does not deploy | the log: refused verification (`data/watch/refused/`), or the checkout is not clean on `main` |
| sudo asks `factory` for a password | the command differs from the five above, or the rule is missing: `sudo -n launchctl print system/tech.myrstack.factory` |
| A remote MCP server's tools are missing | sign in again as `factory` (above); a call without a login runs without the server's tools |
| Nothing runs after a power cut | the Mac waits at the FileVault unlock screen |
