#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 5 ]]; then
  echo "Usage: package-desktop.sh <version> <os> <arch> <bundle-dir> <out-dir>" >&2
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
version="$(normalize_release_version "$1")"
platform="$2"
arch="$3"
bundles="$4"
out="$5"
mkdir -p "$out"
shopt -s nullglob

stage_installer() {
  local target="$1" ext="$2"
  local files=("$bundles/$target/"*."$ext")
  if [[ ${#files[@]} != 1 || ! -s "${files[0]}" ]]; then
    echo "Expected exactly one non-empty .$ext installer in $bundles/$target" >&2
    exit 1
  fi
  cp "${files[0]}" "$out/$(desktop_asset_name "$version" "$platform" "$arch" "$ext")"
}

found=false
while read -r os cpu target ext; do
  if [[ "$os" == "$platform" && "$cpu" == "$arch" ]]; then
    stage_installer "$target" "$ext"
    found=true
  fi
done < <(desktop_installers)
if [[ "$found" != true ]]; then
  echo "Unsupported desktop platform: $platform/$arch" >&2
  exit 2
fi
