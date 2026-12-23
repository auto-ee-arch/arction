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
      VERSION="${2:-}"
      shift 2
      ;;
    --os)
      TARGET_OS="${2:-}"
      shift 2
      ;;
    --arch)
      TARGET_ARCH="${2:-}"
      shift 2
      ;;
    --binary)
      BINARY_PATH="${2:-}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      ;;
  esac
done

VERSION="$(printf '%s' "$VERSION" | tr -d '[:space:]')"
if [[ -z "$VERSION" || "$VERSION" == "latest" ]]; then
  echo "ERROR: --version must be a pinned release tag (e.g. v0.1.0), got '${VERSION}'" >&2
  exit 1
fi
if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-].+)?$ ]]; then
  VERSION="v${VERSION}"
fi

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

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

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

for doc in LICENSE COMMERCIAL_LICENSE.md; do
  if [[ -f "${REPO_ROOT}/${doc}" ]]; then
    cp "${REPO_ROOT}/${doc}" "${STAGE_DIR}/${doc}"
  fi
done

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
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$STAGE_DIR" "$ARCHIVE_PATH" <<'PY'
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
  elif command -v powershell.exe >/dev/null 2>&1; then
    WIN_STAGE="$(cygpath -w "$STAGE_DIR" 2>/dev/null || printf '%s' "$STAGE_DIR")"
    WIN_ARCHIVE="$(cygpath -w "$ARCHIVE_PATH" 2>/dev/null || printf '%s' "$ARCHIVE_PATH")"
    powershell.exe -NoProfile -Command "Compress-Archive -Path '${WIN_STAGE}\*' -DestinationPath '${WIN_ARCHIVE}' -Force"
  else
    echo "ERROR: no zip archiver found (need zip, python3, or powershell.exe)" >&2
    exit 1
  fi
fi

(
  cd "$OUT_DIR_ABS"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$ASSET_NAME" > "${ASSET_NAME}.sha256"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$ASSET_NAME" > "${ASSET_NAME}.sha256"
  else
    echo "ERROR: neither sha256sum nor shasum found" >&2
    exit 1
  fi
)

echo "Packaged ${ARCHIVE_PATH}"
