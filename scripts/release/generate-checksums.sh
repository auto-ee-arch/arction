#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: generate-checksums.sh --version <tag> --dir <dist-dir> [--prefix <arction-cli|arction-pages-ui|arction-desktop>]
EOF
  exit 2
}

VERSION=""
DIST_DIR=""
PREFIX="arction-cli"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      VERSION="$2"
      shift 2
      ;;
    --dir)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      DIST_DIR="$2"
      shift 2
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "ERROR: missing value for $1" >&2; usage; }
      PREFIX="$2"
      shift 2
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/release/common.sh
source "${SCRIPT_DIR}/common.sh"

VERSION="$(normalize_release_version "$VERSION")"

if [[ -z "$DIST_DIR" || ! -d "$DIST_DIR" ]]; then
  echo "ERROR: directory not found: '${DIST_DIR}'" >&2
  exit 1
fi

if [[ -z "$PREFIX" ]]; then
  echo "ERROR: --prefix must not be empty" >&2
  exit 1
fi

CHECKSUMS_FILE="${PREFIX}-${VERSION}-SHA256SUMS.txt"

(
  cd "$DIST_DIR"
  shopt -s nullglob
  candidates=(
    "${PREFIX}-${VERSION}.tar.gz"
    "${PREFIX}-${VERSION}.zip"
    "${PREFIX}-${VERSION}-"*.tar.gz
    "${PREFIX}-${VERSION}-"*.zip
  )
  if [[ "$PREFIX" == arction-desktop ]]; then
    candidates=()
    while read -r platform arch _ ext; do
      ext="${ext%$'\r'}"
      asset="$(desktop_asset_name "$VERSION" "$platform" "$arch" "$ext")"
      if [[ ! -s "$asset" ]]; then
        echo "ERROR: missing or empty installer: $asset" >&2
        exit 1
      fi
      candidates+=("$asset")
    done < <(desktop_installers | tr -d '\r')
  fi
  archives=()
  for candidate in "${candidates[@]}"; do
    if [[ -f "$candidate" ]]; then
      archives+=("$candidate")
    fi
  done
  if [[ ${#archives[@]} -eq 0 ]]; then
    echo "ERROR: no ${PREFIX}-${VERSION}* release archives found in '${DIST_DIR}'" >&2
    exit 1
  fi

  mapfile -t sorted_archives < <(printf '%s\n' "${archives[@]}" | LC_ALL=C sort)

  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${sorted_archives[@]}" > "$CHECKSUMS_FILE"
    sha256sum -c "$CHECKSUMS_FILE" >/dev/null
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${sorted_archives[@]}" > "$CHECKSUMS_FILE"
    shasum -a 256 -c "$CHECKSUMS_FILE" >/dev/null
  else
    echo "ERROR: neither sha256sum nor shasum found" >&2
    exit 1
  fi
)

echo "Generated ${DIST_DIR}/${CHECKSUMS_FILE}"
