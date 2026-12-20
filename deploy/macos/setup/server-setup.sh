#!/bin/bash
# Mac mini -> always-on factory server. Run once with: sudo bash deploy/macos/setup/server-setup.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
USER_NAME="${SUDO_USER:?run via sudo from your user account}"

echo "==> Power: never sleep, wake on network, restart after power loss"
pmset -a sleep 0 disksleep 0 displaysleep 10 womp 1 autorestart 1 powernap 0 tcpkeepalive 1
pmset -g | egrep 'sleep|womp|autorestart'

echo "==> Remote Login (SSH)"
systemsetup -f -setremotelogin on 2>/dev/null || launchctl load -w /System/Library/LaunchDaemons/ssh.plist
systemsetup -getremotelogin 2>/dev/null || true

echo "==> Application firewall on (stealth mode); allow tailscaled"
FW=/usr/libexec/ApplicationFirewall/socketfilterfw
$FW --setglobalstate on
$FW --setstealthmode on
$FW --add /opt/homebrew/opt/tailscale/bin/tailscaled >/dev/null || true
$FW --unblockapp /opt/homebrew/opt/tailscale/bin/tailscaled >/dev/null || true

echo "==> Tailscale daemon as a boot service"
arch -arm64 /opt/homebrew/bin/brew services start tailscale

echo "==> Done. Next (as $USER_NAME, no sudo): tailscale up"
