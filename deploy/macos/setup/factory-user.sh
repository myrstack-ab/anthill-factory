#!/bin/bash
# Create the standard (non-admin) "factory" macOS account that runs the factory and that developers SSH into.
#   sudo bash deploy/macos/setup/factory-user.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
U=factory

if id "$U" >/dev/null 2>&1; then
  echo "==> Account $U already exists"
else
  echo "==> Creating account $U (you'll be asked to choose its password)"
  sysadminctl -addUser "$U" -fullName "Factory" -shell /bin/zsh -password -
  createhomedir -c -u "$U" >/dev/null
fi
H=$(dscl . -read /Users/$U NFSHomeDirectory | awk '{print $2}')

echo "==> Shell setup: native Homebrew tools + ~/.local/bin on PATH"
cat > "$H/.zprofile" <<'EOF'
eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$HOME/.local/bin:$PATH"
EOF
chown "$U":staff "$H/.zprofile"

echo "==> Installing Claude Code for $U (official installer, runs as $U)"
sudo -u "$U" -H arch -arm64 /bin/bash -c 'cd ~ && curl -fsSL https://claude.ai/install.sh | bash' | tail -3

echo "==> Result"
id "$U"
dseditgroup -o checkmember -m "$U" admin || true
sudo -u "$U" -H /bin/zsh -lc 'which node gh git claude; claude --version'
