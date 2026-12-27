#!/usr/bin/env bash
# cost: one-off installer; the only recurring unit it can enable is a 60 s sync timer, and only on a configured host; review_by: 2027-05-18
# Writes systemd user units for a headless Desk host (Linux, Raspberry Pi). Start with --dry-run.
# Runbook: docs/headless-linux-pi.md
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: install-headless-systemd.sh [options]
  --dry-run               print the units and commands; write and run nothing
  --no-enable             write the units but do not call systemctl
  --keyring auto|present|absent
                          auto (default) looks for org.freedesktop.secrets; absent makes agy use its token file
  --port N                Desk local port (default 8765)
  --repo DIR              desk-server checkout (default: the one holding this script)
  --herdr PATH            herdr binary (default: found on PATH)
  --unit-dir DIR          default ~/.config/systemd/user
USAGE
}

die() {
  echo "install-headless-systemd: $*" >&2
  exit 2
}

DRY_RUN=0
ENABLE=1
KEYRING="auto"
PORT=8765
REPO="$(cd -P "$(dirname "$0")/.." && pwd)"
HERDR=""
UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
STATE_DIR="${DESK_V2_STATE_DIR:-${HOME}/.desk-v2}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --no-enable) ENABLE=0; shift ;;
    -h|--help) usage; exit 0 ;;
    --keyring|--port|--repo|--herdr|--unit-dir)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in
        --keyring) KEYRING="$2" ;;
        --port) PORT="$2" ;;
        --repo) REPO="$2" ;;
        --herdr) HERDR="$2" ;;
        --unit-dir) UNIT_DIR="$2" ;;
      esac
      shift 2 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

case "${KEYRING}" in auto|present|absent) ;; *) die "--keyring must be auto, present or absent" ;; esac
case "${PORT}" in ''|*[!0-9]*) die "--port must be a number" ;; esac
[ "${PORT}" -ge 1 ] && [ "${PORT}" -le 65535 ] || die "--port must be between 1 and 65535"

if [ "${DRY_RUN}" = 0 ] && [ "$(uname -s)" != "Linux" ]; then
  die "this installs Linux systemd units; on another system use --dry-run"
fi

if [ -z "${HERDR}" ]; then
  HERDR="$(command -v herdr || true)"
  if [ -z "${HERDR}" ]; then
    [ "${DRY_RUN}" = 1 ] || die "herdr not found on PATH; install it or pass --herdr PATH"
    HERDR="${HOME}/.local/bin/herdr"
  fi
fi

# These values are written inside quotes in unit files, where quotes, backslashes, $ and newlines change meaning.
for value in "${REPO}" "${HERDR}" "${HOME}" "${STATE_DIR}"; do
  case "${value}" in
    *'"'*|*'\'*|*'$'*|*$'\n'*) die "path contains a character a unit file cannot hold safely: ${value}" ;;
  esac
done
# "%" starts a specifier in unit files.
unit_escape() { printf '%s' "$1" | sed 's/%/%%/g'; }

NODE_DIR=""
if command -v node >/dev/null 2>&1; then NODE_DIR="$(dirname "$(command -v node)")"; fi
UNIT_PATH="${HOME}/.local/bin:${NODE_DIR:+${NODE_DIR}:}/usr/local/bin:/usr/bin:/bin"

# The name must be owned right now: a keyring that is only installed stays locked on a host nobody logs in to.
keyring_present() {
  command -v busctl >/dev/null 2>&1 &&
    busctl --user --acquired --no-legend list 2>/dev/null | grep -q '^org\.freedesktop\.secrets[[:space:]]'
}
if [ "${KEYRING}" = auto ]; then
  if keyring_present; then KEYRING=present; else KEYRING=absent; fi
fi

# agy reads its token file instead of a desktop keyring when it believes it runs over SSH.
AGY_AUTH=""
if [ "${KEYRING}" = absent ]; then
  AGY_AUTH='Environment="SSH_CONNECTION=127.0.0.1 22 127.0.0.1 22"'
