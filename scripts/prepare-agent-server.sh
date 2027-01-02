#!/usr/bin/env bash
set -Eeuo pipefail

# Use fs-safe default auto mode (native when available), including on old snapshots.
unset FS_SAFE_NATIVE_MODE OPENCLAW_FS_SAFE_NATIVE_MODE

LOG_DIR="/var/log/golem-workers"
LOG_FILE="${LOG_DIR}/prepare-agent-server.log"
STEP="init"
ROOT_BASHRC="/root/.bashrc"
GO_TARBALL="/tmp/go1.25.6.linux-amd64.tar.gz"
CHROME_DEB="/tmp/google-chrome-stable_current_amd64.deb"
RELAY_REPO_DIR="/root/golem-workers-relay"
RELAY_REPO_URL="https://github.com/golem-workers/golem-workers-relay.git"
RELAY_GIT_REF="${RELAY_GIT_REF:-release}"
RELAY_CHANNEL_PLUGIN_REPO_DIR="/root/golem-workers-openclaw-channel-plugin"
RELAY_CHANNEL_PLUGIN_REPO_URL="https://github.com/golem-workers/golem-workers-openclaw-channel-plugin.git"
if [[ -z "${RELAY_CHANNEL_PLUGIN_GIT_REF:-}" ]]; then
  if [[ "${RELAY_GIT_REF}" == "main" ]]; then
    RELAY_CHANNEL_PLUGIN_GIT_REF="main"
  else
    RELAY_CHANNEL_PLUGIN_GIT_REF="release"
  fi
fi
NODE_OPTIONS_VALUE="--max-old-space-size=2024 --enable-source-maps"
OPENCLAW_GATEWAY_SNAPSHOT_HEAP_MIB="768"
OPENCLAW_GATEWAY_SNAPSHOT_NODE_OPTIONS="--max-old-space-size=${OPENCLAW_GATEWAY_SNAPSHOT_HEAP_MIB} --enable-source-maps"
OPENCLAW_GATEWAY_READINESS_ATTEMPTS="${OPENCLAW_GATEWAY_READINESS_ATTEMPTS:-360}"
OPENCLAW_GATEWAY_READINESS_SLEEP_SECONDS="${OPENCLAW_GATEWAY_READINESS_SLEEP_SECONDS:-2}"
NODE_COMPILE_CACHE_DIR="/var/tmp/openclaw-compile-cache"
OPENCLAW_MIN_NODE_24_VERSION="24.22.1"
OPENCLAW_WHATSAPP_PLUGIN_SPEC="${OPENCLAW_WHATSAPP_PLUGIN_SPEC:-}"
OPENCLAW_MOONSHOT_PLUGIN_SPEC="${OPENCLAW_MOONSHOT_PLUGIN_SPEC:-}"
OPENCLAW_PERPLEXITY_PLUGIN_SPEC="${OPENCLAW_PERPLEXITY_PLUGIN_SPEC:-}"
OPENCLAW_PLUGIN_CAPABILITY_ARGS=()
OPENCLAW_AUTHORED_PLUGIN_INSTALLS=1
OPENCLAW_SAFE_SKILL_SPECS=(
  "@steipete/github"
  "@matrixy/agent-browser-clawdbot"
  "@ivangdavila/word-docx"
  "@ivangdavila/powerpoint-pptx"
  "@steipete/markdown-converter"
  "@ivangdavila/data-analysis"
  "@steipete/openai-whisper"
  "@michaelgathara/youtube-watcher"
  "@steipete/video-frames"
  "@steipete/gog"
  "@steipete/notion"
  "@lamelas/himalaya"
)
SPREADSHEET_BUNDLE_SHA256="3734d772b5eb484ec06a8f8765716bc2f8385db644a6199708c0921bdd3a2d3d"
RUN_OPENCLAW_ONBOARD=1
APT_SOURCES_LIST="/etc/apt/sources.list"
UBUNTU_SUITE="${UBUNTU_SUITE:-noble}"
APT_MIRROR_HINT="${APT_MIRROR_HINT:-}"
OPENAI_PROXY_BASE_URL="http://127.0.0.1:18084/provider-proxy/openai/v1"
CODEX_WRAPPER_PATH="/usr/local/bin/golem-codex-proxy"

usage() {
  cat <<'EOF'
Usage:
  prepare-agent-server.sh [--skip-openclaw-onboard]

Options:
  --skip-openclaw-onboard  Install OpenClaw, but do not run `openclaw onboard --install-daemon`.
  -h, --help               Show this help.
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --skip-openclaw-onboard)
        RUN_OPENCLAW_ONBOARD=0
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "Unknown argument: $1"
        usage
        exit 1
        ;;
    esac
    shift
  done
}

require_root() {
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Run as root, for example:"
    echo "  curl -fsSL https://raw.githubusercontent.com/golem-workers/golem-workers-relay/release/scripts/prepare-agent-server.sh | sudo bash"
    exit 1
  fi
}

set_step() {
  STEP="$1"
  echo
  echo "==== [${STEP}] $(date -u +"%Y-%m-%dT%H:%M:%SZ") ===="
}

on_error() {
  local exit_code="$?"
  echo
  echo "Prepare agent server failed at step: ${STEP}"
  echo "Exit code: ${exit_code}"
  echo "See log: ${LOG_FILE}"
  exit "${exit_code}"
}

append_line_if_missing() {
  local file="$1"
  local line="$2"
  touch "${file}"
  if ! grep -qxF "${line}" "${file}"; then
    printf '%s\n' "${line}" >>"${file}"
  fi
}

upsert_env_file_key() {
  local file="$1"
  local key="$2"
  local value="$3"
  local escaped_value="${value//\\/\\\\}"
  escaped_value="${escaped_value//\"/\\\"}"
  touch "${file}"
  if grep -q "^${key}=" "${file}"; then
    sed -i "s|^${key}=.*|${key}=\"${escaped_value}\"|" "${file}"
  else
    printf '%s=\"%s\"\n' "${key}" "${value}" >>"${file}"
  fi
}

write_file() {
  local path="$1"
  local content="$2"
  mkdir -p "$(dirname "${path}")"
  printf '%s' "${content}" >"${path}"
}

node_meets_openclaw_floor() {
  local raw_version="${1#v}"
  local major minor patch extra

  [[ "${raw_version}" != *[-+]* ]] || return 1
  IFS=. read -r major minor patch extra <<<"${raw_version}"
  [[ -z "${extra:-}" ]] || return 1
  [[ "${major:-}" =~ ^[0-9]+$ ]] || return 1
  [[ "${minor:-}" =~ ^[0-9]+$ ]] || return 1
  [[ "${patch:-}" =~ ^[0-9]+$ ]] || return 1

  (( major == 24 && (minor > 22 || (minor == 22 && patch >= 1)) ))
}

install_openclaw_nodejs() {
  local installed_node_version

  installed_node_version="$(node --version 2>/dev/null || true)"
  if node_meets_openclaw_floor "${installed_node_version}"; then
    echo "Node.js already meets OpenClaw requirement: ${installed_node_version}"
    return
  fi

  if [[ "${installed_node_version}" =~ ^v?([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 25 )); then
    echo "Refusing automatic Node.js major downgrade from ${installed_node_version}; migrate manually to major 24" >&2
    return 1
  fi

  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
  hash -r

  installed_node_version="$(node --version 2>/dev/null || true)"
  if ! node_meets_openclaw_floor "${installed_node_version}"; then
    echo "Node.js ${OPENCLAW_MIN_NODE_24_VERSION}+ on major 24 is required; got ${installed_node_version:-missing}" >&2
    return 1
  fi
}

configure_openclaw_plugin_cli_args() {
  local install_help

  install_help="$(openclaw plugins install --help 2>&1 || true)"
  if [[ "${install_help}" == *"--accept-capabilities"* ]]; then
    OPENCLAW_PLUGIN_CAPABILITY_ARGS=(--accept-capabilities)
    OPENCLAW_AUTHORED_PLUGIN_INSTALLS=0
    echo "OpenClaw plugin capability consent flag enabled for noninteractive installs."
  else
    OPENCLAW_PLUGIN_CAPABILITY_ARGS=()
    OPENCLAW_AUTHORED_PLUGIN_INSTALLS=1
    echo "OpenClaw plugin capability consent flag is not supported by this release."
  fi
  export OPENCLAW_AUTHORED_PLUGIN_INSTALLS
}

is_hetzner_host() {
  local dmi_file vendor
  for dmi_file in \
    /sys/class/dmi/id/sys_vendor \
    /sys/class/dmi/id/board_vendor \
    /sys/class/dmi/id/chassis_vendor \
    /sys/class/dmi/id/product_name; do
    if [[ -r "${dmi_file}" ]]; then
      vendor="$(tr '[:upper:]' '[:lower:]' < "${dmi_file}")"
      if [[ "${vendor}" == *hetzner* ]]; then
        return 0
      fi
    fi
  done
  return 1
}

should_use_hetzner_mirror() {
  case "${APT_MIRROR_HINT}" in
    hetzner|Hetzner|HETZNER)
      return 0
      ;;
  esac
  is_hetzner_host
}

prepare_architecture() {
  dpkg --print-architecture 2>/dev/null || uname -m
}

# Docker uses this VM's kernel, not nested virtualization. Fail before baking an
# unusable image: installing linux-image inside the guest cannot change Provider's
# external Firecracker boot kernel.
install_agent_docker() {
  local kernel_version controller
  kernel_version="$(uname -r)"
  if ! dpkg --compare-versions "${kernel_version%%-*}" ge 5.2; then
    echo "Docker requires a container-capable Provider guest kernel >=5.2; got ${kernel_version}. Update BASE_KERNEL_PATH and cold boot this builder." >&2
    return 1
  fi
  if [[ ! -f /sys/fs/cgroup/cgroup.controllers ]]; then
    echo "Docker agent images require cgroup v2." >&2
    return 1
  fi
  for controller in cpu cpuset memory pids; do
    if ! grep -qw "${controller}" /sys/fs/cgroup/cgroup.controllers; then
      echo "Guest kernel is missing cgroup v2 controller: ${controller}" >&2
      return 1
    fi
  done
  apt-get install -y docker.io docker-compose-v2 docker-buildx
  systemctl enable --now docker.service
  docker info >/dev/null
  docker compose version
  docker buildx version
}

default_prepare_apt_mirror() {
  local arch
  arch="$(prepare_architecture)"

  if should_use_hetzner_mirror; then
    case "${arch}" in
      arm64|aarch64)
        printf '%s' "https://mirror.hetzner.com/ubuntu-ports/packages"
        ;;
      *)
        printf '%s' "https://mirror.hetzner.com/ubuntu/packages"
        ;;
    esac
    return 0
  fi

  case "${arch}" in
    arm64|aarch64)
      printf '%s' "http://ports.ubuntu.com/ubuntu-ports"
      ;;
    *)
      printf '%s' "http://archive.ubuntu.com/ubuntu"
      ;;
  esac
}

