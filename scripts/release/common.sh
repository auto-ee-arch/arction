#!/usr/bin/env bash
# Shared helpers for arction-cli release packaging and checksum scripts.

normalize_release_version() {
  local raw="${1:-}"
  local version="$raw"
  version="${version#"${version%%[![:blank:]]*}"}"
  version="${version%"${version##*[![:blank:]]}"}"
  local lower_version
  lower_version="$(printf '%s' "$version" | tr '[:upper:]' '[:lower:]')"
  if [[ -z "$version" || "$lower_version" == "latest" ]]; then
    echo "ERROR: release version must be a pinned release tag (e.g. v0.4.0), got '${version}'" >&2
    return 1
  fi
  if [[ ! "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ || "$version" == *".."* ]]; then
    echo "ERROR: release version '${version}' contains disallowed characters" >&2
    return 1
  fi
  if [[ "$version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?([+-].+)?$ ]]; then
    version="v${version}"
  fi
  printf '%s' "$version"
}

require_license_files() {
  local repo_root="$1"
  local doc
  for doc in LICENSE COMMERCIAL_LICENSE.md; do
    if [[ ! -s "${repo_root}/${doc}" ]]; then
      echo "ERROR: required license file missing or empty at '${repo_root}/${doc}'" >&2
      return 1
    fi
  done
}

to_windows_path() {
  local input_path="$1"
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$input_path"
  else
    printf '%s' "$input_path"
  fi
}

# Preserve the original tag for asset names. Tauri needs a numeric version
# even for legacy tags. For non-numeric tags retain tauri.conf.json's version.
desktop_version_config() {
  local tag="$1"
  if [[ "$tag" =~ ^v?(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))?(\.(0|[1-9][0-9]*))?([-+].+)?$ ]]; then
    printf '{"version":"%s.%s.%s"}\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]:-0}" "${BASH_REMATCH[5]:-0}"
  else
    printf '{}\n'
  fi
}

# One row per required desktop installer, shared by Tauri, staging and checksums.
# Columns are OS, architecture, Tauri bundle target and asset extension.
desktop_installers() {
  printf '%s\n' \
    'linux x86_64 appimage AppImage' \
    'linux x86_64 deb deb' \
    'windows x86_64 msi msi' \
    'windows x86_64 nsis exe'
}

desktop_asset_name() {
  printf 'arction-desktop-%s-%s-%s.%s\n' "$1" "$2" "$3" "$4"
}
