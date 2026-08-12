"""Path tracing and field rendering against a solved job.

trace_path is a port of the fixed trace_path from ZombieModeling's
visualization/ZombiePlannerVisualizer.ipynb: forward-in-time steepest descent
on the time-interpolated value function, sampling 360 directions per step.

Conventions (match the solver): value slices are v[k][i][j] with i -> x
(increasing east), j -> y (increasing north); physical coords x = i*h,
y = j*h; k=0 is the solved slice at timeMin.

Trustworthiness test
--------------------
The HJB terminal condition uses a finite stand-in for +infinity
(meta["largeNumber"], chosen per run as max(runningCost) * time span). A
monotone upwind scheme forms convex combinations, so for a while after the
reachability front arrives a node's value is a *mixture* of the true value and
that constant -- a numerical transition layer.

Trust is decided by *reachability*, not by value magnitude or rate of change.
Both of those were measured to be unreliable: a physical value can move by up
to ~1.2 * dt * max(cost) per step (the speed*|grad v| term dominates, not the
cost term), so any rate threshold tight enough to reject transition-layer
values also rejects legitimate ones, and vice versa -- the workable factor
differs per problem. Instead we compute the true minimal travel time tau(x) to
the target by Dijkstra on the speed field, which needs no tuning:

  tau > T                      -> genuinely unreachable within the deadline
  T - BURN_OFF_STEPS*dt < tau  -> reachable, but reached too late for the
                                  terminal constant to have decayed away
  otherwise                    -> trustworthy

BURN_OFF_STEPS is empirical (~10-20 steps suffice with the dynamic, modest
largeNumber; a static 1e32 needed 60-85). It only affects the colorbar range;
start-point rejection uses the exact tau > T test.
"""
import json

import numpy as np
from scipy.interpolate import RegularGridInterpolator
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import dijkstra

N_THETA = 360
TIME_FACTOR = 2  # walking step tau = dtSolver / TIME_FACTOR
MAX_STEPS = 100_000
MAX_PATH_POINTS = 2_000  # response polyline is subsampled beyond this
BURN_OFF_STEPS = 20
LOG_DECADES = 4  # density color scale spans this many decades below the peak

# 16-connected neighbourhood: the knight moves cut the grid-anisotropy error in
# the computed travel time from 6.4% (8-connected) to 2.0%, for ~10% more time.
_NEIGHBOUR_OFFSETS = [
    (1, 0), (0, 1), (1, 1), (1, -1),
    (1, 2), (2, 1), (1, -2), (2, -1),
]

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


def travel_time(job_dir):
    """Minimal time (hours) from each cell to the target, cached per job.

    Dijkstra on the 16-connected grid with edge weight = geometric length /
    average speed along the edge, from a virtual source joined to every target
    cell at zero cost. Grid anisotropy makes this a ~2% over-estimate, which is
    the conservative direction for a reachability test.
    """
    cache = job_dir / "travel_time.npy"
    if cache.exists():
        return np.load(cache)

    with open(job_dir / "meta.json") as f:
        meta = json.load(f)
    h = meta["h"]
    n = meta["n"]
    speed = np.loadtxt(job_dir / "speed.csv", delimiter=",")
    target = np.loadtxt(job_dir / "target.csv", delimiter=",") > 0.5

    N = n * n
    idx = np.arange(N).reshape(n, n)
    inv_speed = (1.0 / np.maximum(speed, 1e-9)).ravel()
    rows, cols, weights = [], [], []
    for di, dj in _NEIGHBOUR_OFFSETS:
        a = idx[max(0, -di):n - max(0, di), max(0, -dj):n - max(0, dj)].ravel()
        b = idx[max(0, di):n - max(0, -di), max(0, dj):n - max(0, -dj)].ravel()
        w = h * np.hypot(di, dj) * 0.5 * (inv_speed[a] + inv_speed[b])
        rows += [a, b]
        cols += [b, a]
        weights += [w, w]
    tgt = idx[target].ravel()
    rows.append(np.full(tgt.size, N))
    cols.append(tgt)
    weights.append(np.zeros(tgt.size))

    graph = coo_matrix(
        (np.concatenate(weights), (np.concatenate(rows), np.concatenate(cols))),
        shape=(N + 1, N + 1),
    ).tocsr()
    tau = dijkstra(graph, directed=True, indices=N)[:N].reshape(n, n)
    np.save(cache, tau)
    return tau


def trusted_mask(meta, tau):
    """True where v[0] is a trustworthy physical value (see module docstring)."""
    span = meta["timeMax"] - meta["timeMin"]
    margin = BURN_OFF_STEPS * meta["dtSolver"]
    cap = meta["maxRunningCost"] * span
    return tau <= max(0.0, span - margin), cap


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
        queries = np.column_stack((np.full(N_THETA, safe_t), cand_x, cand_y))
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


