"""Job-directory lifecycle: write inputs, run solver_cli, parse outputs."""
import json
import shutil
import subprocess
import time
from datetime import datetime

import config


def new_job_id():
    return datetime.now().strftime("j%Y%m%d-%H%M%S")


def write_csv(path, rows):
    """rows: list of lists (oriented grid, row i = x/east, col j = y/north)."""
    with open(path, "w") as f:
        f.write("\n".join(",".join(repr(float(v)) for v in row) for row in rows))


def prepare_job(job_id, payload):
    """Create jobs/<id>/ and write request.json plus the five input CSVs."""
    job_dir = config.JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=False)

    with open(job_dir / "request.json", "w") as f:
        json.dump(payload, f)

    n = payload["n"]
    grids = payload["grids"]
    write_csv(job_dir / "initial.csv", grids["initial"])
    write_csv(job_dir / "terrain.csv", grids["terrain"])
    write_csv(job_dir / "speed.csv", grids["speed"])
    write_csv(job_dir / "target.csv", grids["target"])
    # Boundary arrives as a scalar; the solver's array-based constructor
    # wants a full grid, so fill it here.
    b = float(payload["boundaryValue"])
    write_csv(job_dir / "boundary.csv", [[b] * n for _ in range(n)])
    return job_dir


def run_solver(job_dir, payload, on_progress):
    """Run solver_cli synchronously. Returns parsed meta.json.

    Raises RuntimeError with a useful message on any failure.
    """
    n = payload["n"]
    L = float(payload["areaMeters"]) / 1000.0  # km
    t_max = float(payload["timeHorizonHours"])
    kappa = float(payload["kappa"])
    options = payload.get("options", {})
    max_slices = int(options.get("maxStoredSlices", 256))
    write_cost = 1 if options.get("writeCost", True) else 0

    argv = [
        str(config.SOLVER_BIN),
        str(job_dir / "initial.csv"),
        str(job_dir / "boundary.csv"),
        str(job_dir / "speed.csv"),
        str(job_dir / "target.csv"),
        str(job_dir / "terrain.csv"),
        str(n), "0", repr(L), "0", repr(t_max), repr(kappa),
        str(job_dir), str(max_slices), str(write_cost),
    ]

    start = time.monotonic()
    proc = subprocess.Popen(
        argv,
        cwd=str(job_dir),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        # Stream stdout for PROGRESS lines while the solver runs.
        for line in proc.stdout:
            line = line.strip()
            if line.startswith("PROGRESS "):
                on_progress(line[len("PROGRESS "):])
            if time.monotonic() - start > config.SOLVE_TIMEOUT_SECONDS:
                proc.kill()
                raise RuntimeError("Solver timed out")
        proc.wait(timeout=60)
    except Exception:
        proc.kill()
        raise
    if proc.returncode != 0:
        stderr = proc.stderr.read().strip()
        raise RuntimeError(
            f"solver_cli exited with code {proc.returncode}: {stderr or 'no stderr'}"
        )

    meta_path = job_dir / "meta.json"
    if not meta_path.exists():
        raise RuntimeError("Solver finished but wrote no meta.json")
    with open(meta_path) as f:
        meta = json.load(f)
    meta["solveSeconds"] = round(time.monotonic() - start, 1)
    return meta


def cleanup_jobs(keep_ids):
    """Delete all but the newest KEEP_JOBS job dirs (never those in keep_ids).

    Returns the set of job ids whose directories survive, so the caller can drop
    the matching in-memory entries instead of holding them forever.
    """
    if not config.JOBS_DIR.exists():
        return set(keep_ids)
    dirs = sorted(
        (d for d in config.JOBS_DIR.iterdir() if d.is_dir()),
        key=lambda d: d.stat().st_mtime,
        reverse=True,
    )
    kept = set(keep_ids)
    for i, d in enumerate(dirs):
        if i < config.KEEP_JOBS or d.name in keep_ids:
            kept.add(d.name)
        else:
            shutil.rmtree(d, ignore_errors=True)
    return kept


def find_job_dir(job_id):
    """A job dir usable by /api/trace (valid meta.json), or None."""
    # Reject anything that could escape JOBS_DIR
    if not job_id or "/" in job_id or "\\" in job_id or ".." in job_id:
        return None
    d = config.JOBS_DIR / job_id
    if d.is_dir() and (d / "meta.json").exists():
        return d
    return None