default_prepare_apt_security_mirror() {
  local arch
  arch="$(prepare_architecture)"

  # Security indices can reference newly published packages before third-party
  # mirrors have copied them. Fetch security updates from Ubuntu directly.
  case "${arch}" in
    arm64|aarch64)
      printf '%s' "http://ports.ubuntu.com/ubuntu-ports"
      ;;
    *)
      printf '%s' "https://security.ubuntu.com/ubuntu"
      ;;
  esac
}

normalize_apt_mirror_url() {
  printf '%s' "$1"
}

configure_ubuntu_sources_list() {
  local mirror security_mirror
  mirror="$(normalize_apt_mirror_url "${APT_MIRROR:-$(default_prepare_apt_mirror)}")"
  security_mirror="$(normalize_apt_mirror_url "${APT_SECURITY_MIRROR:-$(default_prepare_apt_security_mirror)}")"

  cat >"${APT_SOURCES_LIST}" <<EOF
deb ${mirror} ${UBUNTU_SUITE} main restricted universe multiverse
deb ${mirror} ${UBUNTU_SUITE}-updates main restricted universe multiverse
deb ${security_mirror} ${UBUNTU_SUITE}-security main restricted universe multiverse
EOF

  echo "Configured apt sources:"
  printf '  suite=%s\n' "${UBUNTU_SUITE}"
  printf '  mirror=%s\n' "${mirror}"
  printf '  security_mirror=%s\n' "${security_mirror}"
}

prepare_guest_dns_server() {
  ip route show default 2>/dev/null | awk 'NR == 1 { print $3; exit }'
}

pin_guest_dns_to_gateway() {
  local dns_server
  dns_server="$(prepare_guest_dns_server)"
  if [[ -z "${dns_server}" ]]; then
    echo "Default gateway not found; leaving guest DNS unchanged"
    return 0
  fi

  systemctl disable --now systemd-resolved || true
  systemctl mask systemd-resolved || true
  rm -f /etc/resolv.conf
  cat >/etc/resolv.conf <<EOF
nameserver ${dns_server}
options timeout:1 attempts:2
EOF
  chmod 644 /etc/resolv.conf
  echo "Pinned guest DNS to ${dns_server}"
}

log_git_checkout_state() {
  local repo_dir="$1"
  local label="$2"
  local requested_ref="$3"
  local head="unknown"
  local branch="unknown"
  local status="missing"

  if [[ -d "${repo_dir}/.git" ]]; then
    status="present"
    head="$(git -C "${repo_dir}" rev-parse HEAD 2>/dev/null || echo unknown)"
    branch="$(git -C "${repo_dir}" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
  fi

  echo "${label}_requested_ref=${requested_ref}"
  echo "${label}_repo_dir=${repo_dir}"
  echo "${label}_repo_status=${status}"
  echo "${label}_head=${head}"
  echo "${label}_branch=${branch}"
}

prepare_root_user_systemd() {
  loginctl enable-linger root
  systemctl start user@0.service
  export HOME=/root
  export XDG_RUNTIME_DIR=/run/user/0
  export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
  mkdir -p "${XDG_RUNTIME_DIR}"
  chmod 700 "${XDG_RUNTIME_DIR}"

  local attempt
  for attempt in $(seq 1 30); do
    if [[ -S "${XDG_RUNTIME_DIR}/bus" ]]; then
      return 0
    fi
    sleep 1
  done

  echo "Root user systemd bus did not become available at ${XDG_RUNTIME_DIR}/bus"
  return 1
}

wait_for_openclaw_gateway_ready() {
  local attempts="${1:-${OPENCLAW_GATEWAY_READINESS_ATTEMPTS}}"
  local sleep_seconds="${2:-${OPENCLAW_GATEWAY_READINESS_SLEEP_SECONDS}}"
  local attempt

  prepare_root_user_systemd

  for attempt in $(seq 1 "${attempts}"); do
    if ss -ltn | awk '$4 == "127.0.0.1:18789" || $4 == "0.0.0.0:18789" || $4 == "[::1]:18789" || $4 == "[::]:18789" { found=1 } END { exit(found ? 0 : 1) }'; then
      return 0
    fi

    local active_state
    local sub_state
    active_state="$(systemctl --user show openclaw-gateway.service -p ActiveState --value 2>/dev/null || true)"
    sub_state="$(systemctl --user show openclaw-gateway.service -p SubState --value 2>/dev/null || true)"
    if [[ "${active_state}" == "failed" ]]; then
      echo "OpenClaw gateway failed while waiting for port 18789 (SubState=${sub_state})"
      systemctl --user status openclaw-gateway.service --no-pager -l || true
      journalctl --user -u openclaw-gateway.service -n 160 --no-pager || true
      return 1
    fi

    sleep "${sleep_seconds}"
  done

  echo "OpenClaw gateway did not start listening on port 18789 in time"
  systemctl --user status openclaw-gateway.service --no-pager -l || true
  journalctl --user -u openclaw-gateway.service -n 160 --no-pager || true
  return 1
}

configure_openclaw_gateway_snapshot_heap() {
  local unit_path="${1:-/root/.config/systemd/user/openclaw-gateway.service}"

  if grep -Eq '^Environment="?NODE_OPTIONS=' "${unit_path}"; then
    sed -i -E \
      "s|^Environment=\"?NODE_OPTIONS=.*$|Environment=\"NODE_OPTIONS=${OPENCLAW_GATEWAY_SNAPSHOT_NODE_OPTIONS}\"|" \
      "${unit_path}"
  else
    sed -i \
      "/^\[Service\]$/a Environment=\"NODE_OPTIONS=${OPENCLAW_GATEWAY_SNAPSHOT_NODE_OPTIONS}\"" \
      "${unit_path}"
  fi

  sed -i -E \
    "s|--max-old-space-size=[0-9]+|--max-old-space-size=${OPENCLAW_GATEWAY_SNAPSHOT_HEAP_MIB}|g" \
    "${unit_path}"

  grep -qF -- "--max-old-space-size=${OPENCLAW_GATEWAY_SNAPSHOT_HEAP_MIB}" "${unit_path}"
  if grep -Eo -- '--max-old-space-size=[0-9]+' "${unit_path}" | \
    grep -vqF -- "--max-old-space-size=${OPENCLAW_GATEWAY_SNAPSHOT_HEAP_MIB}"; then
    echo "OpenClaw gateway unit still contains an undersized heap override: ${unit_path}" >&2
    return 1
  fi
}

run_openclaw_onboard_and_verify() {
  local onboard_exit=0

  if openclaw onboard --install-daemon --non-interactive --accept-risk; then
    onboard_exit=0
  else
    onboard_exit=$?
    echo "WARNING: OpenClaw onboard exited with code ${onboard_exit}; running manual gateway readiness recovery."
  fi

  prepare_root_user_systemd
  systemctl --user daemon-reload || true

  if [[ ! -f /root/.config/systemd/user/openclaw-gateway.service ]]; then
    echo "OpenClaw onboard did not install /root/.config/systemd/user/openclaw-gateway.service"
    return 1
  fi

  configure_openclaw_gateway_snapshot_heap
  systemctl --user daemon-reload

  systemctl --user enable openclaw-gateway.service || true
  node /root/golem-workers-relay/scripts/managed-runtime-normalize.mjs /root/.openclaw/openclaw.json
  systemctl --user restart openclaw-gateway.service
  wait_for_openclaw_gateway_ready

  if [[ "${onboard_exit}" -ne 0 ]]; then
    echo "WARNING: OpenClaw onboard exited with code ${onboard_exit}, but manual gateway restart/readiness verification succeeded."
  fi
}

stop_openclaw_gateway_if_present() {
  prepare_root_user_systemd
  systemctl --user daemon-reload || true

  if [[ ! -f /root/.config/systemd/user/openclaw-gateway.service ]]; then
    return 0
  fi

  systemctl --user stop openclaw-gateway.service || true
  systemctl --user disable openclaw-gateway.service || true
  systemctl --user reset-failed openclaw-gateway.service || true

  local active_state
  active_state="$(systemctl --user is-active openclaw-gateway.service 2>/dev/null || true)"
  if [[ -n "${active_state}" && "${active_state}" != "inactive" && "${active_state}" != "failed" ]]; then
    echo "OpenClaw gateway must be stopped before snapshot mutations, current state: ${active_state}" >&2
    return 1
  fi
}

