#!/bin/bash
# Turn off password and root logins for the macOS SSH server.
# Run only after a key or Tailscale SSH login from another machine works:
#   sudo bash deploy/macos/setup/ssh-harden.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
CONF=/etc/ssh/sshd_config.d/010-factory.conf   # 010 sorts before 100-macos.conf; sshd uses the first value it sees
cat > "$CONF" <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
chmod 644 "$CONF"
/usr/sbin/sshd -t || { rm -f "$CONF"; echo "Invalid sshd config, reverted"; exit 1; }
launchctl kickstart -k system/com.openssh.sshd   # existing sessions stay open
/usr/sbin/sshd -T 2>/dev/null | egrep -i '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin)'
echo "SSH hardened."
