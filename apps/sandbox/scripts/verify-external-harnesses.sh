#!/usr/bin/env bash
#
# verify-external-harnesses.sh — verifies the 4 baked external harness binaries
# and both prebaked DeepSeek Harness plugin directories inside the sandbox image.
#
# Usage:
#   verify-external-harnesses.sh [--allow-missing] [--json]
set -euo pipefail

ALLOW_MISSING=false
JSON_MODE=false

usage() {
  cat <<'EOF'
Usage: verify-external-harnesses.sh [--allow-missing] [--json]

Checks all 4 external harness binaries and both prebaked DSH plugin directories:
  - claude  (/opt/kortix/claude/bin/claude)
  - codex   (/opt/kortix/codex/bin/codex)
  - dsh     (/opt/kortix/dsh/bin/dsh)
  - hermes  (/opt/kortix/hermes/venv/bin/hermes)
  - plugins (/opt/kortix/dsh/plugins/{dsh-agent-teams,billion-context})

Options:
  --allow-missing  Exit 0 even when binaries or plugin directories are missing
  --json           Emit a machine-readable JSON summary on stdout
  -h, --help       Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --allow-missing)
      ALLOW_MISSING=true
      shift
      ;;
    --json)
      JSON_MODE=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

CLAUDE_BIN="${KORTIX_CLAUDE_PATH:-/opt/kortix/claude/bin/claude}"
CODEX_BIN="${KORTIX_CODEX_PATH:-/opt/kortix/codex/bin/codex}"
DSH_BIN="${KORTIX_DSH_PATH:-/opt/kortix/dsh/bin/dsh}"
HERMES_BIN="${KORTIX_HERMES_PATH:-/opt/kortix/hermes/venv/bin/hermes}"
DSH_PLUGINS_DIR="${KORTIX_DSH_PLUGINS_DIR:-/opt/kortix/dsh/plugins}"

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\t'/\\t}"
  s="${s//$'\r'/}"
  s="${s//$'\n'/ }"
  printf '%s' "$s"
}

probe_version() {
  local bin="$1"
  local out=""
  if command -v timeout >/dev/null 2>&1; then
    out="$(timeout 5 "$bin" --version </dev/null 2>&1 | head -n 1 || true)"
  else
    out="$("$bin" --version </dev/null 2>&1 | head -n 1 || true)"
  fi
  printf '%s' "$out"
}

missing_count=0
bin_json_entries=()
plugin_json_entries=()
text_lines=()

check_binary() {
  local name="$1"
  local path="$2"
  local present=false
  local executable=false
  local version=""

  if [ -e "$path" ]; then
    present=true
  fi
  if [ -x "$path" ] && [ ! -d "$path" ]; then
    executable=true
    version="$(probe_version "$path")"
  else
    missing_count=$((missing_count + 1))
  fi

  if [ "$executable" = true ]; then
    text_lines+=("PASS  binary:${name}  ${path}${version:+ (${version})}")
  else
    text_lines+=("MISS  binary:${name}  ${path}")
  fi

  bin_json_entries+=("\"${name}\":{\"path\":\"$(json_escape "$path")\",\"present\":${present},\"executable\":${executable},\"version\":\"$(json_escape "$version")\"}")
}

check_plugin() {
  local name="$1"
  local path="${DSH_PLUGINS_DIR}/${name}"
  local present=false
  local readable=false
  local has_manifest=false

  if [ -d "$path" ]; then
    present=true
  fi
  if [ -d "$path" ] && [ -r "$path" ] && [ -x "$path" ]; then
    readable=true
  fi
  if [ -f "${path}/package.json" ]; then
    has_manifest=true
  fi

  if [ "$present" = true ] && [ "$readable" = true ] && [ "$has_manifest" = true ]; then
    text_lines+=("PASS  plugin:${name}  ${path}")
  else
    missing_count=$((missing_count + 1))
    text_lines+=("MISS  plugin:${name}  ${path}")
  fi

  plugin_json_entries+=("\"${name}\":{\"path\":\"$(json_escape "$path")\",\"present\":${present},\"readable\":${readable},\"has_manifest\":${has_manifest}}")
}

check_binary "claude" "$CLAUDE_BIN"
check_binary "codex" "$CODEX_BIN"
check_binary "dsh" "$DSH_BIN"
check_binary "hermes" "$HERMES_BIN"

check_plugin "dsh-agent-teams"
check_plugin "billion-context"

all_ok=false
if [ "$missing_count" -eq 0 ]; then
  all_ok=true
fi

if [ "$JSON_MODE" = true ]; then
  bins_joined="$(IFS=,; printf '%s' "${bin_json_entries[*]}")"
  plugins_joined="$(IFS=,; printf '%s' "${plugin_json_entries[*]}")"
  printf '{"ok":%s,"allow_missing":%s,"missing_count":%d,"binaries":{%s},"plugins":{%s}}\n' \
    "$all_ok" "$ALLOW_MISSING" "$missing_count" "$bins_joined" "$plugins_joined"
else
  for line in "${text_lines[@]}"; do
    printf '%s\n' "$line"
  done
  printf 'Summary: ok=%s missing=%d allow_missing=%s\n' "$all_ok" "$missing_count" "$ALLOW_MISSING"
fi

if [ "$missing_count" -gt 0 ] && [ "$ALLOW_MISSING" = false ]; then
  exit 1
fi
exit 0