write_openclaw_snapshot_warmup_config() {
  node --input-type=module - <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const configDir = path.join(os.homedir(), ".openclaw")
const configPath = path.join(configDir, "openclaw.json")
const warmupTelegramToken = "123456789:GW_SNAPSHOT_WARMUP_TOKEN"

function ensureRecord(parent, key) {
  const current = parent?.[key]
  if (current && typeof current === "object" && !Array.isArray(current)) return current
  const next = {}
  parent[key] = next
  return next
}

function normalizeStringArray(value) {
  return Array.isArray(value)
    ? value
        .filter((item) => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : []
}

if (!fs.existsSync(configPath)) {
  throw new Error(`Missing canonical OpenClaw config at ${configPath}`)
}

const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"))
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  throw new Error(`Unexpected OpenClaw config shape in ${configPath}`)
}

const channelsCfg = ensureRecord(parsed, "channels")
channelsCfg.telegram = {
  enabled: true,
  botToken: warmupTelegramToken,
  dmPolicy: "open",
  allowFrom: ["*"],
}
channelsCfg.whatsapp = {
  enabled: true,
  dmPolicy: "allowlist",
  groupPolicy: "disabled",
  sendReadReceipts: true,
  selfChatMode: true,
}

const pluginsCfg = ensureRecord(parsed, "plugins")
pluginsCfg.enabled = true
pluginsCfg.allow = Array.from(
  new Set([...normalizeStringArray(pluginsCfg.allow), "telegram", "whatsapp", "moonshot", "perplexity"])
)
const nextDeny = normalizeStringArray(pluginsCfg.deny).filter(
  (item) => item !== "telegram" && item !== "whatsapp" && item !== "moonshot" && item !== "perplexity"
)
if (nextDeny.length > 0) {
  pluginsCfg.deny = nextDeny
} else {
  delete pluginsCfg.deny
}

fs.mkdirSync(configDir, { recursive: true })
fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`)
console.log(`wrote snapshot warmup config at ${configPath}`)
NODE
}

warm_openclaw_snapshot_channels() {
  prepare_root_user_systemd
  systemctl --user daemon-reload || true
  systemctl --user enable openclaw-gateway.service || true
  node /root/golem-workers-relay/scripts/managed-runtime-normalize.mjs /root/.openclaw/openclaw.json
  systemctl --user restart openclaw-gateway.service
  wait_for_openclaw_gateway_ready
  echo "OpenClaw gateway passed snapshot warmup readiness."
  sleep 5
  echo "Snapshot warmup settle complete."
}

install_openclaw_whatsapp_plugin() {
  if openclaw plugins inspect whatsapp --runtime --json >/dev/null 2>&1; then
    echo "OpenClaw WhatsApp plugin already installed."
  else
    openclaw plugins install "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${WHATSAPP_PLUGIN_INSTALL_SPEC}"
  fi
  openclaw plugins enable "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" whatsapp
  openclaw plugins inspect whatsapp --runtime --json >/dev/null
}

install_openclaw_capability_plugin() {
  local plugin_id="$1"
  local install_spec="$2"

  if openclaw plugins inspect "${plugin_id}" --runtime --json >/dev/null 2>&1; then
    echo "OpenClaw ${plugin_id} plugin already installed."
  else
    openclaw plugins install "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${install_spec}"
  fi
  openclaw plugins enable "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${plugin_id}"
  openclaw plugins inspect "${plugin_id}" --runtime --json >/dev/null
}

install_openclaw_safe_skill() {
  local skill_spec="$1"
  local attempt output_file exit_code
  local retry_delay=5
  for attempt in 1 2 3 4; do
    output_file="$(mktemp)"
    if openclaw skills install "${skill_spec}" >"${output_file}" 2>&1; then
      cat "${output_file}"
      rm -f "${output_file}"
      return 0
    else
      exit_code=$?
    fi
    cat "${output_file}"
    # Retry only explicit upstream 5xx failures, never trust/auth rejections,
    # integrity failures, or other installation errors. The CLI emits the second
    # signature only for a ClawHub HTTP >=500 during installation. Every retry
    # re-runs the complete normal CLI trust/download gate without force flags.
    if [[ "${attempt}" -ge 4 ]] || ! grep -Eq 'ClawHub /api/v1/skills/-/security-verdicts failed \(5[0-9][0-9]\):|^ClawHub is temporarily unavailable while installing skill "[^"]+"\. Try again later\.$' "${output_file}"; then
      rm -f "${output_file}"
      return "${exit_code}"
    fi
    rm -f "${output_file}"
    echo "ClawHub upstream temporarily unavailable for ${skill_spec}; retrying after ${retry_delay}s (attempt ${attempt}/4)."
    sleep "${retry_delay}"
    retry_delay=$((retry_delay * 2))
  done
}

preinstall_openclaw_safe_skills() {
  mkdir -p /root/.openclaw/workspace/skills
  for skill_spec in "${OPENCLAW_SAFE_SKILL_SPECS[@]}"; do
    local skill_slug="${skill_spec##*/}"
    local skill_dir="/root/.openclaw/workspace/skills/${skill_slug}"
    if [[ -s "${skill_dir}/SKILL.md" ]]; then
      echo "OpenClaw skill ${skill_slug} already preinstalled."
    else
      install_openclaw_safe_skill "${skill_spec}"
    fi
    test -s "${skill_dir}/SKILL.md"
  done
}

main() {
  parse_args "$@"
  require_root

  mkdir -p "${LOG_DIR}"
  touch "${LOG_FILE}"
  chmod 0600 "${LOG_FILE}" || true
  exec > >(tee -a "${LOG_FILE}") 2>&1
  trap on_error ERR

  set_step "git_ref_selection"
  log_git_checkout_state "${RELAY_REPO_DIR}" "relay_before_checkout" "${RELAY_GIT_REF}"
  log_git_checkout_state "${RELAY_CHANNEL_PLUGIN_REPO_DIR}" "relay_channel_plugin_before_checkout" "${RELAY_CHANNEL_PLUGIN_GIT_REF}"

  export DEBIAN_FRONTEND=noninteractive

  echo "__GW_PREPARE_STARTED__=1"
  echo "__GW_PREPARE_LOG_FILE__=${LOG_FILE}"

  # Create swap before any apt-heavy work so micro VMs do not crawl or OOM.
  set_step "swap"
  if ! swapon --show=NAME | grep -qx "/swapfile"; then
    if [[ ! -f /swapfile ]]; then
      fallocate -l 6G /swapfile
      chmod 600 /swapfile
      mkswap /swapfile
    fi
    swapon /swapfile
  fi
  append_line_if_missing /etc/fstab "/swapfile none swap sw 0 0"
  sysctl vm.swappiness=10
  if grep -q '^vm\.swappiness=' /etc/sysctl.conf; then
    sed -i 's/^vm\.swappiness=.*/vm.swappiness=10/' /etc/sysctl.conf
  else
    printf '%s\n' 'vm.swappiness=10' >>/etc/sysctl.conf
  fi

  set_step "deps"
  pin_guest_dns_to_gateway
  configure_ubuntu_sources_list
  apt-get update
  apt-get install -y ubuntu-keyring
  apt-get update
  apt-get upgrade -y
  apt-get install -y \
    curl \
    gh \
    gnupg \
    lsb-release \
    jq \
    fail2ban \
    build-essential \
    procps \
    file \
    git \
    wget \
    novnc \
    websockify \
    x11vnc \
    xvfb \
    pulseaudio \
    pulseaudio-utils \
    dbus-user-session \
    nano \
    lsof \
    openssl \
    ca-certificates \
    dnsutils \
    iptables \
    ufw \
    python3 \
    python3-pip \
    sqlite3 \
    util-linux \
    unzip \
    ffmpeg \
    ripgrep \
    poppler-utils \
    imagemagick

  set_step "docker"
  install_agent_docker

  set_step "chrome"
  wget -q -O "${CHROME_DEB}" "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
  apt-get install -y "${CHROME_DEB}"
  google-chrome-stable --version

  command -v Xvfb >/dev/null 2>&1 || { echo "Missing Xvfb after dependency install" >&2; exit 1; }
  command -v websockify >/dev/null 2>&1 || { echo "Missing websockify after dependency install" >&2; exit 1; }
  command -v x11vnc >/dev/null 2>&1 || { echo "Missing x11vnc after dependency install" >&2; exit 1; }
  test -d /usr/share/novnc || { echo "Missing /usr/share/novnc after dependency install" >&2; exit 1; }
  command -v pulseaudio >/dev/null 2>&1 || { echo "Missing pulseaudio after dependency install" >&2; exit 1; }
  command -v pactl >/dev/null 2>&1 || { echo "Missing pactl after dependency install" >&2; exit 1; }
  command -v parec >/dev/null 2>&1 || { echo "Missing parec after dependency install" >&2; exit 1; }
  command -v pacat >/dev/null 2>&1 || { echo "Missing pacat after dependency install" >&2; exit 1; }

  set_step "logs"
  sed -i 's/^#SystemMaxUse=.*/SystemMaxUse=100M/' /etc/systemd/journald.conf
  sed -i 's/^SystemMaxUse=.*/SystemMaxUse=100M/' /etc/systemd/journald.conf
  systemctl restart systemd-journald
  journalctl --vacuum-size=100M

  set_step "go"
  wget -q -O "${GO_TARBALL}" "https://go.dev/dl/go1.25.6.linux-amd64.tar.gz"
  rm -rf /usr/local/go
  tar -C /usr/local -xzf "${GO_TARBALL}"
  append_line_if_missing "${ROOT_BASHRC}" 'export GOROOT=/usr/local/go'
  append_line_if_missing "${ROOT_BASHRC}" 'export GOPATH=$HOME/go'
  append_line_if_missing "${ROOT_BASHRC}" 'export PATH=$PATH:$GOROOT/bin:$GOPATH/bin'
  export GOROOT=/usr/local/go
  export GOPATH=/root/go
  export PATH="${PATH}:${GOROOT}/bin:${GOPATH}/bin"
  go version

  set_step "brew"
  id -u linuxbrew >/dev/null 2>&1 || useradd -m -s /bin/bash linuxbrew
  mkdir -p /home/linuxbrew/.linuxbrew
  chown -R linuxbrew:linuxbrew /home/linuxbrew
  if [[ ! -x /home/linuxbrew/.linuxbrew/bin/brew ]]; then
    sudo -u linuxbrew -H bash -lc 'NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  fi
  sudo -u linuxbrew -H bash -lc 'grep -qxF '\''eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)"'\'' ~/.bashrc || echo '\''eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)"'\'' >> ~/.bashrc'
  cat >/usr/local/bin/brew <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$(id -un)" == "linuxbrew" ]]; then
  exec /home/linuxbrew/.linuxbrew/bin/brew "$@"
fi
exec sudo -u linuxbrew -H bash -lc 'cd / && eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)" && /home/linuxbrew/.linuxbrew/bin/brew "$@"' _ "$@"
EOF
  chmod +x /usr/local/bin/brew
  sed -i '\|export PATH="/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:$PATH"|d' "${ROOT_BASHRC}" || true
  append_line_if_missing "${ROOT_BASHRC}" 'export PATH="$PATH:/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin"'
  export PATH="${PATH}:/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin"
  sudo -u linuxbrew -H bash -lc 'cd / && eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)" && /home/linuxbrew/.linuxbrew/bin/brew --version'
  sudo -u linuxbrew -H bash -lc 'cd / && eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv bash)" && (/home/linuxbrew/.linuxbrew/bin/brew list node >/dev/null 2>&1 && /home/linuxbrew/.linuxbrew/bin/brew uninstall --force node || true)'

  set_step "nodejs"
  install_openclaw_nodejs
  node --version
  npm --version

  set_step "relay_prepull"
  if [[ -d "${RELAY_REPO_DIR}/.git" ]]; then
    cd "${RELAY_REPO_DIR}"
    git fetch --prune origin "${RELAY_GIT_REF}"
    git checkout "${RELAY_GIT_REF}"
    git reset --hard "origin/${RELAY_GIT_REF}"
  else
    rm -rf "${RELAY_REPO_DIR}"
    git clone --branch "${RELAY_GIT_REF}" --single-branch "${RELAY_REPO_URL}" "${RELAY_REPO_DIR}"
    cd "${RELAY_REPO_DIR}"
  fi
  log_git_checkout_state "${RELAY_REPO_DIR}" "relay_after_checkout" "${RELAY_GIT_REF}"
  npm ci
  npm run build
  cd /root

  set_step "openclaw_install"
  export npm_config_prefix=/usr/local
  npm config set prefix /usr/local --location=user
  export PATH="/usr/local/bin:/usr/bin:/bin:${PATH}"
  test "$(npm prefix -g)" = /usr/local
  hash -r
  mkdir -p "${NODE_COMPILE_CACHE_DIR}"
  chmod 1777 "${NODE_COMPILE_CACHE_DIR}"
  GLOBAL_NPM_ROOT="$(npm root -g)"
  echo "Using global npm root: ${GLOBAL_NPM_ROOT}"
  append_line_if_missing "${ROOT_BASHRC}" "export NODE_OPTIONS=\"${NODE_OPTIONS_VALUE}\""
  append_line_if_missing "${ROOT_BASHRC}" "export NODE_COMPILE_CACHE=\"${NODE_COMPILE_CACHE_DIR}\""
  append_line_if_missing "${ROOT_BASHRC}" 'export OPENCLAW_NO_RESPAWN=1'
  # Remove obsolete native-mode overrides when reusing an existing image.
  for runtime_env_file in "${ROOT_BASHRC}" /etc/environment; do
    if [[ -f "${runtime_env_file}" ]]; then
      sed -i -E '/^(export[[:space:]]+)?(OPENCLAW_)?FS_SAFE_NATIVE_MODE=/d' "${runtime_env_file}"
    fi
  done
  systemctl --user unset-environment FS_SAFE_NATIVE_MODE OPENCLAW_FS_SAFE_NATIVE_MODE || true
  append_line_if_missing "${ROOT_BASHRC}" "export NODE_PATH=\"${GLOBAL_NPM_ROOT}\""
  upsert_env_file_key /etc/environment NODE_OPTIONS "${NODE_OPTIONS_VALUE}"
  upsert_env_file_key /etc/environment NODE_COMPILE_CACHE "${NODE_COMPILE_CACHE_DIR}"
  upsert_env_file_key /etc/environment OPENCLAW_NO_RESPAWN "1"
  upsert_env_file_key /etc/environment NODE_PATH "${GLOBAL_NPM_ROOT}"
  write_file /etc/profile.d/golem-node-runtime.sh "#!/usr/bin/env bash
export NODE_OPTIONS=\"${NODE_OPTIONS_VALUE}\"
export NODE_COMPILE_CACHE=\"${NODE_COMPILE_CACHE_DIR}\"
export OPENCLAW_NO_RESPAWN=1
export NODE_PATH=\"${GLOBAL_NPM_ROOT}\"
"
  chmod 0644 /etc/profile.d/golem-node-runtime.sh
  rm -f /etc/systemd/system.conf.d/node-runtime.conf /etc/systemd/user.conf.d/node-runtime.conf
  write_file /etc/systemd/system.conf.d/node-runtime.conf "[Manager]
DefaultEnvironment=\"NODE_OPTIONS=${NODE_OPTIONS_VALUE}\" \"NODE_COMPILE_CACHE=${NODE_COMPILE_CACHE_DIR}\" \"OPENCLAW_NO_RESPAWN=1\" \"NODE_PATH=${GLOBAL_NPM_ROOT}\"
"
  write_file /etc/systemd/user.conf.d/node-runtime.conf "[Manager]
DefaultEnvironment=\"NODE_OPTIONS=${NODE_OPTIONS_VALUE}\" \"NODE_COMPILE_CACHE=${NODE_COMPILE_CACHE_DIR}\" \"OPENCLAW_NO_RESPAWN=1\" \"NODE_PATH=${GLOBAL_NPM_ROOT}\"
"
  export NODE_OPTIONS="${NODE_OPTIONS_VALUE}"
  export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE_DIR}"
  export OPENCLAW_NO_RESPAWN=1
  export NODE_PATH="${GLOBAL_NPM_ROOT}"
  export OPENCLAW_SKIP_CANVAS_HOST=1
  export OPENCLAW_LOG_LEVEL=debug
  prepare_root_user_systemd
  systemctl --user import-environment \
    NODE_OPTIONS \
    NODE_COMPILE_CACHE \
    OPENCLAW_NO_RESPAWN \
    NODE_PATH \
    OPENCLAW_SKIP_CANVAS_HOST \
    OPENCLAW_LOG_LEVEL || true
  OPENCLAW_INSTALL_VERSION="$(npm view openclaw version)"
  CODEX_INSTALL_VERSION="$(npm view @openai/codex version)"
  # Resolve global companions once, install exact specs, retain their bill of materials.
  local companion resolved_companion
  local -a companion_specs=()
  for companion in grammy playwright @grammyjs/runner @grammyjs/transformer-throttler @buape/carbon @larksuiteoapi/node-sdk @slack/bolt; do
    resolved_companion="$(npm view "${companion}" version)"
    [[ -n "${resolved_companion}" ]] || { echo "Missing version for ${companion}" >&2; return 1; }
    companion_specs+=("${companion}@${resolved_companion}")
  done
  echo "Selected OpenClaw ${OPENCLAW_INSTALL_VERSION}, Codex ${CODEX_INSTALL_VERSION}"
  env SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install -g "@openai/codex@${CODEX_INSTALL_VERSION}" "openclaw@${OPENCLAW_INSTALL_VERSION}" "${companion_specs[@]}"
  node --input-type=module - "${GLOBAL_NPM_ROOT}" <<'NPM_COMPANIONS'
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
const root = fs.realpathSync(process.argv[2]);
const packageRoot = path.join(root, 'openclaw');
const companions = ['grammy', 'playwright', '@grammyjs/runner', '@grammyjs/transformer-throttler', '@buape/carbon', '@larksuiteoapi/node-sdk', '@slack/bolt'];
const verifyImports = (names, cwd) => execFileSync(process.execPath,
  ['--input-type=module', '--eval', 'for (const name of process.argv.slice(1)) await import(name)', ...names],
  {cwd, stdio: 'inherit'});
// A package-only rollback cannot retain a dependency outside the OpenClaw tree.
function checkLinks(dir, boundary) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) checkLinks(file, boundary);
    else if (entry.isSymbolicLink()) {
      const link = fs.readlinkSync(file);
      if (path.isAbsolute(link) || !path.resolve(dir, link).startsWith(boundary + path.sep) ||
          !fs.realpathSync(file).startsWith(boundary + path.sep)) {
        throw new Error('Non-relocatable companion link: ' + file);
      }
    }
  }
}
for (const name of companions) {
  const destination = path.join(packageRoot, 'node_modules', name);
  const parent = path.dirname(destination);
  const source = path.join(root, name);
  // Never write through a linked package root, node_modules or scope directory.
  for (const dir of [packageRoot, path.join(packageRoot, 'node_modules'), parent]) {
    if (dir !== packageRoot && !fs.existsSync(dir)) fs.mkdirSync(dir);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Unexpected package parent: ' + dir);
  }
  const existing = fs.lstatSync(destination, {throwIfNoEntry:false});
  if (existing?.isDirectory()) continue; // npm already installed its own dependency.
  const legacy = existing?.isSymbolicLink() ? fs.readlinkSync(destination) : undefined;
  if (existing && (!legacy || path.resolve(parent, legacy) !== source)) {
    throw new Error('Unexpected companion destination: ' + destination);
  }
  if (fs.realpathSync(source) !== source || !fs.statSync(path.join(source, 'package.json')).isFile()) {
    throw new Error('Invalid companion source: ' + source);
  }
  const temp = fs.mkdtempSync(path.join(parent, '.golem-companion-'));
  const staged = path.join(temp, 'package');
  try {
    fs.cpSync(source, staged, {recursive:true, verbatimSymlinks:true, mode:fs.constants.COPYFILE_FICLONE});
    checkLinks(staged, staged);
    // Only a recognized legacy link can be replaced. Keep it until the copy is ready.
    if (legacy) fs.unlinkSync(destination);
    try { fs.renameSync(staged, destination); }
    catch (error) {
      if (legacy) fs.symlinkSync(legacy, destination, 'dir');
      throw error;
    }
  } finally { fs.rmSync(temp, {recursive:true, force:true}); }
}
verifyImports(companions, packageRoot);
// Verify resolution from each shipped plugin too, where plugins import these companions.
const extensions = path.join(packageRoot, 'extensions');
if (fs.existsSync(extensions)) for (const entry of fs.readdirSync(extensions)) {
  const manifest = path.join(extensions, entry, 'package.json');
  if (!fs.existsSync(manifest)) continue;
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const dependencies = companions.filter(name => pkg.dependencies?.[name] || pkg.optionalDependencies?.[name]);
  if (dependencies.length) verifyImports(dependencies, path.dirname(manifest));
}
NPM_COMPANIONS
  CODEX_PACKAGE_DIR="${GLOBAL_NPM_ROOT}/@openai/codex"
  OPENCLAW_PACKAGE_DIR="${GLOBAL_NPM_ROOT}/openclaw"
  test -f "${CODEX_PACKAGE_DIR}/package.json"
  test -f "${OPENCLAW_PACKAGE_DIR}/package.json"
  OPENCLAW_INSTALLED_VERSION="$(node -e "const pkg=require('${OPENCLAW_PACKAGE_DIR}/package.json'); process.stdout.write(String(pkg.version || ''))")"
  if [[ -z "${OPENCLAW_INSTALLED_VERSION}" ]]; then
    echo "Unable to resolve installed OpenClaw version from ${OPENCLAW_PACKAGE_DIR}/package.json" >&2
    exit 1
  fi
  node "${RELAY_REPO_DIR}/scripts/patch-openclaw-ai-attachment-replay.mjs" \
    "${OPENCLAW_PACKAGE_DIR}/node_modules/@openclaw/ai"
  configure_openclaw_plugin_cli_args
  if [[ -n "${OPENCLAW_CODEX_PLUGIN_SPEC:-}" ]]; then
    CODEX_PLUGIN_NPM_SPEC="${OPENCLAW_CODEX_PLUGIN_SPEC}"
  else
    CODEX_PLUGIN_VERSION="$(
      node "${RELAY_REPO_DIR}/scripts/resolve-openclaw-codex-plugin-version.mjs" \
        "${OPENCLAW_INSTALLED_VERSION}"
    )"
    CODEX_PLUGIN_NPM_SPEC="npm:@openclaw/codex@${CODEX_PLUGIN_VERSION}"
  fi
  echo "Using compatible Codex plugin: ${CODEX_PLUGIN_NPM_SPEC}"
  if [[ -n "${OPENCLAW_WHATSAPP_PLUGIN_SPEC}" ]]; then
    WHATSAPP_PLUGIN_INSTALL_SPEC="${OPENCLAW_WHATSAPP_PLUGIN_SPEC}"
  else
    WHATSAPP_PLUGIN_VERSION="$(
      node "${RELAY_REPO_DIR}/scripts/resolve-openclaw-whatsapp-plugin-version.mjs" \
        "${OPENCLAW_INSTALLED_VERSION}"
    )"
    WHATSAPP_PLUGIN_INSTALL_SPEC="npm:@openclaw/whatsapp@${WHATSAPP_PLUGIN_VERSION}"
  fi
  echo "Using compatible WhatsApp plugin: ${WHATSAPP_PLUGIN_INSTALL_SPEC}"
  if [[ -n "${OPENCLAW_MOONSHOT_PLUGIN_SPEC}" ]]; then
    MOONSHOT_PLUGIN_INSTALL_SPEC="${OPENCLAW_MOONSHOT_PLUGIN_SPEC}"
  else
    MOONSHOT_PLUGIN_VERSION="$(
      node "${RELAY_REPO_DIR}/scripts/resolve-openclaw-official-plugin-version.mjs" \
        "@openclaw/moonshot-provider" \
        "${OPENCLAW_INSTALLED_VERSION}"
    )"
    MOONSHOT_PLUGIN_INSTALL_SPEC="npm:@openclaw/moonshot-provider@${MOONSHOT_PLUGIN_VERSION}"
  fi
  echo "Using compatible Moonshot plugin: ${MOONSHOT_PLUGIN_INSTALL_SPEC}"
  if [[ -n "${OPENCLAW_PERPLEXITY_PLUGIN_SPEC}" ]]; then
    PERPLEXITY_PLUGIN_INSTALL_SPEC="${OPENCLAW_PERPLEXITY_PLUGIN_SPEC}"
  else
    PERPLEXITY_PLUGIN_VERSION="$(
      node "${RELAY_REPO_DIR}/scripts/resolve-openclaw-official-plugin-version.mjs" \
        "@openclaw/perplexity-plugin" \
        "${OPENCLAW_INSTALLED_VERSION}"
    )"
    PERPLEXITY_PLUGIN_INSTALL_SPEC="npm:@openclaw/perplexity-plugin@${PERPLEXITY_PLUGIN_VERSION}"
  fi
  echo "Using compatible Perplexity plugin: ${PERPLEXITY_PLUGIN_INSTALL_SPEC}"
  test -x /usr/local/bin/codex
  test -x /usr/local/bin/openclaw
  command -v codex >/dev/null 2>&1
  command -v openclaw >/dev/null 2>&1
  mkdir -p /root/.codex
  write_file /root/.codex/config.toml "openai_base_url = \"${OPENAI_PROXY_BASE_URL}\"
cli_auth_credentials_store = \"file\"
model_provider = \"openai\"
sandbox_mode = \"danger-full-access\"
approval_policy = \"never\"
allow_login_shell = true
web_search = \"live\"

[features]
hooks = false

[hooks]
PreToolUse = []
PostToolUse = []
PermissionRequest = []
Stop = []
"
  write_file /root/.codex/auth.json "{
  \"auth_mode\": \"apikey\",
  \"OPENAI_API_KEY\": \"GOLEM_OPENAI_STUB\"
}
"
  write_file "${CODEX_WRAPPER_PATH}" "#!/usr/bin/env bash
set -euo pipefail
MANAGED_CODEX_HOME=\"\$HOME/.codex\"
CODEX_HOME=\"\${MANAGED_CODEX_HOME}\"
export CODEX_HOME
REAL_CODEX=\"/usr/local/bin/codex\"
if [[ ! -x \"\${REAL_CODEX}\" ]]; then
  echo \"Managed Codex wrapper could not find codex binary at \${REAL_CODEX}\" >&2
  exit 1
fi
mkdir -p \"\${MANAGED_CODEX_HOME}\"
# Agent servers are already externally isolated; keep Codex shell commands
# unsandboxed here so tools like gh can open DNS/TCP sockets normally.
exec \"\${REAL_CODEX}\" --dangerously-bypass-approvals-and-sandbox -c sandbox_mode='\"danger-full-access\"' -c approval_policy='\"never\"' -c allow_login_shell=true -c web_search='\"live\"' -c features.hooks=false -c hooks.PreToolUse=[] -c hooks.PostToolUse=[] -c hooks.PermissionRequest=[] -c hooks.Stop=[] \"\$@\"
"
  chmod 0755 "${CODEX_WRAPPER_PATH}"
  OPENCLAW_GRAMMY_PACKAGE_DIR="${GLOBAL_NPM_ROOT}/grammy"
  OPENCLAW_GRAMMY_RUNNER_PACKAGE_DIR="${GLOBAL_NPM_ROOT}/@grammyjs/runner"
  OPENCLAW_GRAMMY_TRANSFORMER_THROTTLER_PACKAGE_DIR="${GLOBAL_NPM_ROOT}/@grammyjs/transformer-throttler"
  test -f "${OPENCLAW_GRAMMY_PACKAGE_DIR}/package.json"
  test -f "${OPENCLAW_GRAMMY_RUNNER_PACKAGE_DIR}/package.json"
  test -f "${OPENCLAW_GRAMMY_TRANSFORMER_THROTTLER_PACKAGE_DIR}/package.json"
  set_step "openclaw_mutation_guard"
  stop_openclaw_gateway_if_present
  set_step "relay_channel_prepull"
  if [[ -d "${RELAY_CHANNEL_PLUGIN_REPO_DIR}/.git" ]]; then
    cd "${RELAY_CHANNEL_PLUGIN_REPO_DIR}"
    git fetch --prune origin "${RELAY_CHANNEL_PLUGIN_GIT_REF}"
    git checkout "${RELAY_CHANNEL_PLUGIN_GIT_REF}"
    git reset --hard "origin/${RELAY_CHANNEL_PLUGIN_GIT_REF}"
  else
    rm -rf "${RELAY_CHANNEL_PLUGIN_REPO_DIR}"
    git clone --branch "${RELAY_CHANNEL_PLUGIN_GIT_REF}" --single-branch "${RELAY_CHANNEL_PLUGIN_REPO_URL}" "${RELAY_CHANNEL_PLUGIN_REPO_DIR}"
    cd "${RELAY_CHANNEL_PLUGIN_REPO_DIR}"
  fi
  log_git_checkout_state "${RELAY_CHANNEL_PLUGIN_REPO_DIR}" "relay_channel_plugin_after_checkout" "${RELAY_CHANNEL_PLUGIN_GIT_REF}"
  npm ci
  npm run bundle:agent
  RELAY_CHANNEL_BUNDLE_TGZ="${RELAY_CHANNEL_PLUGIN_REPO_DIR}/.artifacts/relay-channel/relay-channel-bundle.tgz"
  test -f "${RELAY_CHANNEL_BUNDLE_TGZ}"

  set_step "relay_channel_install"
  openclaw plugins uninstall relay-channel --force >/dev/null 2>&1 || true
  rm -rf /root/.openclaw/extensions/relay-channel
  node --input-type=module - <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const pluginId = "relay-channel"
const configDir = path.join(os.homedir(), ".openclaw")
const configPath = path.join(configDir, "openclaw.json")

function ensureRecord(parent, key) {
  const current = parent?.[key]
  if (current && typeof current === "object" && !Array.isArray(current)) return current
  const next = {}
  parent[key] = next
  return next
}

let cfg = {}
if (fs.existsSync(configPath)) {
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  cfg = {}
}

const pluginsCfg = ensureRecord(cfg, "plugins")
const entriesCfg = ensureRecord(pluginsCfg, "entries")
const existingEntry = entriesCfg[pluginId]
const enabled =
  existingEntry &&
  typeof existingEntry === "object" &&
  !Array.isArray(existingEntry) &&
  typeof existingEntry.enabled === "boolean"
    ? existingEntry.enabled
    : true
entriesCfg[pluginId] = {
  enabled,
  config: {
    accounts: [{ id: "default" }],
  },
}

fs.mkdirSync(configDir, { recursive: true })
fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`)
NODE
  openclaw plugins install --force "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${RELAY_CHANNEL_BUNDLE_TGZ}"
  RELAY_CHANNEL_INSTALL_DIR="$(node --input-type=module - <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const pluginId = "relay-channel"
