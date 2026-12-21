# Running the factory on the Mac mini

How the factory runs on its always-on Mac mini, and how to restart, update and change it.
The factory itself is described in the [README](../README.md) and the [spec](../FACTORY_SPEC.md);
this page is only about the server.

## Try it out (as `factory`)

A first session for a developer with Tailscale access. Every step is harmless to the running
factory except 5, which restarts it after the run in flight.

1. Log in: `ssh factory@<mini's Tailscale name>` (no password; from Windows, PowerShell's `ssh`
   works). You land in `/Users/factory`.
2. Status: `sudo launchctl print system/tech.myrstack.factory | grep -E 'state|pid|last exit'`.
   It must not ask for a password; expect `state = running`. If it asks, see *Troubleshooting*.
3. Logs: `tail -n 30 /Library/Logs/factory/anthill.log` — the last lines end with
   `watch: listener ready` after a (re)start.
4. Dashboard: `curl -s http://127.0.0.1:4280/api/v1/overview | head -c 400` (or open
   `http://127.0.0.1:4280/` through an SSH tunnel: `ssh -L 4280:127.0.0.1:4280 factory@…`).
5. Graceful restart: `sudo launchctl kill SIGTERM system/tech.myrstack.factory`, then watch
   `tail -f /Library/Logs/factory/anthill.log` until `listener ready` (Ctrl+C ends `tail`).
6. Remote MCP servers: `cd ~/code/factory/production && node deploy/macos/check-mcp.mjs` prints
   each server of `factory.yml` `mcp` as the agent calls see it, e.g.
   `paper: connected, 49 tools`; it calls no model.
7. In Slack, mention the factory in a project channel with a small design request; the `sketch`
   step has Paper's tools.
8. Deploy: merge a pull request to `main` and watch the log show `verifying`, `verified` and
   `updated <old> → <new>` within a minute or two.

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

- runs `npm run watch` in `/Users/factory/code/factory/production` as `factory`, through
  `/bin/zsh -lc` so `~/.zprofile` puts Homebrew's `node`, `npm`, `gh` and `claude` on `PATH`
- starts at boot without anyone logged in (`RunAtLoad`), and is restarted whenever it stops, at
  most every 10 s (`KeepAlive`, `ThrottleInterval`)
- on stop it gets SIGTERM, which drains the listener (README, *Watch*), and up to 5 minutes
  (`ExitTimeOut`) before it is killed
- logs to `/Library/Logs/factory/anthill.log` and `anthill.err.log`
- the web dashboard listens on `127.0.0.1:4280`: the mini only, not the tailnet

Only one watch may run per factory home. Do not also start `npm run watch` in tmux or a terminal.

### Checkouts

`~/code/factory/` holds two clones of this repository:

| Path | What it is |
|---|---|
| `~/code/factory/production` | What the service runs. Holds the factory home (`data/`), `.env` and `keys/`, all gitignored and only here. Kept on `main` by the watch; do not edit. |
| `~/code/factory/development` | Where developers work, branch and open pull requests. No `data/`, `.env` or `keys/`. |