def check_start(job_dir, start_x, start_y):
    """None if the start point is usable, else an explanatory message.

    Tracing from a genuinely unreachable node wanders for 100k steps before
    giving up, so refuse it up front -- and report the deadline that *would*
    work, which is the number the user actually needs.
    """
    with open(job_dir / "meta.json") as f:
        meta = json.load(f)
    n = meta["n"]
    h = meta["h"]
    span = meta["timeMax"] - meta["timeMin"]
    i = max(0, min(round(start_x / h), n - 1))
    j = max(0, min(round(start_y / h), n - 1))

    tau = travel_time(job_dir)[i, j]
    if not np.isfinite(tau):
        return (
            "Start point is cut off from the target (no route exists at any "
            "time horizon)."
        )
    if tau > span:
        return (
            f"Start point cannot reach the target within T = {span:g} h — it "
            f"needs at least {tau:.2f} h of travel time. Increase the time "
            "horizon, or start closer to the target."
        )
    return None


def build_heatmap(job_dir, max_cells=68):
    """Subsampled t=0 value slice for a canvas overlay.

    Unsettled cells (unreachable, or still inside the numerical transition
    layer) are sent as null so the client renders them blank and the color
    scale is set by physical values only.
    """
    meta, times, v, _speed, _target, _axis = load_job(job_dir)
    n = meta["n"]
    s = max(1, -(-n // max_cells))  # ceil division
    slice0 = np.asarray(v[0], dtype=float)[::s, ::s]
    trusted, cap = trusted_mask(meta, travel_time(job_dir))
    ok = (trusted & (np.asarray(v[0], dtype=float) <= cap))[::s, ::s]

    if ok.any():
        vmin = float(slice0[ok].min())
        vmax = float(slice0[ok].max())
    else:
        vmin, vmax = 0.0, 0.0

    grid = [
        [round(float(val), 4) if good else None for val, good in zip(row, ok_row)]
        for row, ok_row in zip(slice0, ok)
    ]
    return {
        "n": slice0.shape[0],
        "field": "value_t0",
        "min": vmin,
        "max": vmax,
        "settledFraction": round(float(ok.mean()), 4),
        "grid": grid,
    }


def build_frames(job_dir, field="cost", max_frames=60, max_cells=68):
    """Downsampled time frames of either field, for the playback overlay.

    field="cost": the zombie density. Frozen *logarithmic* scale spanning
    LOG_DECADES below the global max -- a diffusing blob conserves mass while
    spreading, so its peak collapses (measured: to 0.25% of the initial peak
    over 2 h at kappa=0.1) and a linear frozen scale would render everything
    past the first few frames as invisible.

    field="value": the value function v(x, t), the cheapest cost to reach the
    target *starting at time t* with the deadline still at T. Frozen linear
    scale. Each frame is masked by its own reachability horizon: with only
    T - t left, a cell is genuinely reachable iff tau(x) <= T - t, so the
    reachable set shrinks as t advances. Unreachable cells are sent as null
    rather than showing the artificial terminal constant.
    """
    with open(job_dir / "meta.json") as f:
        meta = json.load(f)

    if field == "value":
        src_path = job_dir / "value.bin"
    else:
        if not meta.get("hasCost"):
            return None
        src_path = job_dir / "cost.bin"
    if not src_path.exists():
        return None

    n = meta["n"]
    times = np.array(meta["storedTimes"])
    data = np.memmap(src_path, dtype="<f8", mode="r", shape=(len(times), n, n))

    t_stride = max(1, -(-len(times) // max_frames))
    s = max(1, -(-n // max_cells))
    idx = list(range(0, len(times), t_stride))
    if idx[-1] != len(times) - 1:
        idx.append(len(times) - 1)

    if field == "value":
        tau = travel_time(job_dir)[::s, ::s]
        span = meta["timeMax"] - meta["timeMin"]
        cap = meta["maxRunningCost"] * span
        margin = BURN_OFF_STEPS * meta["dtSolver"]

    frames = []
    vmax = 0.0
    vmin = float("inf")
    for m in idx:
        sl = np.asarray(data[m], dtype=float)[::s, ::s]
        if field == "value":
            # Reachable within the time that remains, and physically bounded
            remaining = meta["timeMax"] - float(times[m])
            ok = (tau <= max(0.0, remaining - margin)) & (sl <= cap)
            if ok.any():
                vmax = max(vmax, float(sl[ok].max()))
                vmin = min(vmin, float(sl[ok].min()))
            frames.append(
                [
                    [float(f"{x:.6g}") if good else None for x, good in zip(row, ok_row)]
                    for row, ok_row in zip(sl, ok)
                ]
            )
        else:
            vmax = max(vmax, float(sl.max()))
            vmin = min(vmin, float(sl.min()))
            # Enough significant digits to survive the log mapping several
            # decades below the peak, where 4 places would quantise to zero.
            frames.append([[float(f"{x:.6g}") for x in row] for row in sl])

    out = {
        "n": len(frames[0]),
        "field": "value" if field == "value" else "running_cost",
        "scale": "linear" if field == "value" else "log",
        "times": [round(float(times[m]), 6) for m in idx],
        "min": vmin if np.isfinite(vmin) else 0.0,
        "max": vmax,
        "frames": frames,
    }
    if field != "value":
        out["floor"] = vmax / (10.0 ** LOG_DECADES) if vmax > 0 else 0.0
        out["logDecades"] = LOG_DECADES
    return out