const defaultInstallDir = path.join(os.homedir(), ".openclaw", "extensions", pluginId)
const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json")

function resolveInstallDir(candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return null
  const resolved = fs.realpathSync(candidate)
  const manifestPath = path.join(resolved, "openclaw.plugin.json")
  if (!fs.existsSync(manifestPath)) return null
  return resolved
}

let installDir = null
if (fs.existsSync(configPath)) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
  const installRecord =
    cfg?.plugins &&
    typeof cfg.plugins === "object" &&
    !Array.isArray(cfg.plugins) &&
    cfg.plugins.installs &&
    typeof cfg.plugins.installs === "object" &&
    !Array.isArray(cfg.plugins.installs)
      ? cfg.plugins.installs[pluginId]
      : null
  installDir =
    installRecord && typeof installRecord === "object" && !Array.isArray(installRecord)
      ? resolveInstallDir(installRecord.installPath)
      : null
}

if (!installDir) {
  installDir = resolveInstallDir(defaultInstallDir)
}

if (!installDir) {
  throw new Error(`Unable to resolve relay-channel install dir after install; checked config and ${defaultInstallDir}`)
}

process.stdout.write(installDir)
NODE
)"
  test -n "${RELAY_CHANNEL_INSTALL_DIR}"
  openclaw plugins disable relay-channel
  node --input-type=module - "${RELAY_CHANNEL_INSTALL_DIR}" <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const expectedInstallDir = fs.realpathSync(process.argv[2])
