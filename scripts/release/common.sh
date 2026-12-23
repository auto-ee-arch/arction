#!/usr/bin/env bash
# Shared helpers for arction-cli release packaging and checksum scripts.

normalize_release_version() {
  local raw="${1:-}"
  local version
  version="$(printf '%s' "$raw" | tr -d '[:space:]')"
  local lower_version
  lower_version="$(printf '%s' "$version" | tr '[:upper:]' '[:lower:]')"
  if [[ -z "$version" || "$lower_version" == "latest" ]]; then
    echo "ERROR: release version must be a pinned release tag (e.g. v0.1.0), got '${version}'" >&2
    return 1
  fi
  if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-].+)?$ ]]; then
    version="v${version}"
  fi
  printf '%s' "$version"
}

to_windows_path() {
  local input_path="$1"
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$input_path"
  else
    printf '%s' "$input_path"
  fi
}
