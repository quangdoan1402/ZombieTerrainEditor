"""Planner backend for the Zombie Terrain Editor.

Serves the static editor from the parent directory (same origin, no CORS)
and exposes the solve/trace API. One solve runs at a time in a worker
thread; the browser polls /api/jobs/<id>.

Run:  pip install -r requirements.txt && python app.py
Then open http://localhost:8000
"""
import os
import threading
import traceback

from flask import Flask, jsonify, request, send_from_directory

import config
import solver
import tracer

app = Flask(__name__)

# jobId -> {"status": "running"|"done"|"error", "progress": str, ...}
jobs = {}
jobs_lock = threading.Lock()


@app.after_request
def allow_cross_origin(response):
    """Permit the editor to call the API when it is served from elsewhere.

    Opening index.html through `npx serve`, Live Server or a file:// URL puts
    the page on a different origin than this server, so same-origin /api/*
    would hit the static server instead. planner.js falls back to this port;
    these headers let the browser accept the answer. This binds to 127.0.0.1
    only, so the exposure is limited to the local machine.
    """
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return response


# ---------- static editor files ----------

@app.route("/")
def index():
    return send_from_directory(config.EDITOR_DIR, "index.html")


@app.route("/<path:filename>")
def static_files(filename):
    # Only the editor's own top-level assets; everything else 404s.
    if filename in ("app.js", "planner.js", "wizard.js", "style.css", "index.html"):
        return send_from_directory(config.EDITOR_DIR, filename)
    return jsonify({"error": "not found"}), 404


# ---------- API ----------

def machine_ram_gb():
    """Physical RAM of the machine that will run the solver.

    The browser can't be trusted for this — navigator.deviceMemory is capped at
    8 and rounds to powers of two — but the solver runs right here, so report
    the real number and let the UI size its warnings against it.
    """
    try:
        return round(
            os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9, 1
        )
    except (ValueError, OSError, AttributeError):
        return None


@app.route("/api/health")
def health():
    return jsonify(
        {
            "ok": True,
            "binaryFound": config.SOLVER_BIN.exists(),
            "buildHint": config.BUILD_HINT,
            "machineRamGB": machine_ram_gb(),
        }
    )


def validate_solve_payload(p):
    """Returns an error string or None."""
    try:
        n = int(p["n"])
    except (KeyError, TypeError, ValueError):
        return "missing or invalid n"
    if not (2 <= n <= 500):
        return "n out of range [2, 500]"
    if not isinstance(p.get("grids"), dict):
        return "missing grids"
    for name in ("initial", "terrain", "speed", "target"):
        g = p["grids"].get(name)
        if not isinstance(g, list) or len(g) != n or any(
            not isinstance(row, list) or len(row) != n for row in g
        ):
            return f"grid '{name}' is not {n}x{n}"
    try:
        if float(p["areaMeters"]) <= 0:
            return "areaMeters must be positive"
        if float(p["timeHorizonHours"]) <= 0:
            return "timeHorizonHours must be positive"
        float(p["kappa"])
        float(p["boundaryValue"])
    except (KeyError, TypeError, ValueError):
        return "missing or invalid scalar parameter"
    if not any(v > 0.5 for row in p["grids"]["target"] for v in row):
        return "target set is empty — draw a target rectangle first"
    if any(v <= 0 for row in p["grids"]["speed"] for v in row):
        return "speed grid must be strictly positive"
    start = p.get("start")
    if start is not None:
        L = float(p["areaMeters"]) / 1000.0
        try:
            x, y = float(start["x"]), float(start["y"])
        except (KeyError, TypeError, ValueError):
            return "invalid start point"
        if not (0 <= x <= L and 0 <= y <= L):
            return "start point outside the domain"
    return None


