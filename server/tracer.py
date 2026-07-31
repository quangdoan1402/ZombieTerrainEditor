"""Path tracing against a solved job's value function.

Port of the fixed trace_path from ZombieModeling's
visualization/ZombiePlannerVisualizer.ipynb (cell "AI BUG FIXED AND
OPTIMIZED VERSION"): forward-in-time steepest descent on the
time-interpolated value function, sampling 360 directions per step.

Conventions (match the solver): value slices are v[k][i][j] with i -> x
(increasing east), j -> y (increasing north); physical coords x = i*h,
y = j*h; k=0 is the solved slice at timeMin.
"""
import json

import numpy as np
from scipy.interpolate import RegularGridInterpolator

N_THETA = 360
TIME_FACTOR = 2  # walking step tau = dtSolver / TIME_FACTOR
MAX_STEPS = 100_000
MAX_PATH_POINTS = 2_000  # response polyline is subsampled beyond this

_THETAS = np.linspace(0, 2 * np.pi, N_THETA, endpoint=False)
_COS = np.cos(_THETAS)
_SIN = np.sin(_THETAS)


def load_job(job_dir):
    with open(job_dir / "meta.json") as f:
        meta = json.load(f)
    n = meta["n"]
    times = np.array(meta["storedTimes"])
    v = np.memmap(
        job_dir / "value.bin", dtype="<f8", mode="r", shape=(len(times), n, n)
    )
    speed = np.loadtxt(job_dir / "speed.csv", delimiter=",")
    target = np.loadtxt(job_dir / "target.csv", delimiter=",") > 0.5
    axis = np.arange(n) * meta["h"]
    return meta, times, v, speed, target, axis


def trace_path(job_dir, start_x, start_y):
    meta, times, v, speed, target, axis = load_job(job_dir)
    n = meta["n"]
    h = meta["h"]
    dt = meta["dtSolver"]
    t_max = times[-1]
    L = axis[-1]

    get_value = RegularGridInterpolator(
        (times, axis, axis), v, bounds_error=False, fill_value=None
    )
    get_speed = RegularGridInterpolator(
        (axis, axis), speed, bounds_error=False, fill_value=None
    )

    def in_target(x, y):
        i = max(0, min(round(x / h), n - 1))
        j = max(0, min(round(y / h), n - 1))
        return bool(target[i, j])

    tau = dt / TIME_FACTOR
    cur_x, cur_y, cur_t = float(start_x), float(start_y), 0.0
    points = [(cur_x, cur_y, cur_t)]
    reached = in_target(cur_x, cur_y)
    truncated = False

    while not reached:
        if len(points) >= MAX_STEPS or cur_t > 3 * t_max:
            truncated = True
            break
        new_t = cur_t + tau
        safe_t = min(new_t, t_max)
        sx = max(0.0, min(cur_x, L))
        sy = max(0.0, min(cur_y, L))
        step = tau * float(get_speed((sx, sy)))

        cand_x = np.clip(cur_x + _COS * step, 0.0, L)
        cand_y = np.clip(cur_y + _SIN * step, 0.0, L)
        queries = np.column_stack(
            (np.full(N_THETA, safe_t), cand_x, cand_y)
        )
        values = get_value(queries)
        best = int(np.argmin(values))

        cur_x, cur_y, cur_t = float(cand_x[best]), float(cand_y[best]), new_t
        points.append((cur_x, cur_y, cur_t))
        reached = in_target(cur_x, cur_y)

    if len(points) > MAX_PATH_POINTS:
        idx = np.linspace(0, len(points) - 1, MAX_PATH_POINTS).round().astype(int)
        points = [points[i] for i in idx]

    return {
        "points": [
            {"x": round(x, 6), "y": round(y, 6), "t": round(t, 6)}
            for x, y, t in points
        ],
        "reachedTarget": reached,
        "arrivalTimeHours": round(points[-1][2], 6) if reached else None,
        "truncated": truncated,
    }


def build_heatmap(job_dir, max_cells=68):
    """Subsampled t=0 value slice (oriented convention), for a canvas overlay."""
    meta, times, v, _speed, target, _axis = load_job(job_dir)
    n = meta["n"]
    s = max(1, -(-n // max_cells))  # ceil division
    slice0 = np.array(v[0, ::s, ::s], dtype=float)
    # Mask unreachable remnants of the LARGE_NUMBER initialization so the
    # color scale reflects real values; send them as null.
    finite = slice0 < 1e20
    vmax = float(slice0[finite].max()) if finite.any() else 0.0
    grid = [
        [round(float(x), 4) if x < 1e20 else None for x in row]
        for row in slice0
    ]
    return {
        "n": slice0.shape[0],
        "field": "value_t0",
        "min": float(slice0[finite].min()) if finite.any() else 0.0,
        "max": vmax,
        "grid": grid,
    }
