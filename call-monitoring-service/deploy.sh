#!/usr/bin/env bash
# VPS single-command deployment for call-monitoring-service.
# Usage: bash deploy.sh [deploy|init|status|logs|restart-app|stop]
# Deliberately does not silently reboot PBX or bypass active-channel guards.
set -Eeuo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
umask 077

command_name="${1:-deploy}"
case "$command_name" in
  deploy|init|status|logs|restart-app|stop) ;;
  -h|--help|help)
    cat <<'HELP'
Usage: bash deploy.sh [deploy|init|status|logs|restart-app|stop]
  deploy        Prepare runtime + check enrolled SSH key, then build+start Compose
                (PBX restart only when PBX_RESTART_ON_UP=true).
  init          Prepare runtime and check SSH via Docker; never restarts Asterisk.
  status        List container status and AMI health.
  logs          Follow call-monitor logs.
  restart-app   Restart only Node.js; does NOT restart PBX.
  stop          Stop Docker Compose containers; does NOT stop PBX.
HELP
    exit 0 ;;
  *) echo "Unknown action: $command_name (try --help)" >&2; exit 2 ;;
esac

say() { printf '\n[VPS] %s\n' "$*"; }
fail() { printf '\n[VPS] ERROR: %s\n' "$*" >&2; exit 1; }

# Prefer unprivileged docker; optionally use sudo when user isn't in docker group.
DOCKER=()
select_docker() {
  command -v docker >/dev/null 2>&1 || fail 'Docker is not installed on the VPS. Install Docker Engine + Compose plugin using the official Ubuntu/Debian instructions (see VPS_ONE_COMMAND.md).'
  docker compose version >/dev/null 2>&1 || fail 'Docker Compose plugin not found. Install docker-compose-plugin.'
  if docker info >/dev/null 2>&1; then
    DOCKER=(docker)
  else
    command -v sudo >/dev/null 2>&1 || fail 'Cannot access Docker socket and sudo is unavailable.'
    say 'Docker requires sudo; you may be asked for the VPS user password.'
    sudo -v || fail 'Unable to authenticate sudo.'
    sudo docker info >/dev/null 2>&1 || fail 'Docker daemon unavailable. Check systemctl status docker.'
    DOCKER=(sudo docker)
  fi
}
dc() { "${DOCKER[@]}" compose "$@"; }

prepare_runtime() {
  say 'Preparing runtime (preserving existing configuration and ledgers)...'
  bash scripts/setup-docker.sh
  chmod 700 secrets secrets/ssh
  [[ -s .env ]] || fail '.env is missing or empty.'
  [[ -s runtime/service.env ]] || fail 'runtime/service.env is missing or empty.' 
  # In previous deployments SSH keys lived inside ./runtime, which is mounted
  # writable into Node.js; move them out to a dedicated container-only bind mount.
  if [[ -d runtime/ssh ]]; then
    for keyfile in id_asterisk id_asterisk.pub known_hosts; do
      if [[ -e "runtime/ssh/$keyfile" ]]; then
        [[ ! -e "secrets/ssh/$keyfile" ]] || fail "Both runtime/ssh/$keyfile and secrets/ssh/$keyfile exist; reconcile them manually to avoid overwriting your SSH identity."
        mv "runtime/ssh/$keyfile" "secrets/ssh/$keyfile"
      fi
    done
    if find runtime/ssh -mindepth 1 -print -quit | grep -q .; then
      fail 'runtime/ssh contains unrecognized files. Move them out manually: runtime/ is visible inside the Node container.'
    fi
    rmdir runtime/ssh
    say 'Migrated SSH secrets out of runtime/ssh into secrets/ssh.'
  fi
  chmod 600 runtime/service.env .env
}

