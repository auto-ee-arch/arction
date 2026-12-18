#!/usr/bin/env bash
set -euo pipefail

PROJECT_PATH="."
OUT_DIR="_site"
MAX_TAGS="5"
INCLUDE_SCALE="false"
EXTRA_PROJECTS=()

usage() {
  cat <<'EOF'
Usage: arction-build-pages [options]

Assemble a static Arction Web Explorer bundle by combining the prebuilt
relative-path SPA assets with compiled portal data from an Arction project.

Options:
  --project <path>        Primary Arction project directory (default: .)
  --out <dir>             Output directory for static site (default: _site)
  --extra <path>          Additional Arction project directory (repeatable)
  --max-tags <int>        Maximum recent v* release tags to export (default: 5)
  --include-scale         Include synthetic 52-ECU scale benchmark dataset
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      if [[ $# -lt 2 ]]; then
        echo "Error: --project requires a value" >&2
        exit 2
      fi
      PROJECT_PATH="$2"
      shift 2
      ;;
    --out)
      if [[ $# -lt 2 ]]; then
        echo "Error: --out requires a value" >&2
        exit 2
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --extra)
      if [[ $# -lt 2 ]]; then
        echo "Error: --extra requires a value" >&2
        exit 2
      fi
      EXTRA_PROJECTS+=("$2")
      shift 2
      ;;
    --max-tags)
      if [[ $# -lt 2 ]]; then
        echo "Error: --max-tags requires a value" >&2
        exit 2
      fi
      MAX_TAGS="$2"
      shift 2
      ;;
    --include-scale)
      INCLUDE_SCALE="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${OUT_DIR}" || "${OUT_DIR}" == "." || "${OUT_DIR}" == "/" ]]; then
  echo "Error: --out must be a dedicated subdirectory (got '${OUT_DIR}')" >&2
  exit 2
fi

TEMPLATE_DIR="${ARCTION_WEB_EXPLORER_DIST:-/opt/arction/web-explorer-dist}"
if [[ ! -s "${TEMPLATE_DIR}/index.html" ]]; then
  echo "Error: prebuilt Web Explorer bundle not found at ${TEMPLATE_DIR}" >&2
  exit 1
fi

rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"
cp -R "${TEMPLATE_DIR}/." "${OUT_DIR}/"
rm -rf "${OUT_DIR}/data"

CMD=(arction portal-data "${PROJECT_PATH}" --out "${OUT_DIR}/data" --max-tags "${MAX_TAGS}")
for extra in "${EXTRA_PROJECTS[@]}"; do
  if [[ -n "${extra}" ]]; then
    CMD+=(--extra "${extra}")
  fi
done
if [[ "${INCLUDE_SCALE}" == "true" ]]; then
  CMD+=(--include-scale)
fi

"${CMD[@]}"

test -s "${OUT_DIR}/index.html"
test -s "${OUT_DIR}/data/manifest.json"
echo "Built static Arction Pages bundle in ${OUT_DIR}"
