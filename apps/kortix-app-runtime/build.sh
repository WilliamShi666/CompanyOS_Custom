#!/usr/bin/env bash
set -euo pipefail

runtime_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out_dir="${KORTIX_APP_RUNTIME_OUT_DIR:-${runtime_dir}/dist}"

if ! command -v go >/dev/null 2>&1; then
  cat >&2 <<'EOF'
ERROR: Go 1.26+ is required to build Kortix App runtime binaries (kortix-appd-linux-amd64 and caddy-linux-amd64), but 'go' was not found on PATH.
Install Go 1.26+ (https://go.dev/dl/) and run: bash apps/kortix-app-runtime/build.sh
Or provide prebuilt binaries via KORTIX_APPD_BIN_PATH and KORTIX_APP_CADDY_BIN_PATH.
EOF
  exit 1
fi

mkdir -p "${out_dir}"
(
  cd "${runtime_dir}"
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build \
    -buildvcs=false \
    -trimpath \
    -ldflags='-s -w' \
    -o "${out_dir}/kortix-appd-linux-amd64" \
    .
)

# Keep Caddy and its security overrides in a checked-in module. Provider build
# contexts consume this exact staged binary.
(
  cd "${runtime_dir}/caddy"
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build \
    -buildvcs=false \
    -trimpath \
    -ldflags='-s -w' \
    -o "${out_dir}/caddy-linux-amd64" \
    .
)