validate_configuration() {
  # Files are operator-owned. Source to validate only, never print secret values.
  set -a
  # shellcheck disable=SC1091
  source .env
  # shellcheck disable=SC1091
  source runtime/service.env
  set +a
  [[ "${ZBS_TOKEN_MODE:-}" == sms_service ]] || fail 'Set ZBS_TOKEN_MODE=sms_service in .env.'
  [[ "${ZBS_TEMPLATE_ID:-}" =~ ^[0-9]+$ ]] || fail 'Set a numeric ZBS_TEMPLATE_ID in runtime/service.env.'
  [[ "${SMS_SERVICE_ZALO_OA:-}" =~ ^[0-9]{15,22}$ ]] || fail 'Set numeric SMS_SERVICE_ZALO_OA in runtime/service.env.'
  [[ "${ZBS_TEMPLATE_DATA_JSON:-}" == *'{{lead_code}}'* ]] || fail 'ZBS_TEMPLATE_DATA_JSON must contain {{lead_code}}.'
  if [[ "${ZBS_TEMPLATE_ID}" == 664993 ]]; then
    [[ "$ZBS_TEMPLATE_DATA_JSON" == *'{{phone}}'* || "$ZBS_TEMPLATE_DATA_JSON" == *'{{booking_user_phone}}'* ]] || fail 'Template 664993 needs the customer phone placeholder.'
    [[ "$ZBS_TEMPLATE_DATA_JSON" == *'{{booking_time}}'* ]] || fail 'Template 664993 needs {{booking_time}}.'
  fi
  [[ "${PBX_RESTART_ON_UP:-}" == true || "${PBX_RESTART_ON_UP:-}" == false ]] || fail 'Explicitly set PBX_RESTART_ON_UP=false (or true only for an approved restart) in .env.'
  for key in AMI_SECRET SMS_SERVICE_CLIENT_KEY; do
    value="${!key:-}"
    [[ -n "$value" && "$value" != CHANGE_ME* ]] || fail "$key is not configured in runtime/service.env."
  done
  if [[ "${AUTO_LEAD_ENABLED:-false}" == true ]]; then
    [[ -n "${PORTAL_COOKIE_TOKEN:-}" && "${PORTAL_COOKIE_TOKEN}" != CHANGE_ME* ]] || fail 'PORTAL_COOKIE_TOKEN required for AUTO_LEAD_ENABLED=true.'
  fi
  if [[ "${TOKEN_ADMIN_ENABLED:-false}" == true ]]; then
    [[ -n "${SMS_SERVICE_ADMIN_CLIENT_KEY:-}" && "${SMS_SERVICE_ADMIN_CLIENT_KEY}" != CHANGE_ME* ]] || fail 'SMS_SERVICE_ADMIN_CLIENT_KEY missing for token admin UI.'
    admin_password="${TOKEN_ADMIN_PASSWORD:-}"
    [[ "${#admin_password}" -ge 16 && "${admin_password}" != CHANGE_ME* ]] || fail 'Set TOKEN_ADMIN_PASSWORD (minimum 16 characters).'
  fi
}

load_pbx_config() {
  # This is a local operator-owned env file, not untrusted remote data.
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
  : "${PBX_SSH_HOST:?Configure PBX_SSH_HOST in .env}"
  : "${PBX_SSH_USER:?Configure PBX_SSH_USER in .env}"
  : "${PBX_SSH_PORT:?Configure PBX_SSH_PORT in .env}"
  [[ "$PBX_SSH_PORT" =~ ^[0-9]{1,5}$ ]] || fail 'PBX_SSH_PORT must be numeric.'
}

