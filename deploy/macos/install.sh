#!/bin/bash
# Install or update the launchd service tech.myrstack.factory: anthill-factory (`npm run watch`)
# at boot, as the factory user. Run as an admin after editing the plist next to this script:
#   sudo bash deploy/macos/install.sh
# See docs/macos-server.md.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
LABEL=tech.myrstack.factory
SRC="$(cd "$(dirname "$0")" && pwd)/$LABEL.plist"
DEST=/Library/LaunchDaemons/$LABEL.plist
LOGS=/Library/Logs/factory

# The watch allows one instance; a copy started by hand must be stopped first.
if ! launchctl print system/$LABEL 2>/dev/null | grep -q 'state = running' &&
   pgrep -u factory -f 'src/watch/cli.ts' >/dev/null; then
  echo "npm run watch is already running outside launchd (e.g. in tmux). Stop it (Ctrl+C), then rerun."
  exit 1
fi

plutil -lint "$SRC"
[ "$(plutil -extract UserName raw "$SRC")" = factory ] || { echo "UserName must be factory"; exit 1; }
[ "$(plutil -extract Label raw "$SRC")" = "$LABEL" ] || { echo "Label must be $LABEL"; exit 1; }

echo "==> Secrets readable only by factory"
APPDIR=/Users/factory/code/factory/production
for f in "$APPDIR/.env" "$APPDIR"/keys/*.pem; do
  [ -f "$f" ] && [ ! -L "$f" ] && chmod 600 "$f" && ls -l "$f"
done

echo "==> Logs in $LOGS"
install -d -o root -g wheel -m 755 "$LOGS"
for f in "$LOGS/anthill.log" "$LOGS/anthill.err.log"; do
  [ -L "$f" ] && rm -f "$f"
  touch "$f"; chown factory:staff "$f"; chmod 640 "$f"
done

echo "==> Service"
loaded() { launchctl print system/$LABEL >/dev/null 2>&1; }
if loaded; then
  # bootout returns before launchd has finished: the watch drains (ExitTimeOut, up to 5 min) and
  # bootstrapping before the old instance is gone fails with "5: Input/output error".
  echo "stopping the running service (the run in flight finishes; up to 5 min)"
  launchctl bootout system/$LABEL 2>/dev/null || true
  for _ in $(seq 1 165); do loaded || break; sleep 2; done
  if loaded; then
    echo "still loaded after 330 s; nothing changed. Check: launchctl print system/$LABEL"
    exit 1
  fi
  echo "stopped previous version"
fi
install -o root -g wheel -m 644 "$SRC" "$DEST"
launchctl enable system/$LABEL
for attempt in 1 2 3 4 5; do
  launchctl bootstrap system "$DEST" && break
  if [ "$attempt" = 5 ]; then
    echo "THE FACTORY IS NOT RUNNING. Start it with: sudo launchctl bootstrap system $DEST"
    exit 1
  fi
  echo "bootstrap failed, retrying in 3 s ($attempt/5)"
  sleep 3
done
echo "started"

echo "==> Sudo rule for factory"
cat /etc/sudoers.d/factory-service 2>/dev/null || echo "missing: see docs/macos-server.md"

echo "==> Status"
sleep 8
launchctl print system/$LABEL | egrep -m4 'state =|pid =|last exit code|username'
echo "--- log"; tail -n 20 "$LOGS/anthill.log"
echo "--- errors"; tail -n 20 "$LOGS/anthill.err.log"