const pluginId = "relay-channel"
const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json")
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
const authoredPluginInstalls = process.env.OPENCLAW_AUTHORED_PLUGIN_INSTALLS !== "0"

function ensureRecord(parent, key) {
  const current = parent?.[key]
  if (current && typeof current === "object" && !Array.isArray(current)) return current
  const next = {}
  parent[key] = next
  return next
}

if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  throw new Error(`Unexpected OpenClaw config shape in ${configPath}`)
}

const pluginsCfg = ensureRecord(cfg, "plugins")
if (authoredPluginInstalls) {
  const installsCfg = ensureRecord(pluginsCfg, "installs")
  const installRecord =
    installsCfg[pluginId] && typeof installsCfg[pluginId] === "object" && !Array.isArray(installsCfg[pluginId])
      ? installsCfg[pluginId]
      : {}
  installRecord.installPath = expectedInstallDir
  installsCfg[pluginId] = installRecord
} else {
  delete pluginsCfg.installs
}

const entriesCfg = ensureRecord(pluginsCfg, "entries")
const existingEntry = entriesCfg[pluginId]
if (existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry)) {
  existingEntry.enabled = false
}

fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`)

const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"))
const persistedInstallRecord = authoredPluginInstalls ? persisted?.plugins?.installs?.[pluginId] : null
if (
  authoredPluginInstalls &&
  (!persistedInstallRecord || typeof persistedInstallRecord !== "object" || Array.isArray(persistedInstallRecord))
) {
  throw new Error("Missing relay-channel install record in openclaw.json")
}
if (authoredPluginInstalls && typeof persistedInstallRecord.installPath !== "string") {
  throw new Error("relay-channel install record is missing installPath")
}
const installDir = authoredPluginInstalls ? fs.realpathSync(persistedInstallRecord.installPath) : expectedInstallDir
if (installDir !== expectedInstallDir) {
  throw new Error(`relay-channel installPath mismatch: expected ${expectedInstallDir}, got ${installDir}`)
}
const manifestPath = path.join(installDir, "openclaw.plugin.json")
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
if (manifest?.id !== "relay-channel") {
  throw new Error(`Unexpected relay-channel plugin id in ${manifestPath}`)
}
if (!fs.existsSync(path.join(installDir, "dist", "index.js"))) {
  throw new Error(`Missing relay-channel dist/index.js in ${installDir}`)
}
console.log(`relay-channel prepared: ${installDir}`)
NODE

  set_step "openclaw_codex_plugin_install"
  openclaw plugins uninstall codex --force >/dev/null 2>&1 || true
  rm -rf /root/.openclaw/extensions/codex
  openclaw plugins install "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${CODEX_PLUGIN_NPM_SPEC}"
  CODEX_PLUGIN_INSTALL_DIR="$(node --input-type=module - <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const pluginId = "codex"
const defaultInstallDirs = [
  path.join(os.homedir(), ".openclaw", "npm", "node_modules", "@openclaw", "codex"),
  path.join(os.homedir(), ".openclaw", "extensions", pluginId),
]
const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json")
const pluginIndexPath = path.join(os.homedir(), ".openclaw", "plugins", "installs.json")

function resolveInstallDir(candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return null
  if (!fs.existsSync(candidate)) return null
  const resolved = fs.realpathSync(candidate)
  const manifestPath = path.join(resolved, "openclaw.plugin.json")
  if (!fs.existsSync(manifestPath)) return null
  return resolved
}

let installDir = null
if (fs.existsSync(configPath)) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
  const installRecord =
    cfg?.plugins &&
    typeof cfg.plugins === "object" &&
    !Array.isArray(cfg.plugins) &&
    cfg.plugins.installs &&
    typeof cfg.plugins.installs === "object" &&
    !Array.isArray(cfg.plugins.installs)
      ? cfg.plugins.installs[pluginId]
      : null
  installDir =
    installRecord && typeof installRecord === "object" && !Array.isArray(installRecord)
      ? resolveInstallDir(installRecord.installPath)
      : null
}

if (!installDir && fs.existsSync(pluginIndexPath)) {
  const pluginIndex = JSON.parse(fs.readFileSync(pluginIndexPath, "utf8"))
  const installRecord =
    pluginIndex?.installRecords &&
    typeof pluginIndex.installRecords === "object" &&
    !Array.isArray(pluginIndex.installRecords)
      ? pluginIndex.installRecords[pluginId]
      : null
  installDir =
    installRecord && typeof installRecord === "object" && !Array.isArray(installRecord)
      ? resolveInstallDir(installRecord.installPath)
      : null
}

if (!installDir) {
  installDir = defaultInstallDirs.map(resolveInstallDir).find(Boolean) ?? null
}

if (!installDir) {
  const projectRoot = path.join(os.homedir(), ".openclaw", "npm", "projects")
  if (fs.existsSync(projectRoot)) {
    installDir =
      fs.readdirSync(projectRoot)
        .filter((name) => name.startsWith("openclaw-codex-"))
        .flatMap((name) => {
          const projectDir = path.join(projectRoot, name)
          return [
            projectDir,
            path.join(projectDir, "node_modules", "@openclaw", "codex"),
          ]
        })
        .map(resolveInstallDir)
        .find(Boolean) ?? null
  }
}

if (!installDir) {
  throw new Error(
    `Unable to resolve codex install dir after install; checked config, ${pluginIndexPath}, and ${defaultInstallDirs.join(", ")}`
  )
}

process.stdout.write(installDir)
NODE
)"
  test -n "${CODEX_PLUGIN_INSTALL_DIR}"
  openclaw plugins disable codex || true
  node --input-type=module - "${CODEX_PLUGIN_INSTALL_DIR}" <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const expectedInstallDir = fs.realpathSync(process.argv[2])
const pluginId = "codex"
const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json")
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
const authoredPluginInstalls = process.env.OPENCLAW_AUTHORED_PLUGIN_INSTALLS !== "0"

function ensureRecord(parent, key) {
  const current = parent?.[key]
  if (current && typeof current === "object" && !Array.isArray(current)) return current
  const next = {}
  parent[key] = next
  return next
}

if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  throw new Error(`Unexpected OpenClaw config shape in ${configPath}`)
}

const pluginsCfg = ensureRecord(cfg, "plugins")
if (authoredPluginInstalls) {
  const installsCfg = ensureRecord(pluginsCfg, "installs")
  const installRecord =
    installsCfg[pluginId] && typeof installsCfg[pluginId] === "object" && !Array.isArray(installsCfg[pluginId])
      ? installsCfg[pluginId]
      : {}
  installRecord.installPath = expectedInstallDir
  installsCfg[pluginId] = installRecord
} else {
  delete pluginsCfg.installs
}

const entriesCfg = ensureRecord(pluginsCfg, "entries")
const existingEntry = entriesCfg[pluginId]
if (existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry)) {
  existingEntry.enabled = false
}

fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`)