def run_job(job_id, payload):
    def on_progress(stage):
        with jobs_lock:
            jobs[job_id]["progress"] = stage

    try:
        job_dir = solver.prepare_job(job_id, payload)
        meta = solver.run_solver(job_dir, payload, on_progress)

        result = {
            "stats": {
                "n": meta["n"],
                "L": float(payload["areaMeters"]) / 1000.0,
                "ntSolver": meta["ntSolver"],
                "dtHours": meta["dtSolver"],
                "storedSlices": len(meta["storedIndices"]),
                "maxSpeedKmh": meta["maxSpeed"],
                "largeNumber": meta.get("largeNumber"),
                "hasFrames": bool(meta.get("hasCost")),
                "solveSeconds": meta["solveSeconds"],
            },
            "path": None,
            "heatmap": None,
        }
        start = payload.get("start")
        if start is not None:
            problem = tracer.check_start(job_dir, start["x"], start["y"])
            if problem:
                result["startWarning"] = problem
            else:
                result["path"] = tracer.trace_path(job_dir, start["x"], start["y"])
        if payload.get("options", {}).get("heatmap", True):
            result["heatmap"] = tracer.build_heatmap(job_dir)

        with jobs_lock:
            jobs[job_id].update(status="done", **result)
        solver.cleanup_jobs(keep_ids={job_id})
    except Exception as e:
        traceback.print_exc()
        with jobs_lock:
            jobs[job_id].update(status="error", error=str(e))


@app.route("/api/solve", methods=["POST"])
def api_solve():
    payload = request.get_json(silent=True)
    if payload is None:
        return jsonify({"error": "invalid JSON body"}), 400
    err = validate_solve_payload(payload)
    if err:
        return jsonify({"error": err}), 400
    if not config.SOLVER_BIN.exists():
        return jsonify(
            {"error": f"solver binary not built — run: {config.BUILD_HINT}"}
        ), 500

    with jobs_lock:
        if any(j["status"] == "running" for j in jobs.values()):
            return jsonify({"error": "a solve is already running"}), 409
        job_id = solver.new_job_id()
        jobs[job_id] = {"status": "running", "progress": "starting"}

    threading.Thread(target=run_job, args=(job_id, payload), daemon=True).start()
    return jsonify({"jobId": job_id}), 202


@app.route("/api/jobs/<job_id>")
def api_job(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None:
            return jsonify({"error": "unknown job"}), 404
        return jsonify({"jobId": job_id, **job})


@app.route("/api/trace", methods=["POST"])
def api_trace():
    payload = request.get_json(silent=True)
    if payload is None:
        return jsonify({"error": "invalid JSON body"}), 400
    job_dir = solver.find_job_dir(payload.get("jobId", ""))
    if job_dir is None:
        return jsonify(
            {"error": "job outputs no longer available — run a new solve"}
        ), 404
    start = payload.get("start")
    try:
        x, y = float(start["x"]), float(start["y"])
    except (KeyError, TypeError, ValueError):
        return jsonify({"error": "invalid start point"}), 400
    try:
        problem = tracer.check_start(job_dir, x, y)
        if problem:
            return jsonify({"error": problem}), 422
        return jsonify({"path": tracer.trace_path(job_dir, x, y)})
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route("/api/frames/<job_id>")
def api_frames(job_id):
    """Downsampled time frames for the playback overlay.

    ?field=cost  (default) zombie density; ?field=value the value function.
    Fetched lazily the first time the user needs them, so the solve response
    itself stays small.
    """
    field = request.args.get("field", "cost")
    if field not in ("cost", "value"):
        return jsonify({"error": "field must be 'cost' or 'value'"}), 400
    job_dir = solver.find_job_dir(job_id)
    if job_dir is None:
        return jsonify(
            {"error": "job outputs no longer available — run a new solve"}
        ), 404
    try:
        frames = tracer.build_frames(job_dir, field=field)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500
    if frames is None:
        return jsonify(
            {"error": f"this solve did not store {field} frames — run a new solve"}
        ), 404
    return jsonify(frames)


if __name__ == "__main__":
    config.JOBS_DIR.mkdir(parents=True, exist_ok=True)
    if not config.SOLVER_BIN.exists():
        print(f"WARNING: solver binary missing. Build it with: {config.BUILD_HINT}")
    app.run(host="127.0.0.1", port=config.PORT, debug=False)
