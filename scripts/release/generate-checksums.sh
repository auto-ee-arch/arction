#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: generate-checksums.sh --version <tag> --dir <dist-dir>
EOF
  exit 2
}

VERSION=""
DIST_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --dir)
      DIST_DIR="${2:-}"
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

if [[ -z "$DIST_DIR" || ! -d "$DIST_DIR" ]]; then
  echo "ERROR: directory not found: '${DIST_DIR}'" >&2
  exit 1
fi

CHECKSUMS_FILE="arction-cli-${VERSION}-SHA256SUMS.txt"

(
  cd "$DIST_DIR"
  shopt -s nullglob
  archives=(
    "arction-cli-${VERSION}-"*.tar.gz
    "arction-cli-${VERSION}-"*.zip
  )
  if [[ ${#archives[@]} -eq 0 ]]; then
    echo "ERROR: no arction-cli-${VERSION}-* release archives found in '${DIST_DIR}'" >&2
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
