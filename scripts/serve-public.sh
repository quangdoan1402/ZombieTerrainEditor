#!/usr/bin/env bash
# Serve the solver to the internet through a Cloudflare quick tunnel.
#
# The editor itself is on Vercel; this exposes the local backend so that page can
# reach it. The solver stays on this machine, which is the point: it runs here
# natively, so nothing depends on the Linux container build.
#
# Usage:
#   PAGE_ORIGIN=https://your-app.vercel.app scripts/serve-public.sh
#
# Ctrl-C stops both the backend and the tunnel.

set -euo pipefail
cd "$(dirname "$0")/.."

PAGE_ORIGIN="${PAGE_ORIGIN:-}"
if [[ -z "$PAGE_ORIGIN" ]]; then
  echo "Set PAGE_ORIGIN to your deployed editor's URL, e.g." >&2
  echo "  PAGE_ORIGIN=https://your-app.vercel.app $0" >&2
  exit 1
fi

for tool in cloudflared; do
  command -v "$tool" >/dev/null || { echo "$tool not found. Install with: brew install $tool" >&2; exit 1; }
done

PYTHON="server/venv/bin/python"
[[ -x "$PYTHON" ]] || { echo "Missing $PYTHON — create the venv first." >&2; exit 1; }

# A fresh key each run. It never touches a file: it is passed to the backend
# through the environment and printed once, in the share link below.
PLANNER_KEY="${PLANNER_KEY:-$(openssl rand -hex 16)}"

LOG_DIR="$(mktemp -d)"
cleanup() {
  echo
  echo "Shutting down…"
  [[ -n "${TUNNEL_PID:-}" ]] && kill "$TUNNEL_PID" 2>/dev/null || true
  [[ -n "${SERVER_PID:-}" ]] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$LOG_DIR"
}
trap cleanup EXIT INT TERM

# Only the deployed page may call the API. The tunnel URL is the *API* origin and
# never appears here; what matters is the origin of the page making the request.
echo "Starting solver backend…"
ALLOWED_ORIGINS="$PAGE_ORIGIN" PLANNER_KEY="$PLANNER_KEY" \
  "$PYTHON" server/app.py > "$LOG_DIR/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 30); do
  curl -fsS -m 1 http://localhost:8000/api/health >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS -m 2 http://localhost:8000/api/health >/dev/null || {
  echo "Backend failed to start:" >&2; cat "$LOG_DIR/server.log" >&2; exit 1; }

echo "Opening Cloudflare tunnel…"
cloudflared tunnel --url http://localhost:8000 > "$LOG_DIR/tunnel.log" 2>&1 &
TUNNEL_PID=$!

TUNNEL_URL=""
for _ in $(seq 60); do
  TUNNEL_URL=$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG_DIR/tunnel.log" | head -1 || true)
  [[ -n "$TUNNEL_URL" ]] && break
  sleep 1
done
[[ -n "$TUNNEL_URL" ]] || { echo "Tunnel did not report a URL:" >&2; cat "$LOG_DIR/tunnel.log" >&2; exit 1; }

# Both the backend URL and the key travel in the link, so the deployed page needs
# no redeploy when the tunnel URL changes on the next run.
SHARE_URL="${PAGE_ORIGIN%/}/?api=${TUNNEL_URL}&key=${PLANNER_KEY}"

echo
echo "──────────────────────────────────────────────────────────────"
echo " Open this on your phone (or make a QR code of it):"
echo
echo "   $SHARE_URL"
echo
echo " Backend : $TUNNEL_URL  (this machine, via the tunnel)"
echo " Editor  : $PAGE_ORIGIN"
echo "──────────────────────────────────────────────────────────────"
command -v qrencode >/dev/null && { echo; qrencode -t ANSIUTF8 "$SHARE_URL"; }
echo
echo "Leave this running. Ctrl-C to stop."
wait $SERVER_PID
