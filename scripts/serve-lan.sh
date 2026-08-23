#!/usr/bin/env bash
# Serve the editor and the solver to other devices on this Wi-Fi.
#
# Nothing leaves the local network, so this works where tunnel hostnames are
# DNS-blocked. It also avoids mixed content: the page and the API are both plain
# HTTP on the same origin, so there is no HTTPS page calling an HTTP backend.
#
# app.py serves the editor itself, so one process covers both and `npx serve` is
# not needed. If you do prefer a separate static server, run it on another port
# and open that page with ?api=http://<this-ip>:8000 -- the backend accepts
# private-range origins, so no extra configuration is required.
#
# Usage:  scripts/serve-lan.sh          Ctrl-C to stop.

set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PLANNER_PORT:-8000}"

# First non-loopback IPv4 this machine actually has on a live interface.
LAN_IP=""
for iface in $(ifconfig -l 2>/dev/null); do
  ip=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
  [[ -n "$ip" ]] && { LAN_IP="$ip"; break; }
done
[[ -n "$LAN_IP" ]] || { echo "No LAN address found -- is Wi-Fi connected?" >&2; exit 1; }

PYTHON="server/venv/bin/python"
[[ -x "$PYTHON" ]] || { echo "Missing $PYTHON -- create the venv first." >&2; exit 1; }

echo "──────────────────────────────────────────────────────────────"
echo " Open this on the iPad (same Wi-Fi):"
echo
echo "   http://$LAN_IP:$PORT/"
echo
echo " Editor and solver are both served from here, so there is no"
echo " separate backend address to configure."
echo "──────────────────────────────────────────────────────────────"
command -v qrencode >/dev/null && { echo; qrencode -t ANSIUTF8 "http://$LAN_IP:$PORT/"; }
echo
echo "If the iPad cannot load it, this network probably isolates clients"
echo "from each other -- try a phone hotspot to confirm."
echo

# 0.0.0.0 rather than the default 127.0.0.1, or nothing off this machine can
# connect. Bound to the local network only; it is not reachable from outside.
PLANNER_HOST=0.0.0.0 exec "$PYTHON" server/app.py