fi

herdr_unit() {
  cat <<UNIT
[Unit]
Description=Herdr headless server

[Service]
ExecStart="$(unit_escape "${HERDR}")" server
Environment="PATH=$(unit_escape "${UNIT_PATH}")"
${AGY_AUTH}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
}

desk_unit() {
  cat <<UNIT
[Unit]
Description=Desk Server
After=herdr-server.service
Wants=herdr-server.service

[Service]
ExecStart="$(unit_escape "${REPO}")/bin/desk-server" --port ${PORT}
Environment="PATH=$(unit_escape "${UNIT_PATH}")"
Environment="DESK_HERDR_BIN=$(unit_escape "${HERDR}")"
Environment="DESK_V2_STATE_DIR=$(unit_escape "${STATE_DIR}")"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
}

sync_unit() {
  cat <<UNIT
[Unit]
Description=Desk companion sync (one run)
After=desk-server.service

[Service]
Type=oneshot
ExecStart="$(unit_escape "${REPO}")/bin/desk-companion-sync"
Environment="PATH=$(unit_escape "${UNIT_PATH}")"
Environment="DESK_PORT=${PORT}"
Environment="DESK_V2_STATE_DIR=$(unit_escape "${STATE_DIR}")"
TimeoutStartSec=600
UNIT
}

sync_timer() {
  cat <<UNIT
[Unit]
Description=Desk companion sync every minute

[Timer]
OnBootSec=2min
OnUnitInactiveSec=60s

[Install]
WantedBy=timers.target
UNIT
}

UNITS="herdr-server.service desk-server.service desk-companion-sync.service desk-companion-sync.timer"
render() {
  case "$1" in
    herdr-server.service) herdr_unit ;;
    desk-server.service) desk_unit ;;
    desk-companion-sync.service) sync_unit ;;
    desk-companion-sync.timer) sync_timer ;;
  esac
}

ENABLE_UNITS="herdr-server.service desk-server.service"
if [ -f "${STATE_DIR}/companion.json" ]; then
  ENABLE_UNITS="${ENABLE_UNITS} desk-companion-sync.timer"
fi

echo "Keyring: ${KEYRING}$([ "${KEYRING}" = absent ] && echo ' (agy will use its token file)')"

if [ "${DRY_RUN}" = 1 ]; then
  for unit in ${UNITS}; do
    printf '\n# === %s/%s ===\n' "${UNIT_DIR}" "${unit}"
    render "${unit}"
  done
  printf '\n# Would run:\nsystemctl --user daemon-reload\nsystemctl --user enable --now %s\n' "${ENABLE_UNITS}"
else
  mkdir -p "${UNIT_DIR}"
  stamp="$(date +%Y%m%d-%H%M%S)"
  for unit in ${UNITS}; do
    target="${UNIT_DIR}/${unit}"
    if [ -f "${target}" ] && [ "$(cat "${target}")" != "$(render "${unit}")" ]; then
      cp -p "${target}" "${target}.bak-${stamp}"
      echo "Kept your previous ${unit} as ${target}.bak-${stamp}"
    fi
    render "${unit}" > "${target}"
    echo "Wrote ${target}"
  done
  if [ "${ENABLE}" = 1 ]; then
    systemctl --user daemon-reload
    # shellcheck disable=SC2086
    systemctl --user enable --now ${ENABLE_UNITS}
  fi
fi

cat <<NEXT

Check it:
  sudo loginctl enable-linger \$USER        # keeps the services running after you log out
  systemctl --user status herdr-server desk-server
  curl -s http://127.0.0.1:${PORT}/api/health
  journalctl --user -u desk-server -n 50
NEXT
if [ ! -f "${STATE_DIR}/companion.json" ]; then
  echo "Sync timer left off: ${STATE_DIR}/companion.json does not exist."
fi
