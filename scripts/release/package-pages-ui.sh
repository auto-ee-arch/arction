#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: package-pages-ui.sh --version <tag> --dist-dir <apps/pages/dist> --out-dir <dir>
EOF
  exit 2
}

VERSION=""
DIST_DIR=""
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      VERSION="$2"
      shift 2
      ;;
    --dist-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      DIST_DIR="$2"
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

if [[ -z "$DIST_DIR" || ! -d "$DIST_DIR" ]]; then
  echo "ERROR: built Pages UI directory not found at '${DIST_DIR}'" >&2
  exit 1
fi

if [[ ! -f "${DIST_DIR}/index.html" ]]; then
  echo "ERROR: built Pages UI directory '${DIST_DIR}' is missing index.html" >&2
  exit 1
fi

if [[ -z "$OUT_DIR" ]]; then
  echo "ERROR: --out-dir is required" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
OUT_DIR_ABS="$(cd "$OUT_DIR" && pwd)"
ASSET_NAME="arction-pages-ui-${VERSION}.tar.gz"
ARCHIVE_PATH="${OUT_DIR_ABS}/${ASSET_NAME}"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

cp -R "${DIST_DIR}/." "$STAGE_DIR/"
# Exclude any development placeholder model.json so consumer sites always compile fresh model.json
rm -f "${STAGE_DIR}/model.json"

stage_license_files "$REPO_ROOT" "$STAGE_DIR"

(
  cd "$STAGE_DIR"
  tar -czf "$ARCHIVE_PATH" .
)

echo "Packaged ${ARCHIVE_PATH}"
