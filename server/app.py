"""Planner backend for the Zombie Terrain Editor.

Serves the static editor from the parent directory (same origin, no CORS)
and exposes the solve/trace API. One solve runs at a time in a worker
thread; the browser polls /api/jobs/<id>.

Run:  pip install -r requirements.txt && python app.py
Then open http://localhost:8000
"""
import ipaddress
import json
import os
import threading
import time
import traceback
import urllib.parse
import urllib.request

from flask import Flask, jsonify, request, send_from_directory

import config
import solver
import tracer

app = Flask(__name__)

# jobId -> {"status": "running"|"done"|"error", "progress": str, ...}
jobs = {}
jobs_lock = threading.Lock()


# Origins always allowed, on top of anything ALLOWED_ORIGINS names: the local
# ways of opening the editor on a different port than this server (npx serve,
# Live Server), which is why these headers existed in the first place.
LOCAL_ORIGINS = {
    "http://localhost:8000", "http://127.0.0.1:8000",
    "http://localhost:3000", "http://127.0.0.1:3000",
    "http://localhost:5500", "http://127.0.0.1:5500",
}


def is_private_origin(origin):
    """True for an http origin whose host is a loopback or private-range IP.

    Serving the editor to a tablet over the LAN (`npx serve` on one port, this
    backend on another) produces an origin like http://10.18.205.55:3000, which
    no fixed list can predict -- the address changes with DHCP. Accepting the
    private ranges is proportionate: to hold such an origin a page must already
    be served from inside the same network, and this backend only listens there.
    Public origins still have to be named explicitly in ALLOWED_ORIGINS.
    """
    try:
        parsed = urllib.parse.urlparse(origin)
        if parsed.scheme != "http" or not parsed.hostname:
            return False
        ip = ipaddress.ip_address(parsed.hostname)
    except ValueError:
        return False  # a hostname rather than a literal IP
    return ip.is_private or ip.is_loopback


def origin_allowed(origin):
    if not origin:
        return False
    return (
        origin in LOCAL_ORIGINS
        or origin in config.ALLOWED_ORIGINS
        or is_private_origin(origin)
    )


@app.after_request
def allow_cross_origin(response):
    """Echo the caller's origin when it is on the allowlist.

    This used to send `*`, which was defensible while the server bound to
    127.0.0.1 and nothing else could reach it. Once the solver is deployed and
    publicly routable, `*` lets any page on the internet spend its CPU, so the
    origin is now matched against config.ALLOWED_ORIGINS (the deployed frontend)
    plus the local development origins above. Vary: Origin keeps caches from
    serving one origin's answer to another.
    """
    origin = request.headers.get("Origin")
    if origin_allowed(origin):
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Planner-Key"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Max-Age"] = "600"
    response.headers["Vary"] = "Origin"
    return response


@app.route("/api/<path:_unused>", methods=["OPTIONS"])
def api_preflight(_unused):
    """Answer CORS preflights. A cross-origin POST carrying X-Planner-Key is not
    a 'simple request', so the browser sends OPTIONS first; without this route
    Flask would 405 it and the real request would never be made."""
    return ("", 204)


# ---------- static editor files ----------

@app.route("/")
def index():
    return send_from_directory(config.EDITOR_DIR, "index.html")


@app.route("/<path:filename>")
def static_files(filename):
    # Bundled OpenStreetMap extracts, so the poster location auto-fills with no
    # network. Constrained to data/osm/*.json rather than opening the tree up.
    if (
        filename.startswith("data/osm/")
        and filename.endswith(".json")
        and ".." not in filename
    ):
        return send_from_directory(config.EDITOR_DIR, filename)
    # Only the editor's own top-level assets; everything else 404s.
    if filename in ("app.js", "planner.js", "wizard.js", "osm.js", "style.css", "index.html"):
        response = send_from_directory(config.EDITOR_DIR, filename)
        # Always revalidate. Without this the browser keeps whatever it cached
        # under `app.js?v=13` forever, so edits to the JS silently don't apply
        # and you end up debugging code that is no longer on disk.
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        return response
    return jsonify({"error": "not found"}), 404


# ---------- API ----------

def cgroup_ram_bytes():
    """Memory ceiling this process actually has, when running in a container.

    os.sysconf("SC_PHYS_PAGES") reports the *host's* RAM inside a container, so
    a 2 GB container would happily claim the host's tens of GB. The
    wizard sizes its "this detail level needs about N GB" warning against this
    number (wzMachineRamGB in wizard.js), so getting it wrong means the UI
    cheerfully waves through a preset that will be OOM-killed.
    """
    for path in ("/sys/fs/cgroup/memory.max",                        # cgroup v2
                 "/sys/fs/cgroup/memory/memory.limit_in_bytes"):     # cgroup v1
        try:
            with open(path) as f:
                raw = f.read().strip()
        except OSError:
            continue
        if raw == "max":
            return None  # unlimited: fall through to the host figure
        try:
            value = int(raw)
        except ValueError:
            continue
        # cgroup v1 reports a huge sentinel rather than "max" when unconstrained
        if 0 < value < (1 << 62):
            return value
    return None


