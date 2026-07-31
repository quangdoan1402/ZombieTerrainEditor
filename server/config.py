"""Configuration for the ZombieTerrainEditor planner backend."""
import os
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parent
EDITOR_DIR = SERVER_DIR.parent  # index.html / app.js / planner.js / style.css

# The solver CLI is built from the vendored ZombieModeling sources in
# server/native (see server/native/Makefile).
NATIVE_DIR = SERVER_DIR / "native"
SOLVER_BIN = NATIVE_DIR / "solver_cli"
BUILD_HINT = "make -C server/native"

JOBS_DIR = SERVER_DIR / "jobs"
KEEP_JOBS = 3  # newest job dirs kept after each successful solve

PORT = int(os.environ.get("PLANNER_PORT", "8000"))

SOLVE_TIMEOUT_SECONDS = 30 * 60
