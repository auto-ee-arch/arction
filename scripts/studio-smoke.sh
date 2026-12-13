#!/bin/sh
# Run inside the dev container after building the renderer in the web service.
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends nodejs libgtk-3-0 libgbm1 libasound2t64 libnss3 xvfb fonts-liberation
cd /workspace/src/desktop
export DISPLAY=:77
Xvfb "$DISPLAY" -screen 0 1680x1050x24 -nolisten tcp &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
sleep 1
timeout 120s node smoke.cjs
