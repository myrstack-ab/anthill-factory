#!/usr/bin/env bash
# Control the production factory's launchd service (tech.myrstack.factory) on the Mac mini.
# Run it as the `factory` account: the sudo commands below are exactly the ones
# deploy/macos/factory-service.sudoers allows without a password, so type no others.
# See docs/macos-server.md.
set -uo pipefail

LABEL="tech.myrstack.factory"
TARGET="system/$LABEL"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
LOG="/Library/Logs/factory/anthill.log"
ERR_LOG="/Library/Logs/factory/anthill.err.log"
LAUNCHCTL="/bin/launchctl"   # must match the path in the sudoers file
READY_PATTERN="listener ready"
READY_TIMEOUT=420            # seconds: up to 5 min drain + startup

prog="$(basename "$0")"

usage() {
  cat <<EOF
Usage: $prog <command> [args]

  restart          Graceful restart: the run in progress finishes (up to 5 min), then launchd
                   starts the factory again on the code on disk. Follows the log until ready.
  restart-now      Restart immediately. Kills the run in progress.
  stop | disable   Stop the service and keep it stopped (no automatic restart) until
                   '$prog start' or the next reboot of the Mac.
  start | enable   Start a stopped service again.
  status           Is it running? State, pid and last exit code.
  logs [N]         Last N lines (default 50) of the main and error logs.
  follow           Follow the main log live (Ctrl+C stops following, not the factory).
  help             This text.
EOF
}

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

is_loaded() { sudo -n "$LAUNCHCTL" print "$TARGET" >/dev/null 2>&1; }

print_status() {
  local out
  if ! out="$(sudo -n "$LAUNCHCTL" print "$TARGET" 2>&1)"; then
    if [[ "$out" == *"password"* ]]; then
      die "sudo asked for a password. Run this as 'factory' (see docs/macos-server.md, Troubleshooting)."
    fi
    say "Service: not loaded (stopped; launchd will not restart it until '$prog start' or a reboot)."
    return 1
  fi
  say "Service: loaded"
  # First match of each field only: nested sections repeat "state".
  awk '{ sub(/^[[:space:]]+/, "") }
       /^(state|pid|last exit code|runs) = / { k = $0; sub(/ = .*/, "", k); if (!seen[k]++) print "  " $0 }' <<<"$out"
}

# Wait for a fresh "listener ready" line in the log, showing new log lines as they come.
# Written for macOS's bash 3.2 (no `timeout`, no $! for process substitution).
wait_ready() {
  say ""
  say "Following $LOG until '$READY_PATTERN' (timeout ${READY_TIMEOUT}s)."
  say "Ctrl+C only stops following; the restart carries on regardless."
  say "----"
  local tmp tail_pid shown=0 total start=$SECONDS
  tmp="$(mktemp -t factory-control)" || die "mktemp failed."
  # -n0: only lines written from now on, so an old "listener ready" does not count.
  tail -n0 -F "$LOG" >"$tmp" 2>/dev/null &
  tail_pid=$!
  trap 'kill "$tail_pid" 2>/dev/null; rm -f "$tmp"' EXIT INT TERM
  while (( SECONDS - start < READY_TIMEOUT )); do
    sleep 1
    total=$(wc -l <"$tmp" | tr -d ' ')
    if (( total > shown )); then
      sed -n "$((shown + 1)),${total}p" "$tmp"
      shown=$total
    fi
    if grep -q "$READY_PATTERN" "$tmp"; then
      say "----"
      say "Factory is back up (after $((SECONDS - start))s)."
      return 0
    fi
  done
  say "----"
  warn "no '$READY_PATTERN' within ${READY_TIMEOUT}s. Check '$prog status' and '$prog logs'."
  return 1
}

cmd="${1:-help}"
[[ $# -gt 0 ]] && shift

case "$cmd" in
  restart)
    is_loaded || die "the service is not loaded, so there is nothing to restart. Use '$prog start'."
    say "Graceful restart of $LABEL:"
    say "  1. The factory gets SIGTERM and drains: the run in progress finishes (up to 5 minutes;"
    say "     after that launchd kills it). New Slack requests wait until it is back."
    say "  2. KeepAlive makes launchd start it again by itself (within ~10 s of the exit),"
    say "     on whatever code is on disk in the production checkout."
    say "  3. It is ready when the log says '$READY_PATTERN'."
    sudo -n "$LAUNCHCTL" kill SIGTERM "$TARGET" || die "launchctl kill failed."
    wait_ready
    ;;

  restart-now)
    is_loaded || die "the service is not loaded. Use '$prog start'."
    say "Immediate restart of $LABEL:"
    say "  The factory is killed right away: a run in progress is cut off, not drained."
    say "  launchd then starts it again at once on the code on disk."
    sudo -n "$LAUNCHCTL" kickstart -k "$TARGET" || die "launchctl kickstart failed."
    wait_ready
    ;;

  stop|disable)
    if ! is_loaded; then
      say "The service is already stopped (not loaded). Nothing to do."
      exit 0
    fi
    say "Stopping $LABEL and unloading it from launchd:"
    say "  - It gets SIGTERM and drains the run in progress (up to 5 minutes), so this can take a while."
    say "  - Being unloaded, KeepAlive no longer applies: it stays stopped and is NOT restarted."
    say "  - It stays stopped until '$prog start', or until the Mac reboots (RunAtLoad starts it at boot)."
    sudo -n "$LAUNCHCTL" bootout "$TARGET" || die "launchctl bootout failed."
    say "Stopped. The factory is offline: Slack mentions get no answer until it is started again."
    ;;

  start|enable)
    if is_loaded; then
      say "The service is already loaded:"
      print_status
      exit 0
    fi
    say "Starting $LABEL:"
    say "  launchd loads the service and starts it on the code on disk; from now on KeepAlive"
    say "  restarts it automatically whenever it stops."
    sudo -n "$LAUNCHCTL" bootstrap system "$PLIST" || die "launchctl bootstrap failed."
    wait_ready
    ;;

  status)
    print_status
    ;;

  logs)
    n="${1:-50}"
    [[ "$n" =~ ^[0-9]+$ ]] || die "logs takes a number of lines, got '$n'."
    tail -n "$n" "$LOG" "$ERR_LOG"
    ;;

  follow)
    say "Following $LOG and $ERR_LOG (Ctrl+C stops following, not the factory)."
    tail -n 20 -F "$LOG" "$ERR_LOG"
    ;;

  help|-h|--help)
    usage
    ;;

  *)
    usage >&2
    die "unknown command '$cmd'."
    ;;
esac