# Use the SSH client in the same image as pbx-prepare. The host SSH binary
# on some VPS installations may be unusable or return a false success.
verify_pbx_ssh() {
  local result
  if ! result=$(dc run --rm --no-deps -T --entrypoint /bin/bash pbx-prepare -c '
    set -e
    timeout -k 2s 15s ssh -n -T -i /ssh/id_asterisk -p "$PBX_SSH_PORT" \
      -o IdentitiesOnly=yes -o BatchMode=yes \
      -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/ssh/known_hosts \
      -o ConnectTimeout=10 -o HostKeyAlgorithms=+ssh-rsa \
      -o PubkeyAcceptedAlgorithms=+ssh-rsa \
      "$PBX_SSH_USER@$PBX_SSH_HOST" "asterisk -rx \"core show version\""
  '); then
    return 1
  fi
  # An exit code alone is insufficient: require actual Asterisk output.
  if ! grep -Eq '^Asterisk [0-9]' <<< "$result"; then
    printf '[VPS] SSH did not return an Asterisk version.\n' >&2
    return 1
  fi
  printf '%s\n' "$result"
}

setup_ssh() {
  load_pbx_config
  for cmd in ssh-keyscan ssh-keygen; do
    command -v "$cmd" >/dev/null 2>&1 || fail "Missing $cmd; install openssh-client on the VPS."
  done
  local key=secrets/ssh/id_asterisk
  local kh=secrets/ssh/known_hosts
  if [[ ! -s "$key" ]]; then
    [[ ! -e "$key" ]] || fail "SSH key is empty: $key"
    say 'Generating dedicated VPS-to-PBX SSH key (only for this deployment)...'
    ssh-keygen -q -t rsa -b 3072 -f "$key" -N ''
  fi
  chmod 600 "$key"
  if [[ ! -s "$kh" ]]; then
    [[ -t 0 ]] || fail 'Cannot verify SSH server fingerprint in non-interactive mode. Enroll secrets/ssh/known_hosts manually.'
    say "Fetching PBX host key from ${PBX_SSH_HOST}:${PBX_SSH_PORT}..."
    local tmp
    tmp=$(mktemp "secrets/ssh/.known_hosts.XXXXXXXXXX") || fail 'Could not create a temporary host-key file.'
    ssh-keyscan -T 10 -p "$PBX_SSH_PORT" -t rsa "$PBX_SSH_HOST" > "$tmp" 2>/dev/null || true
    [[ -s "$tmp" ]] || { rm -f "$tmp"; fail 'No SSH host key received. Check network and SSH port.'; }
    ssh-keygen -lf "$tmp" || { rm -f "$tmp"; fail 'Invalid SSH host key.'; }
    printf '\nCheck fingerprint with the PBX administrator or via an existing trusted session.\n'
    printf 'Type VERIFY after independent fingerprint verification (not just because it is displayed): '
    local reply
    read -r reply
    [[ "$reply" == 'VERIFY' ]] || { rm -f "$tmp"; fail 'Host-key verification not confirmed. No trust-on-first-use performed.'; }
    mv "$tmp" "$kh"
    chmod 600 "$kh"
  fi
  # Build the SSH image only when it does not already exist.
  if ! "${DOCKER[@]}" image inspect zalo-call-monitor-ssh:local >/dev/null 2>&1; then
    dc build pbx-prepare || fail 'Could not build the SSH client image.'
  fi
  if ! verify_pbx_ssh; then
    say 'SSH/Asterisk CLI preflight failed. No PBX restart has been attempted.'
    printf '[VPS] Check the authorized deployment key on the PBX: %s.pub\n' "$key" >&2
    fail 'Confirm key enrollment with the PBX administrator, then retry. Do not blindly restart Asterisk.'
  fi
  say 'Docker SSH authentication, host-key verification and Asterisk CLI check succeeded.'
}

# The application still listens on container port 3001; discover the actual
# host mapping instead of assuming 3001 or the VPS-specific 26302.
dashboard_url() {
  local published host_port
  published=$(dc port call-monitor 3001 2>/dev/null) || return 1
  host_port=${published##*:}
  [[ "$host_port" =~ ^[0-9]+$ ]] || return 1
  printf 'http://127.0.0.1:%s' "$host_port"
}

show_status() {
  select_docker
  dc ps -a
  printf '\n[VPS] Local dashboard health:\n'
  local url
  if command -v curl >/dev/null 2>&1 && url=$(dashboard_url); then
    curl --max-time 5 -fsS "$url/api/health" || true
    printf '\n'
  else
    printf '[VPS] No running dashboard port mapping (or curl unavailable).\n'
  fi
}

case "$command_name" in
  init)
    prepare_runtime
    validate_configuration
    select_docker
    dc config --quiet || fail 'Invalid Compose or environment configuration.'
    setup_ssh
    say 'Bootstrap completed. Next command: bash deploy.sh'
    ;;
  deploy)
    command -v curl >/dev/null 2>&1 || fail 'Install curl on the VPS (needed for the readiness check).'
    prepare_runtime
    validate_configuration
    select_docker
    dc config --quiet || fail 'Invalid Compose or environment configuration.'
    setup_ssh
    say 'Explicit deployment: PBX preparation (with active-call guard), AMI tunnel, application...'
    dc up -d --build --force-recreate || {
      dc ps -a || true
      dc logs --tail=60 pbx-prepare ami-tunnel call-monitor || true
      fail 'Compose failed. See logs above. PBX was NOT automatically retried.'
    }
    url=$(dashboard_url) || fail 'Unable to find the published call-monitor port (container port 3001).'
    say 'Waiting for authenticated AMI through the application health endpoint...'
    ready=0
    for _ in $(seq 1 90); do
      if curl --max-time 3 -fsS "$url/api/health" >/dev/null 2>&1; then ready=1; break; fi
      sleep 2
    done
    if (( ready == 0 )); then
      dc ps -a || true
      dc logs --tail=75 pbx-prepare ami-tunnel call-monitor || true
      fail 'Application did not become healthy. Inspect logs; do not blindly restart the PBX.'
    fi
    say 'DEPLOY SUCCESS: AMI authenticated, application healthy.'
    dc ps -a
    printf '\n[VPS] Dashboard local address: %s\n' "$url"
    printf '[VPS] Watch calls: bash deploy.sh logs\n'
    ;;
  status) show_status ;;
  logs) select_docker; dc logs -f --tail=100 call-monitor ;;
  restart-app) select_docker; dc restart call-monitor; dc ps -a ;;
  stop) select_docker; dc down ;;
esac