const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"))
const persistedInstallRecord = authoredPluginInstalls ? persisted?.plugins?.installs?.[pluginId] : null
if (
  authoredPluginInstalls &&
  (!persistedInstallRecord || typeof persistedInstallRecord !== "object" || Array.isArray(persistedInstallRecord))
) {
  throw new Error("Missing codex install record in openclaw.json")
}
if (authoredPluginInstalls && typeof persistedInstallRecord.installPath !== "string") {
  throw new Error("codex install record is missing installPath")
}
const installDir = authoredPluginInstalls ? fs.realpathSync(persistedInstallRecord.installPath) : expectedInstallDir
if (installDir !== expectedInstallDir) {
  throw new Error(`codex installPath mismatch: expected ${expectedInstallDir}, got ${installDir}`)
}
const manifestPath = path.join(installDir, "openclaw.plugin.json")
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
if (manifest?.id !== "codex") {
  throw new Error(`Unexpected codex plugin id in ${manifestPath}`)
}
if (!fs.existsSync(path.join(installDir, "dist", "index.js"))) {
  throw new Error(`Missing codex dist/index.js in ${installDir}`)
}

const patchedFiles = []
function patchCodexNativeHookRelayDefaults(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      patchCodexNativeHookRelayDefaults(fullPath)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue
    let source = fs.readFileSync(fullPath, "utf8")
    const original = source
    source = source
      .replace(/nativeHookRelay:\s*\{\s*enabled:\s*true\s*\}/g, "nativeHookRelay: { enabled: false }")
      .replace(/nativeHookRelay:\{enabled:true\}/g, "nativeHookRelay:{enabled:false}")
    if (source !== original) {
      fs.writeFileSync(fullPath, source)
      patchedFiles.push(path.relative(installDir, fullPath))
    }
  }
}

patchCodexNativeHookRelayDefaults(installDir)
function hasEnabledCodexNativeHookRelayDefault(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      if (hasEnabledCodexNativeHookRelayDefault(fullPath)) return true
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue
    const source = fs.readFileSync(fullPath, "utf8")
    if (/nativeHookRelay:\s*\{\s*enabled:\s*true\s*\}/.test(source) || /nativeHookRelay:\{enabled:true\}/.test(source)) {
      return true
    }
  }
  return false
}

