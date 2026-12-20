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
launchctl bootout system/$LABEL 2>/dev/null && echo "stopped previous version" || true
install -o root -g wheel -m 644 "$SRC" "$DEST"
launchctl enable system/$LABEL
launchctl bootstrap system "$DEST"

echo "==> Sudo rule for factory"
cat /etc/sudoers.d/factory-service 2>/dev/null || echo "missing: see docs/macos-server.md"

echo "==> Status"
sleep 8
launchctl print system/$LABEL | egrep -m4 'state =|pid =|last exit code|username'
echo "--- log"; tail -n 20 "$LOGS/anthill.log"
echo "--- errors"; tail -n 20 "$LOGS/anthill.err.log"
