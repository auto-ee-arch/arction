#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: package-desktop.sh --version <tag> --os <linux|windows> --arch <x86_64> --bundle-dir <dir> --out-dir <dir>
EOF
  exit 2
}

VERSION=""
TARGET_OS=""
TARGET_ARCH=""
BUNDLE_DIR=""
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
    --bundle-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      BUNDLE_DIR="$2"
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
require_desktop_license_bundle "$REPO_ROOT"

if [[ -z "$TARGET_OS" || -z "$TARGET_ARCH" || -z "$BUNDLE_DIR" || -z "$OUT_DIR" ]]; then
  echo "ERROR: --version, --os, --arch, --bundle-dir, and --out-dir are required" >&2
  usage
fi

mkdir -p "$OUT_DIR"
shopt -s nullglob

stage_installer() {
  local target="$1" ext="$2"
  local files=("$BUNDLE_DIR/$target/"*."$ext")
  if [[ ${#files[@]} != 1 || ! -s "${files[0]}" ]]; then
    echo "Expected exactly one non-empty .$ext installer in $BUNDLE_DIR/$target" >&2
    exit 1
  fi
  cp "${files[0]}" "$OUT_DIR/$(desktop_asset_name "$VERSION" "$TARGET_OS" "$TARGET_ARCH" "$ext")"
}

found=false
while read -r os cpu target ext; do
  ext="${ext%$'\r'}"
  if [[ "$os" == "$TARGET_OS" && "$cpu" == "$TARGET_ARCH" ]]; then
    stage_installer "$target" "$ext"
    found=true
  fi
done < <(desktop_installers | tr -d '\r')
if [[ "$found" != true ]]; then
  echo "Unsupported desktop platform: $TARGET_OS/$TARGET_ARCH" >&2
  exit 2
fi
