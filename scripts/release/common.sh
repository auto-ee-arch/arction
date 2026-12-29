#!/usr/bin/env bash
# Shared helpers for arction-cli release packaging and checksum scripts.

REQUIRED_LICENSE_FILES=(LICENSE COMMERCIAL_LICENSE.md)

normalize_release_version() {
  local raw="${1:-}"
  local version="${raw%$'\r'}"
  version="${version#"${version%%[![:blank:]]*}"}"
  version="${version%"${version##*[![:blank:]]}"}"
  local lower_version
  lower_version="$(LC_ALL=C printf '%s' "$version" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  if [[ -z "$version" || "$lower_version" == "latest" ]]; then
    echo "ERROR: release version must be a pinned release tag (e.g. v0.4.0), got '${version}'" >&2
    return 1
  fi
  if ! ( export LC_ALL=C; [[ "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ && "$version" != *".."* ]] ); then
    echo "ERROR: release version '${version}' contains disallowed characters" >&2
    return 1
  fi
  if ( export LC_ALL=C; [[ "$version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?([+-].+)?$ ]] ); then
    version="v${version}"
  fi
  printf '%s' "$version"
}

# Resolve the package version label for release.yml triggers:
# - workflow_dispatch: explicit input version takes precedence
# - branch push (e.g. main): <branch>-<7-char-sha> (e.g. main-a1b2c3d)
# - tag push (e.g. v2.4.0): the normalized tag
resolve_workflow_version() {
  local input_version="${1:-}"
  local ref_name="${2:-}"
  local ref_type="${3:-}"
  local commit_sha="${4:-}"

  if [[ -n "$input_version" ]]; then
    normalize_release_version "$input_version"
    return
  fi

  if [[ "$ref_type" == "branch" ]]; then
    local short_sha="${commit_sha:0:7}"
    if ! ( export LC_ALL=C; [[ "$short_sha" =~ ^[0-9a-fA-F]{7}$ ]] ); then
      echo "ERROR: branch build requires a valid commit SHA (at least 7 hex chars), got '${commit_sha}'" >&2
      return 1
    fi
    normalize_release_version "${ref_name}-${short_sha}"
    return
  fi

  normalize_release_version "$ref_name"
}

require_license_files() {
  local repo_root="$1"
  local doc
  for doc in "${REQUIRED_LICENSE_FILES[@]}"; do
    if [[ ! -s "${repo_root}/${doc}" ]]; then
      echo "ERROR: required license file missing or empty at '${repo_root}/${doc}'" >&2
      return 1
    fi
  done
}

stage_license_files() {
  local repo_root="$1"
  local stage_dir="$2"
  require_license_files "$repo_root"
  local doc
  for doc in "${REQUIRED_LICENSE_FILES[@]}"; do
    cp "${repo_root}/${doc}" "${stage_dir}/${doc}"
  done
}

require_desktop_license_bundle() {
  local repo_root="$1"
  local tauri_conf="${repo_root}/apps/desktop/src-tauri/tauri.conf.json"
  if [[ ! -f "$tauri_conf" ]]; then
    echo "ERROR: missing desktop bundle config at '${tauri_conf}'" >&2
    return 1
  fi
  local conf_arg="$tauri_conf"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      conf_arg="$(to_windows_path "$tauri_conf")"
      ;;
  esac
  if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: node is required to validate ${tauri_conf}" >&2
    return 1
  fi
  node - "$conf_arg" "${REQUIRED_LICENSE_FILES[@]}" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [confPath, ...required] = process.argv.slice(2);
const confDir = path.dirname(confPath);
let conf;
try {
  conf = JSON.parse(fs.readFileSync(confPath, "utf8"));
} catch (err) {
  console.error(`ERROR: failed to parse ${confPath}: ${err.message}`);
  process.exit(1);
}
const bundle = conf?.bundle ?? {};
if (!bundle.licenseFile || typeof bundle.licenseFile !== "string") {
  console.error(`ERROR: ${confPath} must configure bundle.licenseFile`);
  process.exit(1);
}
const licenseFilePath = path.resolve(confDir, bundle.licenseFile);
if (!fs.existsSync(licenseFilePath) || fs.statSync(licenseFilePath).size === 0) {
  console.error(`ERROR: bundle.licenseFile target missing or empty at ${licenseFilePath}`);
  process.exit(1);
}
const resources = bundle.resources;
const bundled = new Set();
if (Array.isArray(resources)) {
  for (const entry of resources) {
    if (typeof entry !== "string") continue;
    const resolved = path.resolve(confDir, entry);
    if (fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
      bundled.add(path.basename(resolved));
    }
  }
} else if (resources && typeof resources === "object") {
  for (const [src, dst] of Object.entries(resources)) {
    if (typeof dst !== "string") continue;
    const resolved = path.resolve(confDir, src);
    if (fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
      bundled.add(path.basename(dst));
    }
  }
}
for (const doc of required) {
  if (!bundled.has(doc)) {
    console.error(`ERROR: ${confPath} bundle.resources must include '${doc}'`);
    process.exit(1);
  }
}
JS
}

require_arg_value() {
  local flag="$1"
  local argc="$2"
  if [[ "$argc" -lt 2 ]]; then
    echo "ERROR: missing value for ${flag}" >&2
    usage
  fi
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
