#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: package-cli.sh --version <tag> --os <linux|windows> --arch <x86_64|aarch64> --binary <path> --out-dir <dir>
EOF
  exit 2
}

VERSION=""
TARGET_OS=""
TARGET_ARCH=""
BINARY_PATH=""
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      VERSION="$2"
      shift 2
      ;;
    --os)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      TARGET_OS="$2"
      shift 2
      ;;
    --arch)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      TARGET_ARCH="$2"
      shift 2
      ;;
    --binary)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      BINARY_PATH="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      OUT_DIR="$2"
      shift 2
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
# shellcheck source=scripts/release/common.sh
source "${SCRIPT_DIR}/common.sh"

VERSION="$(normalize_release_version "$VERSION")"
require_license_files "$REPO_ROOT"

case "${TARGET_OS}/${TARGET_ARCH}" in
  linux/x86_64|linux/aarch64)
    ARCHIVE_EXT="tar.gz"
    BINARY_NAME="arction-cli"
    ;;
  windows/x86_64)
    ARCHIVE_EXT="zip"
    BINARY_NAME="arction-cli.exe"
    ;;
  *)
    echo "ERROR: unsupported target '${TARGET_OS}/${TARGET_ARCH}' (supported: linux/x86_64, linux/aarch64, windows/x86_64)" >&2
    exit 1
    ;;
esac

if [[ -z "$BINARY_PATH" || ! -f "$BINARY_PATH" ]]; then
  echo "ERROR: binary not found at '${BINARY_PATH}'" >&2
  exit 1
fi

if [[ -z "$OUT_DIR" ]]; then
  echo "ERROR: --out-dir is required" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_DIR_ABS="$(cd "$OUT_DIR" && pwd)"
ASSET_NAME="arction-cli-${VERSION}-${TARGET_OS}-${TARGET_ARCH}.${ARCHIVE_EXT}"
ARCHIVE_PATH="${OUT_DIR_ABS}/${ASSET_NAME}"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

cp "$BINARY_PATH" "${STAGE_DIR}/${BINARY_NAME}"
if [[ "$TARGET_OS" == "linux" ]]; then
  chmod +x "${STAGE_DIR}/${BINARY_NAME}"
fi

stage_license_files "$REPO_ROOT" "$STAGE_DIR"

if [[ "$ARCHIVE_EXT" == "tar.gz" ]]; then
  (
    cd "$STAGE_DIR"
    tar -czf "$ARCHIVE_PATH" ./*
  )
else
  rm -f "$ARCHIVE_PATH"
  if command -v zip >/dev/null 2>&1; then
    (
      cd "$STAGE_DIR"
      zip -q "$ARCHIVE_PATH" ./*
    )
  elif command -v powershell.exe >/dev/null 2>&1; then
    WIN_STAGE="$(escape_ps_single_quotes "$(to_windows_path "$STAGE_DIR")")"
    WIN_ARCHIVE="$(escape_ps_single_quotes "$(to_windows_path "$ARCHIVE_PATH")")"
    powershell.exe -NoProfile -Command "Compress-Archive -Path '${WIN_STAGE}\*' -DestinationPath '${WIN_ARCHIVE}' -Force"
  elif command -v python3 >/dev/null 2>&1 && python3 -c "import zipfile" >/dev/null 2>&1; then
    PY_STAGE="$STAGE_DIR"
    PY_ARCHIVE="$ARCHIVE_PATH"
    case "$(uname -s)" in
      MINGW*|MSYS*|CYGWIN*)
        PY_STAGE="$(to_windows_path "$STAGE_DIR")"
        PY_ARCHIVE="$(to_windows_path "$ARCHIVE_PATH")"
        ;;
    esac
    python3 - "$PY_STAGE" "$PY_ARCHIVE" <<'PY'
import os
import sys
import zipfile

stage_dir, archive_path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for entry in sorted(os.listdir(stage_dir)):
        full = os.path.join(stage_dir, entry)
        if os.path.isfile(full):
            zf.write(full, arcname=entry)
PY
  else
    echo "ERROR: no zip archiver found (need zip, powershell.exe, or python3)" >&2
    exit 1
  fi
fi

echo "Packaged ${ARCHIVE_PATH}"