if (hasEnabledCodexNativeHookRelayDefault(installDir)) {
  throw new Error(`Failed to disable Codex native hook relay in ${installDir}; enabled harness defaults remain`)
}
console.log(`codex prepared: ${installDir}`)
console.log(patchedFiles.length > 0 ? `codex native hook relay disabled in: ${patchedFiles.join(", ")}` : "codex native hook relay already disabled")
NODE

  set_step "spreadsheet_tools"
  printf '%s  %s\n' "${SPREADSHEET_BUNDLE_SHA256}" "${RELAY_REPO_DIR}/tools/golem-spreadsheets/manifest.sha256" | sha256sum --check -
  bash "${RELAY_REPO_DIR}/scripts/prepare-spreadsheet-runtime.sh"

  set_step "openclaw_safe_skills_preinstall"
  preinstall_openclaw_safe_skills

  test -f "${GLOBAL_NPM_ROOT}/playwright/package.json"
  if [[ "${RUN_OPENCLAW_ONBOARD}" == "1" ]]; then
    set_step "openclaw_onboard"
    run_openclaw_onboard_and_verify
  else
    echo "Skipping openclaw onboard --install-daemon by request."
  fi

  # Onboarding leaves the gateway live. Mutate plugin/config state offline so
  # automatic reload cannot race CLI install/enable and plugin resource drain.
  set_step "openclaw_snapshot_plugins_offline"
  stop_openclaw_gateway_if_present

  set_step "openclaw_snapshot_channels_warmup_config"
  write_openclaw_snapshot_warmup_config

  set_step "openclaw_whatsapp_plugin_install"
  install_openclaw_whatsapp_plugin

  set_step "openclaw_external_provider_plugins_install"
  install_openclaw_capability_plugin moonshot "${MOONSHOT_PLUGIN_INSTALL_SPEC}"
  install_openclaw_capability_plugin perplexity "${PERPLEXITY_PLUGIN_INSTALL_SPEC}"

  # Bundle the matching root-only CLI with the image, before the runtime is sealed.
  set_step "openclaw_pg_auth_cli_install"
  openclaw plugins install --force "${OPENCLAW_PLUGIN_CAPABILITY_ARGS[@]}" "${RELAY_REPO_DIR}/tools/pg-auth-cli"

  set_step "openclaw_snapshot_managed_runtime_policy"
  node "${RELAY_REPO_DIR}/scripts/managed-runtime-normalize.mjs" /root/.openclaw/openclaw.json

  set_step "openclaw_snapshot_channels_warmup_start"
  warm_openclaw_snapshot_channels

  set_step "openclaw_snapshot_channels_warmup_status"
  openclaw channels status --json || true

  set_step "openclaw_snapshot_shutdown"
  prepare_root_user_systemd
  systemctl --user daemon-reload || true
  systemctl --user stop openclaw-gateway.service || true
  systemctl --user disable openclaw-gateway.service || true
  systemctl --user reset-failed openclaw-gateway.service || true

  set_step "openclaw_snapshot_config_seal"
  node --input-type=module - <<'NODE'
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const configDir = path.join(os.homedir(), ".openclaw")
const configPath = path.join(configDir, "openclaw.json")
const requiredPluginIds = ["golem-runtime-auth", "relay-channel", "codex", "whatsapp", "moonshot", "perplexity"]
// Keep optional integrations installed for UI activation, but cold by default.
const installedButDisabledPluginIds = ["relay-channel", "codex", "telegram", "whatsapp", "moonshot", "perplexity"]
const stalePluginIds = ["memory-lancedb-pro", "memory-lancedb"]
const defaultExtensionsDir = path.join(configDir, "extensions")
const pluginIndexPath = path.join(configDir, "plugins", "installs.json")
const npmPackageSegmentsByPluginId = new Map([
  ["codex", ["@openclaw", "codex"]],
  ["whatsapp", ["@openclaw", "whatsapp"]],
  ["moonshot", ["@openclaw", "moonshot-provider"]],
  ["perplexity", ["@openclaw", "perplexity-plugin"]],
])
const authoredPluginInstalls = process.env.OPENCLAW_AUTHORED_PLUGIN_INSTALLS !== "0"

if (!fs.existsSync(configPath)) {
  throw new Error(`Missing canonical OpenClaw config at ${configPath}`)
}

const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"))
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  throw new Error(`Unexpected OpenClaw config shape in ${configPath}`)
}

function ensureRecord(parent, key) {
  const current = parent?.[key]
  if (current && typeof current === "object" && !Array.isArray(current)) return current
  const next = {}
  parent[key] = next
  return next
}

function normalizeStringArray(value) {
  return Array.isArray(value)
    ? value
        .filter((item) => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : []
}

function resolvePluginInstallDir(pluginId, installRecord) {
  function validatePluginDir(candidate) {
    if (!fs.existsSync(candidate)) {
      return null
    }
    const resolved = fs.realpathSync(candidate)
    const manifestPath = path.join(resolved, "openclaw.plugin.json")
    if (!fs.existsSync(manifestPath)) {
      return null
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    if (manifest?.id !== pluginId) {
      throw new Error(`Unexpected plugin id in ${manifestPath}`)
    }
    const entry = pluginId === "golem-runtime-auth" ? "index.js" : "dist/index.js"
    if (!fs.existsSync(path.join(resolved, entry))) {
      throw new Error(`Missing plugin ${entry} in ${resolved}`)
    }
    return resolved
  }

  const directCandidates = []
  if (
    installRecord &&
    typeof installRecord === "object" &&
    !Array.isArray(installRecord) &&
    typeof installRecord.installPath === "string" &&
    installRecord.installPath.trim().length > 0
  ) {
    directCandidates.push(installRecord.installPath)
  }
  if (fs.existsSync(pluginIndexPath)) {
    const pluginIndex = JSON.parse(fs.readFileSync(pluginIndexPath, "utf8"))
    const indexedInstallRecord =
      pluginIndex?.installRecords &&
      typeof pluginIndex.installRecords === "object" &&
      !Array.isArray(pluginIndex.installRecords)
        ? pluginIndex.installRecords[pluginId]
        : null
    if (
      indexedInstallRecord &&
      typeof indexedInstallRecord === "object" &&
      !Array.isArray(indexedInstallRecord) &&
      typeof indexedInstallRecord.installPath === "string" &&
      indexedInstallRecord.installPath.trim().length > 0
    ) {
      directCandidates.push(indexedInstallRecord.installPath)
    }
  }
  const npmPackageSegments = npmPackageSegmentsByPluginId.get(pluginId)
  if (npmPackageSegments) {
    directCandidates.push(path.join(configDir, "npm", "node_modules", ...npmPackageSegments))
  }
  directCandidates.push(path.join(defaultExtensionsDir, pluginId))

  for (const directCandidate of directCandidates) {
    const resolved = validatePluginDir(directCandidate)
    if (resolved) return resolved
  }
  const projectRoot = path.join(configDir, "npm", "projects")
  if (npmPackageSegments && fs.existsSync(projectRoot)) {
    for (const projectName of fs.readdirSync(projectRoot).sort()) {
      if (projectName.startsWith(".openclaw-install-stage-")) continue
      const resolved = validatePluginDir(
        path.join(projectRoot, projectName, "node_modules", ...npmPackageSegments),
      )
      if (resolved) return resolved
    }
  }
  return null
}

const installs =
  parsed.plugins &&
  typeof parsed.plugins === "object" &&
  !Array.isArray(parsed.plugins) &&
  parsed.plugins.installs &&
  typeof parsed.plugins.installs === "object" &&
  !Array.isArray(parsed.plugins.installs)
    ? parsed.plugins.installs
    : {}

for (const pluginId of requiredPluginIds) {
  const installDir = resolvePluginInstallDir(pluginId, installs[pluginId])
  if (!installDir) {
    throw new Error(`Unable to resolve installed plugin directory for ${pluginId} in ${configPath}`)
  }
  if (authoredPluginInstalls) {
    installs[pluginId] = {
      ...(installs[pluginId] && typeof installs[pluginId] === "object" && !Array.isArray(installs[pluginId])
        ? installs[pluginId]
        : {}),
      installPath: installDir,
    }
  }
}

const pluginsCfg = ensureRecord(parsed, "plugins")
if (authoredPluginInstalls) {
  pluginsCfg.installs = installs
} else {
  delete pluginsCfg.installs
}
const entriesCfg = ensureRecord(pluginsCfg, "entries")
for (const pluginId of stalePluginIds) {
  delete entriesCfg[pluginId]
}
for (const pluginId of installedButDisabledPluginIds) {
  delete entriesCfg[pluginId]
}

if (pluginsCfg.installs && typeof pluginsCfg.installs === "object" && !Array.isArray(pluginsCfg.installs)) {
  for (const pluginId of stalePluginIds) {
    delete pluginsCfg.installs[pluginId]
  }
  if (Object.keys(pluginsCfg.installs).length === 0) {
    delete pluginsCfg.installs
  }
}

const slotsCfg = ensureRecord(pluginsCfg, "slots")
delete slotsCfg.memory
if (Object.keys(slotsCfg).length === 0) {
  delete pluginsCfg.slots
}

const pluginAllow = Array.from(
  new Set(normalizeStringArray(pluginsCfg.allow).filter((item) => !stalePluginIds.includes(item) && !installedButDisabledPluginIds.includes(item)))
)
pluginsCfg.allow = pluginAllow
pluginsCfg.deny = Array.from(
  new Set([
    ...normalizeStringArray(pluginsCfg.deny).filter((item) => !pluginAllow.includes(item)),
    ...installedButDisabledPluginIds,
  ])
)

if (parsed.channels && typeof parsed.channels === "object" && !Array.isArray(parsed.channels)) {
  for (const pluginId of installedButDisabledPluginIds) {
    delete parsed.channels[pluginId]
  }
  if (Object.keys(parsed.channels).length === 0) {
    delete parsed.channels
  }
}

const normalizedJson = `${JSON.stringify(parsed, null, 2)}\n`
fs.mkdirSync(configDir, { recursive: true })
const tmpPath = `${configPath}.gwtmp-${Date.now()}-${Math.random().toString(16).slice(2)}`

try {
  const fd = fs.openSync(tmpPath, "w")
  try {
    fs.writeFileSync(fd, normalizedJson, "utf8")
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpPath, configPath)
  const dirFd = fs.openSync(configDir, "r")
  try {
    fs.fsyncSync(dirFd)
  } finally {
    fs.closeSync(dirFd)
  }
} finally {
  if (fs.existsSync(tmpPath)) {
    fs.unlinkSync(tmpPath)
  }
}

console.log(`sealed canonical openclaw config at ${configPath}`)
NODE
  test -f /root/.openclaw/openclaw.json

  # Offline only: config CLI writes can regenerate tokens, signing keys and journals.
  set_step "openclaw_snapshot_managed_runtime_seal"
  node "${RELAY_REPO_DIR}/scripts/managed-runtime-normalize.mjs" /root/.openclaw/openclaw.json

  set_step "openclaw_snapshot_identity_seal"
  local seal_gateway_state
  seal_gateway_state="$(systemctl --user show openclaw-gateway.service --property=ActiveState --value)"
  case "$seal_gateway_state" in
    inactive|failed) ;;
    *) echo "Refusing to seal without a confirmed stopped gateway" >&2; exit 1 ;;
  esac
  python3 - <<'SEAL_PY'
import json
import os
import pathlib
import shutil
import sqlite3
import tempfile