def machine_ram_gb():
    """RAM available to the solver, in GB.

    The browser can't be trusted for this — navigator.deviceMemory is capped at
    8 and rounds to powers of two — but the solver runs right here, so report
    the real number and let the UI size its warnings against it. In a container
    the cgroup ceiling is the real number; on a bare machine it is the host's.
    """
    limited = cgroup_ram_bytes()
    if limited is not None:
        return round(limited / 1e9, 1)
    try:
        return round(
            os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9, 1
        )
    except (ValueError, OSError, AttributeError):
        return None


# ---------- Geocoding proxy ----------
# Browsers can refuse the cross-origin call to Nominatim (Safari's tracking
# prevention and content blockers both do), and Nominatim's usage policy asks
# callers to identify themselves with a real User-Agent, which a browser cannot
# set. Routing the lookup through here fixes both: the page makes a same-origin
# request, and this process sends a proper UA, throttles to the requested
# 1 req/sec, and caches repeats.
GEOCODE_UA = "ZombieTerrainEditor/1.0 (Kenyon College research project)"
_geocode_cache = {}
_geocode_last_call = 0.0
_geocode_lock = threading.Lock()


@app.route("/api/geocode")
def api_geocode():
    global _geocode_last_call
    query = (request.args.get("q") or "").strip()
    if not query:
        return jsonify([])
    key = query.lower()
    if key in _geocode_cache:
        return jsonify(_geocode_cache[key])

    url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
        {"format": "json", "limit": 5, "q": query}
    )
    req = urllib.request.Request(url, headers={"User-Agent": GEOCODE_UA})
    try:
        with _geocode_lock:
            gap = 1.0 - (time.monotonic() - _geocode_last_call)
            if gap > 0:
                time.sleep(gap)  # Nominatim asks for at most one call a second
            with urllib.request.urlopen(req, timeout=20) as upstream:
                data = json.loads(upstream.read().decode("utf-8"))
            _geocode_last_call = time.monotonic()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": f"place lookup failed: {e}"}), 502

    _geocode_cache[key] = data
    return jsonify(data)


# ---------- Overpass proxy ----------
# Terrain now comes from OpenStreetMap's own tags rather than from the colours of
# a rendered basemap, so auto-fill queries Overpass. Same reasoning as the geocode
# proxy above: Overpass does send permissive CORS, but so did Nominatim, and
# Safari's tracking prevention refused that anyway. A same-origin request is what
# actually survives, and this process can send an identifying User-Agent.
#
# The page sends the Overpass QL it built, and this forwards it verbatim. The
# destination is fixed, so the query text selects data and cannot select a host.
OVERPASS_URL = "https://overpass-api.de/api/interpreter"
OVERPASS_UA = GEOCODE_UA
OVERPASS_MAX_QUERY = 20000        # a bbox query is a few hundred bytes
_overpass_cache = {}
_overpass_last_call = 0.0
_overpass_lock = threading.Lock()


@app.route("/api/osm", methods=["POST"])
def api_osm():
    """Relay an Overpass query. Body is the raw Overpass QL."""
    global _overpass_last_call
    query = (request.get_data(as_text=True) or "").strip()
    if not query:
        return jsonify({"error": "empty query"}), 400
    if len(query) > OVERPASS_MAX_QUERY:
        return jsonify({"error": "query too large"}), 413

    if query in _overpass_cache:
        return jsonify(_overpass_cache[query])

    body = urllib.parse.urlencode({"data": query}).encode("utf-8")
    req = urllib.request.Request(
        OVERPASS_URL, data=body, headers={"User-Agent": OVERPASS_UA}
    )
    try:
        with _overpass_lock:
            # Overpass is a shared free service; space out calls rather than
            # hammering it when someone drags the map around.
            gap = 1.0 - (time.monotonic() - _overpass_last_call)
            if gap > 0:
                time.sleep(gap)
            with urllib.request.urlopen(req, timeout=90) as upstream:
                data = json.loads(upstream.read().decode("utf-8"))
            _overpass_last_call = time.monotonic()
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": f"map data lookup failed: {e}"}), 502

    # Only cache real answers; an empty result is usually a timeout upstream.
    if data.get("elements"):
        _overpass_cache[query] = data
    return jsonify(data)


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


def forget_dropped_jobs(kept_ids):
    """Drop in-memory entries for jobs whose directory has just been deleted.

    `jobs` used to grow for the life of the process -- every finished solve kept
    its stats, traced path and heatmap forever, and the "is a solve running?"
    check below iterates the whole dict. Harmless on a laptop that gets
    restarted; not harmless in a long-lived container with a hard memory cap.
    A job whose files are gone can't serve /api/trace or /api/frames anyway.
    """
    with jobs_lock:
        for job_id in [j for j in jobs if j not in kept_ids]:
            if jobs[job_id].get("status") != "running":
                del jobs[job_id]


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
        kept = solver.cleanup_jobs(keep_ids={job_id})
        forget_dropped_jobs(kept)
    except Exception as e:
        traceback.print_exc()
        with jobs_lock:
            jobs[job_id].update(status="error", error=str(e))


@app.route("/api/solve", methods=["POST"])
def api_solve():
    # Solving is the expensive route, so it is the one behind the key. /api/health
    # stays open because plannerFindBackend() probes it before it knows anything
    # about keys, and the read-only job/frame routes are useless without an id.
    if config.PLANNER_KEY and request.headers.get("X-Planner-Key") != config.PLANNER_KEY:
        return jsonify({"error": "missing or invalid X-Planner-Key"}), 401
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
    app.run(host=config.HOST, port=config.PORT, debug=False)
