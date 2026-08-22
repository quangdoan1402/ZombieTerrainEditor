"""Configuration for the ZombieTerrainEditor planner backend.

Every value can be overridden by an environment variable, so the same code runs
unchanged whether the solver is served straight from this machine (the Cloudflare
tunnel setup in scripts/serve-public.sh) or from a container. The defaults are the
local development values, so running `python server/app.py` behaves exactly as it
did before the frontend/backend split.
"""
import os
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
EDITOR_DIR = SERVER_DIR.parent  # index.html / app.js / planner.js / style.css

# The solver CLI is built from the vendored ZombieModeling sources in
# server/native (see server/native/Makefile).
NATIVE_DIR = SERVER_DIR / "native"
SOLVER_BIN = Path(os.environ.get("SOLVER_BIN", NATIVE_DIR / "solver_cli"))
BUILD_HINT = "make -C server/native"

# In the container this points at the mounted volume, so job outputs survive a
# restart -- /api/frames and /api/trace re-read them long after the solve ended.
JOBS_DIR = Path(os.environ.get("JOBS_DIR", SERVER_DIR / "jobs"))
KEEP_JOBS = int(os.environ.get("KEEP_JOBS", "3"))  # newest job dirs kept after each successful solve

# 127.0.0.1 is right for both the plain local run and the tunnel: cloudflared
# connects to localhost from this same machine, so nothing needs to listen on the
# network. Set 0.0.0.0 only if something off-box must reach it directly (a
# container's proxy, or a phone on the same Wi-Fi).
HOST = os.environ.get("PLANNER_HOST", "127.0.0.1")
PORT = int(os.environ.get("PLANNER_PORT", "8000"))

SOLVE_TIMEOUT_SECONDS = int(os.environ.get("SOLVE_TIMEOUT_SECONDS", str(30 * 60)))

# Browser origins allowed to call the API. Empty means "same origin only", which
# is what a local run wants; the deployment sets the Vercel domain here.
ALLOWED_ORIGINS = [
    o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()
]

# When set, /api/solve requires this value in an X-Planner-Key header. It ships
# in the page and is readable in devtools, so it deters other sites and casual
# scripted abuse -- it is not authentication.
PLANNER_KEY = os.environ.get("PLANNER_KEY", "")