Never move or rename `production` while the service runs. Every process keeps the path it
started with. If that path stops existing, the watch cannot run `git` and logs
`git cannot run in the checkout` every cycle (and posts a *not updating* alert to Slack), and the
listener logs `spawn /bin/sh ENOENT`. To move it, stop the service (`bootout`), move it, point
`WorkingDirectory` in the plist and `APPDIR` in `install.sh` at the new path, then run
`install.sh` as an admin. Old run logs under `data/runs/` keep the paths they were written with;
nothing reads them back.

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
- Keep `~/code/factory/production` on `main`, clean and without local commits. The watch does
  nothing while the checkout is on another branch, has uncommitted changes, or has diverged (the
  log says e.g. `branch … has no upstream` or `is ahead of or diverged from`). Develop in
  `~/code/factory/development`.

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
| Slack tokens, GitHub App id | `~/code/factory/production/.env` | mode 600; the factory loads it itself |
| GitHub App private key | `~/code/factory/production/keys/*.pem` | mode 600 |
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
| Log repeats `git cannot run in the checkout` | the service's working directory no longer exists (checkout moved; see *Checkouts*): reinstall the plist with the new path |
| Slack says `factory watch: not updating — …` | the checkout is stuck (local commits, uncommitted changes, wrong branch, fetch failing); the message says what to fix. `updating again` follows once it is fixed |
| sudo asks `factory` for a password | the command differs from the five above, or the rule is missing: `sudo -n launchctl print system/tech.myrstack.factory` |
| A remote MCP server's tools are missing | sign in again as `factory` (above); a call without a login runs without the server's tools |
| Nothing runs after a power cut | the Mac waits at the FileVault unlock screen |
| `install.sh` ends with `THE FACTORY IS NOT RUNNING` | start it: `sudo launchctl bootstrap system /Library/LaunchDaemons/tech.myrstack.factory.plist` (`factory` may run this too) |

## Setting up a Mac from scratch (admin)

What was done on the current mini, in order. The scripts are in
[`deploy/macos/setup/`](../deploy/macos/setup/); read each before running it.

1. **Toolchain** (as the admin, no sudo): native Homebrew in `/opt/homebrew`, then
   `brew install node gh tailscale jq git tmux python uv colima docker docker-compose docker-buildx`
   and `brew install --cask paper-design`. Put `eval "$(/opt/homebrew/bin/brew shellenv)"` in
   `~/.zprofile`.
2. **Server settings**: `sudo bash deploy/macos/setup/server-setup.sh` — never sleep, restart after
   power loss, wake on network, SSH on, application firewall with stealth mode, `tailscaled` as a
   boot service. Then `tailscale up` and sign in; `tailscale set --ssh` turns on Tailscale SSH.
3. **No surprise restarts or logouts**: `sudo bash deploy/macos/setup/stay-awake.sh` — no
   inactivity logout, no automatic macOS update installs, restart after a freeze.
4. **The `factory` account**: `sudo bash deploy/macos/setup/factory-user.sh` — standard account,
   Homebrew on its `PATH`, Claude Code installed for it.
5. **Tailscale access policy** (admin console → Access controls, or the API): tag the mini
   `tag:factory`, disable its key expiry, and add SSH rules, e.g.

   ```json
   "tagOwners": { "tag:factory": ["<admin's login>"] },
   "ssh": [
     { "action": "check",  "src": ["<admin's login>"], "dst": ["tag:factory"], "users": ["<admin account>", "factory"] },
     { "action": "accept", "src": ["<developer's login>"], "dst": ["tag:factory"], "users": ["factory"] }
   ],
   "sshTests": [
     { "src": "<developer's login>", "dst": ["tag:factory"], "accept": ["factory"], "deny": ["<admin account>", "root"] }
   ]
   ```

   The tests run on every save, so a later edit cannot quietly open the admin account.
6. **SSH lock-down**, once Tailscale SSH works from another device:
   `sudo bash deploy/macos/setup/ssh-harden.sh` — the macOS SSH server accepts keys only and no
   root login.
7. **The factory checkouts and logins**, as `factory`: clone this repository to
   `~/code/factory/production` and again to `~/code/factory/development`; in `production`,
   `npm ci` and write `.env` and `keys/` (README, *Slack setup* and *GitHub App*); then the
   `claude` login and the remote MCP sign-ins (above).
8. **The service**: `sudo install -o root -g wheel -m 440 deploy/macos/factory-service.sudoers /etc/sudoers.d/factory-service`,
   then `sudo bash deploy/macos/install.sh`.
9. **Check**: the *Try it out* list above, and once a reboot: unlock the Mac and confirm the log
   shows a fresh start without anyone logged in.

Left as is on purpose: FileVault stays on (after a power cut someone must unlock the Mac), and the
tailnet's default grant still lets every device reach every port of the mini — fine while the
only listening service is SSH and the dashboard is bound to `127.0.0.1`.

