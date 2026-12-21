#!/bin/bash
# Keep the Mac mini awake and logged in; no surprise restarts.
#   sudo bash deploy/macos/setup/stay-awake.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }

echo "==> Never sleep (display may turn off; that doesn't affect anything running)"
pmset -a sleep 0 disksleep 0 standby 0 powernap 0 displaysleep 10 autorestart 1 womp 1

echo "==> Never log users out for inactivity"
defaults write /Library/Preferences/.GlobalPreferences com.apple.autologout.AutoLogOutDelay -int 0

echo "==> No automatic macOS updates (they restart the Mac and log everyone out)"
defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates -bool false
# Keep downloading updates and the small background security data files (no restart).
defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticDownload -bool true
defaults write /Library/Preferences/com.apple.SoftwareUpdate ConfigDataInstall -bool true
defaults write /Library/Preferences/com.apple.SoftwareUpdate CriticalUpdateInstall -bool true

echo "==> Restart automatically if the system freezes"
systemsetup -setrestartfreeze on 2>/dev/null || true

echo "==> Result"
pmset -g | egrep -w 'sleep|disksleep|standby|powernap|displaysleep|autorestart|womp'
defaults read /Library/Preferences/.GlobalPreferences com.apple.autologout.AutoLogOutDelay
defaults read /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates
systemsetup -getrestartfreeze 2>/dev/null || true
echo "Done."