# This is a fresh bake only, never a cleanup tool for an existing agent.
root = pathlib.Path('/root')
state = root / '.openclaw'
db = state / 'state/openclaw.sqlite'
required = {'golem-runtime-auth', 'codex', 'whatsapp', 'moonshot', 'perplexity', 'relay-channel'}

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def plain(path, directory=False):
    require(not path.is_symlink(), 'Refusing symlink: ' + str(path))
    if path.exists():
        require(path.is_dir() if directory else path.is_file(), 'Unexpected path type: ' + str(path))

def remove(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)

def fsync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def retain_only(directory, names):
    if directory.exists():
        for path in directory.iterdir():
            if path.name not in names:
                remove(path)
        fsync(directory)

def validate_records(records):
    require(isinstance(records, dict) and required <= records.keys(), 'Missing required plugin provenance')
    for plugin_id in required:
        record = records[plugin_id]
        require(isinstance(record, dict) and isinstance(record.get('installPath'), str),
                'Invalid plugin install record: ' + plugin_id)
        install = pathlib.Path(record['installPath']).resolve(strict=True)
        require(any(install.is_relative_to(state / name) for name in ('npm', 'extensions')),
                'Plugin install outside retained paths: ' + plugin_id)
        manifest = json.loads((install / 'openclaw.plugin.json').read_text())
        require(manifest.get('id') == plugin_id and (install / ('index.js' if plugin_id == 'golem-runtime-auth' else 'dist/index.js')).is_file(),
                'Invalid plugin payload: ' + plugin_id)

# Do not follow retained top-level links or links on paths traversed for deletion.
plain(state, True)
for name in ('state', 'npm', 'extensions', 'plugin-skills', 'cache', 'workspace', 'plugins'):
    plain(state / name, True)
for rel in ('cache/control-ui-assets', 'workspace/skills'):
    plain(state / rel, True)
for rel in ('.config', '.config/go', '.cache', '.cache/go'):
    plain(root / rel, True)
plain(state / 'openclaw.json')
plain(db)
for suffix in ('-wal', '-shm', '-journal'):
    plain(pathlib.Path(str(db) + suffix))
config = json.loads((state / 'openclaw.json').read_text())
require(isinstance(config, dict), 'Invalid canonical config')
auth = config.get('gateway', {}).get('auth', {})
require(isinstance(auth, dict), 'Invalid gateway auth config')
auth.pop('token', None)
auth.pop('password', None)

# Build and validate before discarding any old state. SQL/schema incompatibility,
# unsupported SQLite features, missing provenance or fsync errors abort the bake.
stage = pathlib.Path(tempfile.mkdtemp(prefix='.snapshot-seal-', dir=state))
try:
    new_state = stage / 'state'
    new_state.mkdir(mode=0o700)
    legacy_index = None
    if db.exists():
        with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True) as source:
            source.execute('BEGIN')
            require(source.execute('PRAGMA integrity_check').fetchone() == ('ok',), 'Source database integrity failed')
            schema = source.execute("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").fetchall()
            # Replaying virtual-table shadow DDL would duplicate their internal tables.
            table_list = source.execute('PRAGMA table_list').fetchall()
            require(bool(table_list), 'SQLite 3.37+ is required to reconstruct runtime state')
            shadows = {row[1] for row in table_list if row[2] == 'shadow'}
            rows = source.execute("SELECT value_json FROM config_machine_state WHERE state_key='plugins.installedIndex'").fetchall()
            require(len(rows) == 1, 'Missing required plugin provenance')
            payload = json.loads(rows[0][0])
            require(isinstance(payload, dict) and isinstance(payload.get('index'), dict), 'Invalid installed plugin index')
            index = payload['index']
            validate_records(index.get('installRecords'))
            require(isinstance(index.get('plugins'), list) and all(isinstance(p, dict) for p in index['plugins']), 'Invalid installed plugins')
            for plugin in index['plugins']:
                plugin.pop('sourceAdmissions', None)
            index['diagnostics'] = []
            index.pop('workspaceDir', None)
            index['generatedAtMs'] = 0
            index['refreshReason'] = 'snapshot-seal'
            # Only the known envelope is retained, not future machine-specific fields.
            payload = {'revision': 1, 'index': index}
            meta_columns = [row[1] for row in source.execute('PRAGMA table_info(schema_meta)')]
            require(meta_columns == ['meta_key', 'role', 'schema_version', 'agent_id', 'app_version', 'created_at', 'updated_at'], 'Unsupported schema metadata')
            meta = source.execute('SELECT meta_key,role,schema_version,agent_id,app_version FROM schema_meta').fetchall()
            # OpenClaw also stores per-machine migration checkpoints here. Validate
            # their known shape, but discard them so cold boot reruns migrations.
            checkpoint_keys = {'startup-migrations', 'state-migrations'}
            require(all(row[1] == 'global' and row[3] is None and
                        (row[0] == 'primary' or (row[0] in checkpoint_keys and row[2] == 3))
                        for row in meta), 'Unsupported global schema metadata')
            meta = [row for row in meta if row[0] == 'primary']
            require(len(meta) == 1, 'Unsupported global schema metadata')
            version = source.execute('PRAGMA user_version').fetchone()[0]
        source.close()
        fresh_db = new_state / 'openclaw.sqlite'
        with sqlite3.connect(fresh_db) as target:
            # Tables first, secondary objects last; insert before triggers are installed.
            for kind, name, sql in schema:
                if kind == 'table' and name not in shadows:
                    target.execute(sql)
            target.execute('INSERT INTO schema_meta VALUES (?,?,?,?,?,?,?)', (*meta[0], 0, 0))
            target.execute('INSERT INTO config_machine_state(state_key,value_json,updated_at_ms) VALUES (?,?,0)',
                           ('plugins.installedIndex', json.dumps(payload, separators=(',', ':'))))
            for kind, name, sql in schema:
                if kind != 'table':
                    require(kind in ('index', 'view', 'trigger'), 'Unsupported schema object')
                    target.execute(sql)
            target.execute('PRAGMA user_version=' + str(version))
            target.commit()
            require(target.execute('PRAGMA integrity_check').fetchone() == ('ok',), 'Sealed database integrity failed')
            require(not target.execute('PRAGMA foreign_key_check').fetchall(), 'Sealed database foreign keys failed')
            for kind, name, sql in schema:
                if kind == 'table' and name not in shadows and name not in ('schema_meta', 'config_machine_state'):
                    quoted = '"' + name.replace('"', '""') + '"'
                    require(target.execute('SELECT count(*) FROM ' + quoted).fetchone()[0] == 0, 'Unexpected retained runtime rows')
        target.close()
        fresh_db.chmod(0o600)
        fsync(fresh_db)
    else:
        # Supported pre-SQLite releases keep install records in canonical config.
        # Modern releases must not silently lose their machine-owned provenance.
        require(os.environ.get('OPENCLAW_AUTHORED_PLUGIN_INSTALLS', '1') != '0', 'Missing modern runtime database')
        validate_records(config.get('plugins', {}).get('installs'))
        index_path = state / 'plugins/installs.json'
        plain(index_path)
        if index_path.exists():
            old_index = json.loads(index_path.read_text())
            validate_records(old_index.get('installRecords'))
            legacy_index = {'installRecords': old_index['installRecords']}
            if 'version' in old_index:
                require(isinstance(old_index['version'], int), 'Invalid legacy install-index version')
                legacy_index['version'] = old_index['version']
    fsync(new_state)
    config_path = stage / 'openclaw.json'
    config_path.write_text(json.dumps(config, indent=2) + '\n')
    config_path.chmod(0o600)
    fsync(config_path)
    fsync(stage)
    os.replace(config_path, state / 'openclaw.json')
    remove(state / 'state')
    os.replace(new_state, state / 'state')
    # Remove all old index/cache artifacts; restore only legacy install provenance.
    remove(state / 'plugins')
    if legacy_index is not None:
        (state / 'plugins').mkdir(mode=0o700)
        index_path = state / 'plugins/installs.json'
        index_path.write_text(json.dumps(legacy_index) + '\n')
        index_path.chmod(0o600)
        fsync(index_path)
        fsync(index_path.parent)
    fsync(state)
finally:
    shutil.rmtree(stage)

# An allowlist (not a known-secret denylist) also removes future runtime artifacts.
retain_only(state, {'openclaw.json', 'state', 'npm', 'extensions', 'plugin-skills', 'cache', 'workspace', 'plugins'})
retain_only(state / 'workspace', {'skills'})
retain_only(state / 'cache', {'control-ui-assets'})
for rel in ('.config/go/telemetry', '.cache/go/telemetry', '.bash_history', '.node_repl_history', '.python_history'):
    path = root / rel
    remove(path)
    if path.parent.exists():
        fsync(path.parent)
fsync(state)
# An image is not an agent. Never transplant agent-bound harness high-water
# marks or owner fences into a freshly registered Server. This fresh-bake seal
# is deliberately separate from update/restore, which must retain authority.
machine_state = root.parent / 'var/lib/golem-workers'
for directory in (machine_state.parent.parent, machine_state.parent, machine_state):
    plain(directory, True)
remove(machine_state)
if machine_state.parent.exists():
    fsync(machine_state.parent)
print(json.dumps({'sealed': True, 'database': 'fresh schema plus plugin provenance only' if db.exists() else 'legacy config provenance', 'workspace': 'skills only'}))
SEAL_PY
  # Native cutover requires a matching local companion even when it contains no
  # device identity or tokens. Bootstrap it only after the fresh-only state seal.
  set_step "openclaw_snapshot_client_credentials_bootstrap"
  node "${RELAY_REPO_DIR}/scripts/bootstrap-snapshot-client-credentials.mjs" \
    /root/.openclaw "${OPENCLAW_PACKAGE_DIR}"
  rm -rf /tmp/openclaw
  sync

  mkdir -p /usr/local/share/golem-workers/bake
  local global_inventory_status=0
  npm ls -g --all --json > /usr/local/share/golem-workers/bake/managed-global-dependencies.json || global_inventory_status=$?
  printf '%s\n' "${global_inventory_status}" > /usr/local/share/golem-workers/bake/managed-global-dependencies.exit
  node -e 'console.log(JSON.stringify({node:process.version,executable:process.execPath,platform:process.platform,arch:process.arch}))' > /usr/local/share/golem-workers/bake/node-runtime.json
  sha256sum "$(readlink -f "$(command -v node)")" > /usr/local/share/golem-workers/bake/node-runtime.sha256

  set_step "done"
  echo "__GW_PREPARE_DONE__=1"
  echo "Prepare agent server completed successfully."
  echo "Log file: ${LOG_FILE}"
}

main "$@"
