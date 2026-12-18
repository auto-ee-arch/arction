#!/bin/sh
# Run in the dev Compose service, after both production builds in the web service.
set -eu
cd /workspace
test -f /ee-arch-example1/arction.yaml
test -f src/desktop/build/ui/studio.html
test -f src/web-explorer/dist/index.html
work=$(mktemp -d)
cleanup() {
  if [ -n "${http_pid:-}" ]; then kill "$http_pid" 2>/dev/null || true; fi
  if [ -n "${x_pid:-}" ]; then kill "$x_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
if [ -z "${DISPLAY:-}" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y --no-install-recommends nodejs chromium libgtk-3-0 libgbm1 \
    libasound2t64 libnss3 xvfb fonts-liberation fonts-noto-cjk fonts-dejavu-core fonts-noto-core
  export DISPLAY=:77
  Xvfb "$DISPLAY" -screen 0 1680x1050x24 -nolisten tcp &
  x_pid=$!
  sleep 1
fi

# Use the same B2 upgrade, feature scoping and independent reference data as pytest.
PYTHONPATH=tests:src python - "$work" <<'PY'
import sys
from pathlib import Path

from arction.editor.session import ProjectSession
from test_v07_safety_quant import FIX, _call, _copy_b2, _create
from test_v07_variants import _trim_project

base = Path(sys.argv[1])
project = _trim_project(_copy_b2(base), base, constraints="""constraints:
  - id: fcon:adas_requires_hud
    kind: requires
    when: adas
    target: hud
    reason: Driver assistance requires a navigation display.
""")
session = ProjectSession(project)
_create(session, [
    ("safety_mechanisms", "safety/mechanisms.yaml",
     {"id": "smech:ref." + code, "name": code.upper()})
    for code in ("ecc", "lockstep", "ovp")
] + [
    ("fault_scenarios", "safety/scenarios.yaml", {
        "id": "fsc:gateway.power_loss", "name": "Gateway power loss",
        "targets": ["ecu:central_computer_1"], "approved_ftti_ms": 100,
        "fault_type": "power_branch_open",
    })
])
_call(session, "safety.importFmeda", content=(FIX / "fmeda_reference.csv").read_text())
_call(session, "safety.recordFaultRun", scenario_ref="fsc:gateway.power_loss",
      source_kind="bench_hil", content=(FIX / "gateway_loss_bench.json").read_text())
_call(session, "project.save")
(base / "fixture").write_text(str(project))
PY

export ARCTION_EXPORT_COPY="$work/ee-arch-example1"
if [ -n "${ARCTION_SCREENSHOTS:-}" ]; then mkdir -p "$ARCTION_SCREENSHOTS"; fi
cd src/desktop
timeout 120s node smoke.cjs
timeout 120s node v07-wiring-smoke.cjs
timeout 240s node v07-smoke.cjs studio "$(cat "$work/fixture")"
cp -r ../web-explorer/dist "$work/arction"
arction portal-data "$ARCTION_EXPORT_COPY" --out "$work/arction/data" --max-tags 0
python -m http.server 8901 --bind 127.0.0.1 --directory "$work" >"$work/http.log" 2>&1 &
http_pid=$!
sleep 1
timeout 120s node v07-smoke.cjs web http://127.0.0.1:8901/arction/
