"use strict";

/* ---------- Path Planner ----------
 * Integrates the ZombiePlanner solver (via the local Flask backend in
 * server/) into the terrain editor. Loaded after app.js and shares its
 * globals (N, grid, idToTerrain, brushSize, elevationSpeedGrid, ...,
 * reorientForExport, sampleBilinear, clientToCell, scheduleSave).
 *
 * Coordinate conventions (must match the solver):
 *  - screen grid: row 0 = north, col 0 = west
 *  - solver: x = i*h increasing east, y = j*h increasing north,
 *    origin at the southwest corner, h = L/(N-1), L = areaMeters/1000 km
 *  - screen cell (row, col) -> solver (x, y) = (col*h, (N-1-row)*h)
 */

const PLANNER_POLL_MS = 2000;
const PLANNER_SPEED_FLOOR = 0.1; // km/h; zero speed breaks the CFL formula
const ANIM_WALL_SECONDS = 10; // real seconds for the whole walk at 1x
const ANIM_SCRUB_STEPS = 1000; // resolution of the scrub slider

/* Where the planner backend lives. Empty string = same origin, which is the
   case when the page is served by server/app.py itself. When the editor is
   opened another way (npx serve on :3000, a file:// URL, Live Server, ...)
   same-origin /api/* hits the static server instead, so fall back to the
   backend's own port. The backend allows those origins by name.

   Deployed, the two halves live apart: Vercel serves this page and the solver
   runs on Fly, so the page needs to be told where that is. The URL comes from a
   <meta name="planner-api"> in index.html -- configuration, not code, so the
   same files work in both places -- and ?api= overrides it for testing against
   a different backend. Probing order below still ends with same-origin and
   localhost, so local development is unaffected. */
const PLANNER_API_FALLBACK = "http://localhost:8000";
let plannerApiBase = "";

function metaContent(name) {
  const el = document.querySelector(`meta[name="${name}"]`);
  const v = el && el.content ? el.content.trim() : "";
  // An unfilled placeholder is not a URL; treat it as absent.
  return v && !v.startsWith("__") ? v.replace(/\/$/, "") : "";
}

function plannerConfiguredApi() {
  const override = new URLSearchParams(location.search).get("api");
  return (override ? override.replace(/\/$/, "") : "") || metaContent("planner-api");
}

/* Sent on /api/solve when the backend is configured to require it. This ships in
   the page and anyone can read it in devtools -- it keeps other sites and casual
   scripted abuse off the solver, and is not authentication.

   ?key= exists for the same reason as ?api=: with a Cloudflare quick tunnel the
   backend URL changes every restart, so both are carried in the link (and in the
   QR code made from it) rather than baked into the page and redeployed. */
function plannerApiKey() {
  return new URLSearchParams(location.search).get("key") || metaContent("planner-key");
}

let plannerMode = "terrain";
let plannerDensity = new Float32Array(0); // screen-indexed, N*N
let plannerBlobs = []; // {row, col, amp, sigmaM}
/* Safe zones. Each drag appends a rectangle; the target set the solver receives
   is their union, so several disjoint exits are fine — the HJB solver treats the
   target as an arbitrary set of cells, not a shape. The last entry is the one
   currently being dragged. */
let plannerTargetRects = []; // [{r0, c0, r1, c1}] normalized (r0<=r1, c0<=c1)
let plannerStart = null; // {row, col}
let plannerJobId = null;
let plannerPath = null; // backend path object, solver coords
let plannerHeatmap = null;
let plannerPolling = null;
let plannerDragAnchor = null; // target-rect drag start {row, col}
let plannerPainting = false;

/* Playback: the survivor walking the path, with the zombie density evolving
   underneath. Path points carry their own `t` (hours), and density frames
   carry `times`, so both layers are driven by one clock: animTime. */
let animTime = 0; // hours
let animPlaying = false;
let animSpeed = 1;
let animFrames = null; // zombie density frames from /api/frames?field=cost
let animFramesJobId = null; // which job animFrames belongs to
let animValueFrames = null; // value-function frames from /api/frames?field=value
let animValueFramesJobId = null;
let animRaf = null;
let animLastWallMs = 0;

const plannerCanvas = document.getElementById("plannerCanvas");
const plannerCtx = plannerCanvas.getContext("2d");
const plannerHint = document.getElementById("plannerHint");
const plannerStatus = document.getElementById("plannerStatus");
const findPathBtn = document.getElementById("findPathBtn");
const retraceBtn = document.getElementById("retraceBtn");
const blobAmpInput = document.getElementById("blobAmpInput");
const blobSigmaInput = document.getElementById("blobSigmaInput");
const densityValueInput = document.getElementById("densityValueInput");
const plannerTimeInput = document.getElementById("plannerTimeInput");
const plannerKappaInput = document.getElementById("plannerKappaInput");
const plannerBoundaryInput = document.getElementById("plannerBoundaryInput");
const plannerSpeedInput = document.getElementById("plannerSpeedInput");
const showDensityChk = document.getElementById("showDensityChk");
const showTargetChk = document.getElementById("showTargetChk");
const showPathChk = document.getElementById("showPathChk");
const showHeatmapChk = document.getElementById("showHeatmapChk");
const plannerPlayback = document.getElementById("plannerPlayback");
const playPauseBtn = document.getElementById("playPauseBtn");
const animScrub = document.getElementById("animScrub");
const animSpeedSelect = document.getElementById("animSpeedSelect");
const animTimeLabel = document.getElementById("animTimeLabel");
const showZombiesChk = document.getElementById("showZombiesChk");

const PLANNER_HINTS = {
  terrain: "",
  blob: "Click the map to drop a Gaussian population blob.",
  density: "Drag on the map to paint zombie density.",
  densityErase: "Drag on the map to erase density.",
  target: "Drag a rectangle for the safe-zone target.",
  start: "Click the map to set the path start point.",
};

/* ---------- Mode handling (called from app.js dispatch) ---------- */

function plannerHandlesPointer() {
  return plannerMode !== "terrain";
}

function plannerSetMode(mode) {
  plannerMode = mode;
  document.querySelectorAll("#plannerModes .mode-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  plannerHint.textContent = PLANNER_HINTS[mode] || "";
  canvas.style.cursor = mode === "terrain" ? "crosshair" : "copy";
}

document.querySelectorAll("#plannerModes .mode-btn").forEach((b) => {
  b.addEventListener("click", () => plannerSetMode(b.dataset.mode));
});

function plannerPointerDown(e) {
  const { row, col } = clientToCell(e.clientX, e.clientY);
  // One history entry per interaction: this fires once per mousedown, so a
  // density drag or a zone drag is a single undo step, not one per cell.
  pushUndo(plannerMode === "density" || plannerMode === "densityErase"
    ? "density" : "planner");
  if (plannerMode === "blob") {
    plannerBlobs.push({
      row,
      col,
      amp: Math.max(0, parseFloat(blobAmpInput.value) || 1),
      sigmaM: Math.max(1, parseFloat(blobSigmaInput.value) || 30),
    });
    plannerRedraw();
    scheduleSave();
  } else if (plannerMode === "density" || plannerMode === "densityErase") {
    plannerPainting = true;
    plannerPaintDensityAt(row, col);
  } else if (plannerMode === "target") {
    // Each drag starts a new safe zone rather than replacing the previous one
    plannerDragAnchor = { row, col };
    plannerTargetRects.push({ r0: row, c0: col, r1: row, c1: col });
    plannerRedraw();
  } else if (plannerMode === "start") {
    plannerStart = { row, col };
    retraceBtn.disabled = plannerJobId === null;
    plannerRedraw();
    scheduleSave();
  }
}

function plannerPointerMove(e) {
  const { row, col } = clientToCell(e.clientX, e.clientY);
  if (plannerPainting && (plannerMode === "density" || plannerMode === "densityErase")) {
    plannerPaintDensityAt(row, col);
  } else if (plannerDragAnchor && plannerMode === "target" && plannerTargetRects.length) {
    // Resize the zone currently being dragged (always the last one)
    plannerTargetRects[plannerTargetRects.length - 1] = {
      r0: Math.min(plannerDragAnchor.row, row),
      c0: Math.min(plannerDragAnchor.col, col),
      r1: Math.max(plannerDragAnchor.row, row),
      c1: Math.max(plannerDragAnchor.col, col),
    };
    plannerRedraw();
  }
}

// pointerup/pointercancel rather than mouseup so a touch drag ends properly;
// see the Pointer Events note on the canvas listeners in app.js.
function plannerEndDrag() {
  if (plannerPainting || plannerDragAnchor) scheduleSave();
  plannerPainting = false;
  plannerDragAnchor = null;
}
window.addEventListener("pointerup", plannerEndDrag);
window.addEventListener("pointercancel", plannerEndDrag);

function plannerPaintDensityAt(row, col) {
  const value =
    plannerMode === "densityErase"
      ? 0
      : Math.max(0, parseFloat(densityValueInput.value) || 1);
  const half = Math.floor((brushSize - 1) / 2);
  const r0 = Math.max(0, row - half);
  const r1 = Math.min(N - 1, row + (brushSize - 1 - half));
  const c0 = Math.max(0, col - half);
  const c1 = Math.min(N - 1, col + (brushSize - 1 - half));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      plannerDensity[r * N + c] = value;
    }
  }
  plannerRedraw();
}

/* ---------- Grid assembly ---------- */

function plannerAreaMeters() {
  let v = parseFloat(areaMetersInput.value);
  if (!Number.isFinite(v) || v <= 0) v = 500;
  return v;
}

/* Screen-indexed Float64Array of the initial density: brush layer + blobs. */
function plannerBuildInitialGrid() {
  const out = new Float64Array(N * N);
  // Defensive: any path that leaves the density sized for a different N would
  // otherwise throw RangeError here and abort whatever called us.
  if (plannerDensity.length !== out.length) {
    plannerDensity = new Float32Array(N * N);
  }
  out.set(plannerDensity);
  const cellsPerMeter = N / plannerAreaMeters();
  for (const b of plannerBlobs) {
    const sigmaCells = Math.max(0.5, b.sigmaM * cellsPerMeter);
    const reach = Math.ceil(4 * sigmaCells);
    const r0 = Math.max(0, b.row - reach);
    const r1 = Math.min(N - 1, b.row + reach);
    const c0 = Math.max(0, b.col - reach);
    const c1 = Math.min(N - 1, b.col + reach);
    const inv2s2 = 1 / (2 * sigmaCells * sigmaCells);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const d2 = (r - b.row) * (r - b.row) + (c - b.col) * (c - b.col);
        out[r * N + c] += b.amp * Math.exp(-d2 * inv2s2);
      }
    }
  }
  return out;
}

/* True when the elevation-derived speed matches the current fetch area. */
function plannerHasElevationSpeed() {
  return (
    elevationSpeedGrid !== null &&
    elevationSrcSize > 0 &&
    elevationAreaMeters === plannerAreaMeters()
  );
}

function plannerBuildSpeedGrid() {
  const out = new Float64Array(N * N);
  if (plannerHasElevationSpeed()) {
    const S = elevationSrcSize;
    for (let r = 0; r < N; r++) {
      const sy = N <= 1 ? 0 : (r / (N - 1)) * (S - 1);
      for (let c = 0; c < N; c++) {
        const sx = N <= 1 ? 0 : (c / (N - 1)) * (S - 1);
        out[r * N + c] = Math.max(
          PLANNER_SPEED_FLOOR,
          sampleBilinear(elevationSpeedGrid, S, sx, sy)
        );
      }
    }
  } else {
    const v = Math.max(
      PLANNER_SPEED_FLOOR,
      parseFloat(plannerSpeedInput.value) || 5
    );
    out.fill(v);
  }
  return out;
}

function plannerBuildTerrainGrid() {
  const out = new Float64Array(N * N);
  for (let i = 0; i < grid.length; i++) {
    out[i] = idToTerrain.get(grid[i]).coefficient;
  }
  return out;
}

function plannerBuildTargetGrid() {
  const out = new Float64Array(N * N);
  for (const { r0, c0, r1, c1 } of plannerTargetRects) {
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        out[r * N + c] = 1; // union: overlapping zones are harmless
      }
    }
  }
  return out;
}

/* Oriented (solver-convention) nested rows for the JSON payload. */
function plannerOrientedRows(screenGrid) {
  const oriented = reorientForExport(screenGrid, N);
  const rows = new Array(N);
  for (let i = 0; i < N; i++) {
    const row = new Array(N);
    for (let j = 0; j < N; j++) {
      const v = oriented[i * N + j];
      row[j] = Math.round(v * 1e6) / 1e6; // trim JSON size
    }
    rows[i] = row;
  }
  return rows;
}

function plannerStartXY() {
  if (!plannerStart) return null;
  const L = plannerAreaMeters() / 1000;
  const h = L / (N - 1);
  return { x: plannerStart.col * h, y: (N - 1 - plannerStart.row) * h };
}

/* ---------- Solve / trace API ---------- */

function plannerSetStatus(text, isError) {
  plannerStatus.textContent = text;
  plannerStatus.classList.toggle("status-error", !!isError);
}

async function plannerApi(path, payload) {
  const headers = { "Content-Type": "application/json" };
  const key = plannerApiKey();
  if (key) headers["X-Planner-Key"] = key;
  const res = await fetch(plannerApiBase + path, {
    method: payload === undefined ? "GET" : "POST",
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `${path} failed (${res.status})`);
  }
  return body;
}

findPathBtn.addEventListener("click", async () => {
  // Without this the request goes to whatever plannerApiBase happens to be --
  // on a deployed page that is the static host, which answers 404 and produces
  // an error naming /api/solve rather than the missing backend.
  if (plannerBackendProblem) {
    const p = plannerBackendProblem;
    plannerSetStatus(
      p.configured
        ? `No solver to send this to: ${p.configured} is unreachable (${p.lastError}).`
        : "No solver to send this to — the planner backend is not running.",
      true
    );
    return;
  }
  if (!plannerTargetRects.length) {
    plannerSetStatus("Draw at least one target rectangle first.", true);
    return;
  }
  if (!plannerStart) {
    plannerSetStatus("Pick a start point first.", true);
    return;
  }
  const speedNote = plannerHasElevationSpeed()
    ? `elevation speed (${elevationSrcSize}→${N})`
    : `constant ${Math.max(PLANNER_SPEED_FLOOR, parseFloat(plannerSpeedInput.value) || 5)} km/h (no matching elevation fetch)`;

  const payload = {
    n: N,
    areaMeters: plannerAreaMeters(),
    timeHorizonHours: Math.max(0.01, parseFloat(plannerTimeInput.value) || 1),
    kappa: Math.max(0, parseFloat(plannerKappaInput.value) || 0),
    boundaryValue: parseFloat(plannerBoundaryInput.value) || 0,
    grids: {
      initial: plannerOrientedRows(plannerBuildInitialGrid()),
      terrain: plannerOrientedRows(plannerBuildTerrainGrid()),
      speed: plannerOrientedRows(plannerBuildSpeedGrid()),
      target: plannerOrientedRows(plannerBuildTargetGrid()),
    },
    start: plannerStartXY(),
    // Cost slices are always stored so playback can be enabled after the fact
    // without re-solving (the backend keeps the 3 newest job directories).
    options: { maxStoredSlices: 256, writeCost: true, heatmap: true },
  };

  findPathBtn.disabled = true;
  plannerPath = null;
  plannerHeatmap = null;
  plannerRedraw();
  plannerSetStatus(`Solving with ${speedNote} — submitting…`);
  try {
    const { jobId } = await plannerApi("/api/solve", payload);
    plannerJobId = jobId;
    plannerPoll(jobId, speedNote);
  } catch (e) {
    plannerSetStatus("Solve failed: " + e.message, true);
    findPathBtn.disabled = false;
  }
});

function plannerPoll(jobId, speedNote) {
  clearInterval(plannerPolling);
  plannerPolling = setInterval(async () => {
    let job;
    try {
      job = await plannerApi(`/api/jobs/${jobId}`);
    } catch (e) {
      clearInterval(plannerPolling);
      plannerSetStatus("Lost contact with the solve: " + e.message, true);
      findPathBtn.disabled = false;
      return;
    }
    if (job.status === "running") {
      plannerSetStatus(
        `Solving with ${speedNote} — ${job.progress || "working"}…`
      );
      return;
    }
    clearInterval(plannerPolling);
    findPathBtn.disabled = false;
    if (job.status === "error") {
      plannerSetStatus("Solve failed: " + job.error, true);
      return;
    }
    plannerPath = job.path;
    plannerHeatmap = job.heatmap;
    retraceBtn.disabled = false;
    animStop();
    animTime = 0;
    animFrames = null;
    animFramesJobId = null;
    animValueFrames = null;
    animValueFramesJobId = null;
    const s = job.stats;
    const p = job.path;
    let msg = `Solved in ${s.solveSeconds}s (${s.ntSolver} steps, dt=${(s.dtHours * 60).toFixed(2)} min).`;
    if (job.startWarning) {
      msg += " " + job.startWarning;
    } else if (p) {
      msg += p.reachedTarget
        ? ` Path reaches the target in ${p.arrivalTimeHours.toFixed(3)} h.`
        : p.truncated
          ? " Path did not reach the target (trace truncated) — try a longer time horizon."
          : " Path did not reach the target.";
    }
    plannerSetStatus(msg, !!job.startWarning || (p && !p.reachedTarget));
    plannerUpdatePlaybackUI();
    plannerRedraw();
    ensureFrames();
    ensureValueFrames();
  }, PLANNER_POLL_MS);
}

retraceBtn.addEventListener("click", async () => {
  if (!plannerJobId || !plannerStart) return;
  retraceBtn.disabled = true;
  plannerSetStatus("Re-tracing…");
  try {
    const { path } = await plannerApi("/api/trace", {
      jobId: plannerJobId,
      start: plannerStartXY(),
    });
    plannerPath = path;
    animStop();
    animTime = 0;
    plannerSetStatus(
      path.reachedTarget
        ? `Path reaches the target in ${path.arrivalTimeHours.toFixed(3)} h.`
        : "Path did not reach the target.",
      !path.reachedTarget
    );
    plannerUpdatePlaybackUI();
    plannerRedraw();
  } catch (e) {
    plannerSetStatus("Re-trace failed: " + e.message, true);
  } finally {
    retraceBtn.disabled = false;
  }
});

document.getElementById("clearDensityBtn").addEventListener("click", () => {
  pushUndo("density");
  plannerDensity.fill(0);
  plannerBlobs = [];
  plannerRedraw();
  scheduleSave();
});

document.getElementById("removeLastTargetBtn").addEventListener("click", () => {
  if (!plannerTargetRects.length) return;
  pushUndo("planner");
  plannerTargetRects.pop();
  plannerRedraw();
  scheduleSave();
});

document.getElementById("clearTargetBtn").addEventListener("click", () => {
  pushUndo("planner");
  plannerTargetRects = [];
  plannerStart = null;
  plannerPath = null;
  retraceBtn.disabled = true;
  animStop();
  animTime = 0;
  plannerUpdatePlaybackUI();
  plannerRedraw();
  scheduleSave();
});

[showDensityChk, showTargetChk, showPathChk].forEach((chk) =>
  chk.addEventListener("change", plannerRedraw)
);

showHeatmapChk.addEventListener("change", () => {
  if (showHeatmapChk.checked) ensureValueFrames();
  plannerRedraw();
});

/* ---------- Playback ---------- */

/* The walk ends when the survivor arrives; if it never does, fall back to the
   solver's full horizon so scrubbing still spans the simulation. */
function animDuration() {
  if (plannerPath && plannerPath.points.length) {
    const last = plannerPath.points[plannerPath.points.length - 1].t;
    if (last > 0) return last;
  }
  if (animFrames && animFrames.times.length) {
    return animFrames.times[animFrames.times.length - 1];
  }
  return 0;
}

function plannerUpdatePlaybackUI() {
  const hasPath = !!(plannerPath && plannerPath.points.length > 1);
  plannerPlayback.hidden = !hasPath;
  if (!hasPath) return;
  const dur = animDuration();
  playPauseBtn.innerHTML = animPlaying ? "&#10074;&#10074; Pause" : "&#9654; Play";
  animScrub.value = dur > 0 ? Math.round((animTime / dur) * ANIM_SCRUB_STEPS) : 0;
  animTimeLabel.textContent = `t = ${animTime.toFixed(3)} h of ${dur.toFixed(3)} h`;
}

function animStop() {
  animPlaying = false;
  if (animRaf !== null) cancelAnimationFrame(animRaf);
  animRaf = null;
  plannerUpdatePlaybackUI();
}

function animTick(nowMs) {
  if (!animPlaying) return;
  const dur = animDuration();
  const elapsedWall = (nowMs - animLastWallMs) / 1000;
  animLastWallMs = nowMs;
  // Whole walk takes ANIM_WALL_SECONDS at 1x, regardless of its length in hours
  animTime += (dur / ANIM_WALL_SECONDS) * animSpeed * elapsedWall;
  if (animTime >= dur) {
    animTime = dur;
    animStop();
  }
  plannerUpdatePlaybackUI();
  plannerRedraw();
  if (animPlaying) animRaf = requestAnimationFrame(animTick);
}

async function ensureFrames() {
  if (!showZombiesChk.checked || !plannerJobId) return;
  if (animFrames && animFramesJobId === plannerJobId) return;
  try {
    const data = await plannerApi("/api/frames/" + plannerJobId + "?field=cost");
    animFrames = data;
    animFramesJobId = plannerJobId;
    plannerRedraw();
  } catch (e) {
    animFrames = null;
    plannerSetStatus("Density frames unavailable: " + e.message, true);
  }
}

/* Value-function frames, so the heatmap tracks the playback clock instead of
   being frozen at t=0. Each frame carries its own reachability mask, so the
   shrinking reachable set is drawn honestly as the deadline approaches. */
async function ensureValueFrames() {
  if (!showHeatmapChk.checked || !plannerJobId) return;
  if (animValueFrames && animValueFramesJobId === plannerJobId) return;
  try {
    const data = await plannerApi("/api/frames/" + plannerJobId + "?field=value");
    animValueFrames = data;
    animValueFramesJobId = plannerJobId;
    plannerRedraw();
  } catch (e) {
    animValueFrames = null; // falls back to the static t=0 heatmap
  }
}

playPauseBtn.addEventListener("click", async () => {
  if (animPlaying) {
    animStop();
    return;
  }
  await ensureFrames();
  if (animTime >= animDuration()) animTime = 0; // replay from the start
  animPlaying = true;
  animLastWallMs = performance.now();
  plannerUpdatePlaybackUI();
  animRaf = requestAnimationFrame(animTick);
});

animScrub.addEventListener("input", () => {
  // Read the slider before animStop(), which repaints the UI from the old time
  const fraction = parseFloat(animScrub.value) / ANIM_SCRUB_STEPS;
  animStop();
  animTime = fraction * animDuration();
  plannerUpdatePlaybackUI();
  plannerRedraw();
});

animSpeedSelect.addEventListener("change", () => {
  animSpeed = parseFloat(animSpeedSelect.value) || 1;
  scheduleSave();
});

showZombiesChk.addEventListener("change", async () => {
  if (showZombiesChk.checked) await ensureFrames();
  plannerRedraw();
  scheduleSave();
});

/* Position of the survivor at animTime, linearly interpolated between the two
   path points bracketing it. */
function survivorAt(t) {
  const pts = plannerPath ? plannerPath.points : null;
  if (!pts || !pts.length) return null;
  if (t <= pts[0].t) return { x: pts[0].x, y: pts[0].y };
  const last = pts[pts.length - 1];
  if (t >= last.t) return { x: last.x, y: last.y };
  let lo = 0;
  let hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const span = b.t - a.t;
  const f = span > 0 ? (t - a.t) / span : 0;
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/* Index of the density frame whose time bracket contains t. */
function frameIndexAt(t) {
  if (!animFrames) return -1;
  const times = animFrames.times;
  let lo = 0;
  let hi = times.length - 1;
  if (t <= times[0]) return 0;
  if (t >= times[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/* ---------- Drawing ---------- */

function plannerOnCanvasResized() {
  // Bitmap stays at displaySizePx so the overlay keeps its drawing resolution
  // (plannerCellRect works off plannerCanvas.width). The CSS box is 100% of the
  // wrap, set in style.css, so it scales down with the map on narrow screens.
  plannerCanvas.width = displaySizePx;
  plannerCanvas.height = displaySizePx;
  plannerRedraw();
}

function plannerCellRect(row, col) {
  const W = plannerCanvas.width;
  return { x: (col / N) * W, y: (row / N) * W, s: W / N };
}

/* Solver (x, y) km -> planner canvas px. Inverse of the export orientation. */
function plannerSolverToCanvas(x, y) {
  const L = plannerAreaMeters() / 1000;
  const h = L / (N - 1);
  const i = x / h;
  const j = y / h;
  const W = plannerCanvas.width;
  return { px: ((i + 0.5) / N) * W, py: ((N - 1 - j + 0.5) / N) * W };
}

function plannerHeatColor(t) {
  // simple dark-blue -> green -> yellow ramp
  const r = Math.round(255 * Math.min(1, Math.max(0, 2 * t - 0.5)));
  const g = Math.round(255 * Math.min(1, 1.6 * t + 0.1));
  const b = Math.round(255 * Math.max(0, 0.9 - 1.4 * t));
  return `rgba(${r},${g},${b},0.45)`;
}

/* Zombie density: transparent where empty, deepening red where dense, so the
   survivor and terrain stay readable underneath. */
function plannerZombieColor(t) {
  const a = Math.min(0.7, 0.75 * Math.pow(Math.max(0, t), 0.6));
  const g = Math.round(200 * (1 - Math.min(1, t)));
  return `rgba(200,${g},40,${a})`;
}

/* One density frame, drawn in the oriented convention (i -> x/east,
   j -> y/north). The scale is frozen across frames but logarithmic: a
   diffusing blob keeps its mass while spreading, so its peak collapses (to
   ~0.25% of the initial peak in a 2 h run) and a linear frozen scale would
   render everything past the first few frames as invisible. */
function plannerDrawDensityFrame(idx) {
  const W = plannerCanvas.width;
  const fr = animFrames.frames[idx];
  const cell = W / animFrames.n;
  const floor = animFrames.floor > 0 ? animFrames.floor : animFrames.max * 1e-4;
  if (!(animFrames.max > 0) || !(floor > 0)) return;
  const logSpan = Math.log(animFrames.max / floor);
  for (let i = 0; i < animFrames.n; i++) {
    const col = fr[i];
    for (let j = 0; j < animFrames.n; j++) {
      const v = col[j];
      if (v <= floor) continue;
      const norm = Math.min(1, Math.log(v / floor) / logSpan);
      if (norm <= 0.02) continue;
      plannerCtx.fillStyle = plannerZombieColor(norm);
      plannerCtx.fillRect(i * cell, W - (j + 1) * cell, cell + 0.5, cell + 0.5);
    }
  }
}

function plannerRedraw() {
  if (!plannerCanvas.width) return;
  const W = plannerCanvas.width;
  plannerCtx.clearRect(0, 0, W, W);

  // Animated zombie density at the current playback time (drawn first, under
  // everything else). Only while playback is available and enabled.
  const animating = !plannerPlayback.hidden && showZombiesChk.checked && animFrames;
  if (animating) {
    const idx = frameIndexAt(animTime);
    if (idx >= 0) plannerDrawDensityFrame(idx);
  }

  // Value heatmap: the frame at the current playback time when value frames
  // are loaded, otherwise the static t=0 slice. Both are oriented grids
  // ([i][j] with i -> x/east, j -> y/north) and skip null (unreachable) cells.
  if (showHeatmapChk.checked) {
    let grid = null;
    let vmin = 0;
    let vmax = 1;
    let cells = 0;
    if (animValueFrames && animValueFrames.frames.length) {
      const vf = animValueFrames;
      let idx = 0;
      const times = vf.times;
      if (animTime >= times[times.length - 1]) {
        idx = times.length - 1;
      } else if (animTime > times[0]) {
        let lo = 0;
        let hi = times.length - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (times[mid] <= animTime) lo = mid;
          else hi = mid;
        }
        idx = lo;
      }
      grid = vf.frames[idx];
      vmin = vf.min;
      vmax = vf.max;
      cells = vf.n;
    } else if (plannerHeatmap) {
      grid = plannerHeatmap.grid;
      vmin = plannerHeatmap.min;
      vmax = plannerHeatmap.max;
      cells = plannerHeatmap.n;
    }
    if (grid) {
      const range = Math.max(1e-9, vmax - vmin);
      const cell = W / cells;
      for (let i = 0; i < cells; i++) {
        const col = grid[i];
        for (let j = 0; j < cells; j++) {
          const v = col[j];
          if (v === null) continue;
          plannerCtx.fillStyle = plannerHeatColor((v - vmin) / range);
          plannerCtx.fillRect(i * cell, W - (j + 1) * cell, cell + 0.5, cell + 0.5);
        }
      }
    }
  }

  // Density layer + blobs
  if (showDensityChk.checked) {
    let maxD = 0;
    const initial = plannerBuildInitialGrid();
    for (let k = 0; k < initial.length; k++) maxD = Math.max(maxD, initial[k]);
    if (maxD > 0) {
      const cs = W / N;
      for (let r = 0; r < N; r++) {
        for (let c = 0; c < N; c++) {
          const v = initial[r * N + c];
          if (v <= 0) continue;
          plannerCtx.fillStyle = `rgba(220,40,40,${Math.min(0.65, 0.65 * (v / maxD))})`;
          plannerCtx.fillRect(c * cs, r * cs, cs + 0.5, cs + 0.5);
        }
      }
    }
    plannerCtx.strokeStyle = "rgba(255,120,120,0.9)";
    plannerCtx.lineWidth = 1.5;
    for (const b of plannerBlobs) {
      const { x, y, s } = plannerCellRect(b.row, b.col);
      const sigmaPx = Math.max(2, b.sigmaM * (N / plannerAreaMeters()) * s);
      plannerCtx.beginPath();
      plannerCtx.arc(x + s / 2, y + s / 2, sigmaPx, 0, 2 * Math.PI);
      plannerCtx.stroke();
    }
  }

  // Target rectangle
  if (showTargetChk.checked) {
    plannerTargetRects.forEach(({ r0, c0, r1, c1 }, k) => {
      const a = plannerCellRect(r0, c0);
      const bpx = plannerCellRect(r1 + 1, c1 + 1);
      plannerCtx.fillStyle = "rgba(60,200,90,0.25)";
      plannerCtx.fillRect(a.x, a.y, bpx.x - a.x, bpx.y - a.y);
      plannerCtx.strokeStyle = "rgba(60,220,100,0.95)";
      plannerCtx.lineWidth = 2;
      plannerCtx.strokeRect(a.x, a.y, bpx.x - a.x, bpx.y - a.y);
      // Number the zones once there is more than one, so "remove last" is unambiguous
      if (plannerTargetRects.length > 1) {
        plannerCtx.fillStyle = "rgba(20,50,25,0.85)";
        plannerCtx.font = "bold 13px system-ui, sans-serif";
        plannerCtx.textBaseline = "top";
        plannerCtx.fillText(String(k + 1), a.x + 4, a.y + 3);
      }
    });
  }

  // Path. During playback the traveled part stays solid and the rest fades,
  // so the survivor reads as moving along a route rather than a static line.
  if (showPathChk.checked && plannerPath && plannerPath.points.length > 1) {
    plannerCtx.lineJoin = "round";
    plannerCtx.lineCap = "round";
    const playbackActive = !plannerPlayback.hidden && animTime < animDuration();

    const strokeRange = (from, to, casing, line, width) => {
      if (to - from < 1) return;
      for (const [style, w] of [[casing, width + 2.5], [line, width]]) {
        plannerCtx.strokeStyle = style;
        plannerCtx.lineWidth = w;
        plannerCtx.beginPath();
        for (let k = from; k <= to; k++) {
          const pt = plannerPath.points[k];
          const { px, py } = plannerSolverToCanvas(pt.x, pt.y);
          if (k === from) plannerCtx.moveTo(px, py);
          else plannerCtx.lineTo(px, py);
        }
        plannerCtx.stroke();
      }
    };

    if (!playbackActive) {
      strokeRange(0, plannerPath.points.length - 1, "rgba(255,255,255,0.9)", "rgba(240,80,60,1)", 2.5);
    } else {
      let cut = 0;
      while (
        cut < plannerPath.points.length - 1 &&
        plannerPath.points[cut + 1].t <= animTime
      ) {
        cut++;
      }
      // Remaining route first (faded), then the traveled part on top
      strokeRange(cut, plannerPath.points.length - 1, "rgba(255,255,255,0.25)", "rgba(240,80,60,0.35)", 2);
      strokeRange(0, cut, "rgba(255,255,255,0.9)", "rgba(240,80,60,1)", 2.5);
    }
  }

  // Start pin
  if (plannerStart) {
    const { x, y, s } = plannerCellRect(plannerStart.row, plannerStart.col);
    plannerCtx.fillStyle = "rgba(255,255,255,0.95)";
    plannerCtx.strokeStyle = "rgba(30,30,30,0.9)";
    plannerCtx.lineWidth = 1.5;
    plannerCtx.beginPath();
    plannerCtx.arc(x + s / 2, y + s / 2, 6, 0, 2 * Math.PI);
    plannerCtx.fill();
    plannerCtx.stroke();
    plannerCtx.fillStyle = "rgba(240,80,60,1)";
    plannerCtx.beginPath();
    plannerCtx.arc(x + s / 2, y + s / 2, 3, 0, 2 * Math.PI);
    plannerCtx.fill();
  }

  // Survivor marker at the current playback time
  if (!plannerPlayback.hidden) {
    const who = survivorAt(animTime);
    if (who) {
      const { px, py } = plannerSolverToCanvas(who.x, who.y);
      plannerCtx.beginPath();
      plannerCtx.arc(px, py, 9, 0, 2 * Math.PI);
      plannerCtx.fillStyle = "rgba(80,190,255,0.25)";
      plannerCtx.fill();
      plannerCtx.beginPath();
      plannerCtx.arc(px, py, 5.5, 0, 2 * Math.PI);
      plannerCtx.fillStyle = "rgba(120,215,255,1)";
      plannerCtx.fill();
      plannerCtx.lineWidth = 2;
      plannerCtx.strokeStyle = "rgba(10,30,45,0.95)";
      plannerCtx.stroke();
    }
  }
}

/* ---------- Undo integration ---------- */
/* app.js owns the history; these two hooks let a snapshot carry the planner's
   state. `reusable` is the previous snapshot's planner state, passed only when
   app.js has verified the density grid is unchanged since — then its 1 MB copy
   can be shared instead of cloned again. */

function plannerSnapshot(reusable) {
  return {
    density: reusable ? reusable.density : plannerDensity.slice(),
    // pushed / index-assigned, but their elements are replaced not mutated
    blobs: plannerBlobs.map((b) => ({ ...b })),
    targetRects: plannerTargetRects.map((r) => ({ ...r })),
    start: plannerStart ? { ...plannerStart } : null,
    // replaced wholesale on each solve, so a reference is safe
    path: plannerPath,
    heatmap: plannerHeatmap,
    jobId: plannerJobId,
    frames: animFrames,
    framesJobId: animFramesJobId,
    valueFrames: animValueFrames,
    valueFramesJobId: animValueFramesJobId,
  };
}

function plannerRestore(s) {
  plannerDensity =
    s.density && s.density.length === N * N
      ? Float32Array.from(s.density)
      : new Float32Array(N * N);
  plannerBlobs = s.blobs.map((b) => ({ ...b }));
  plannerTargetRects = s.targetRects.map((r) => ({ ...r }));
  plannerStart = s.start ? { ...s.start } : null;
  plannerPath = s.path;
  plannerHeatmap = s.heatmap;
  plannerJobId = s.jobId;
  animFrames = s.frames;
  animFramesJobId = s.framesJobId;
  animValueFrames = s.valueFrames;
  animValueFramesJobId = s.valueFramesJobId;

  animStop();
  animTime = 0;
  retraceBtn.disabled = plannerJobId === null;
  plannerUpdatePlaybackUI();
  plannerRedraw();
}

/* ---------- Persistence / lifecycle ---------- */

function plannerSerialize() {
  return {
    density: Array.from(plannerDensity, (v) => Math.round(v * 1000) / 1000),
    blobs: plannerBlobs,
    targetRects: plannerTargetRects,
    start: plannerStart,
    tHours: plannerTimeInput.value,
    kappa: plannerKappaInput.value,
    boundaryValue: plannerBoundaryInput.value,
    fallbackSpeed: plannerSpeedInput.value,
    blobAmp: blobAmpInput.value,
    blobSigma: blobSigmaInput.value,
    densityValue: densityValueInput.value,
    animSpeed: animSpeedSelect.value,
    showZombies: showZombiesChk.checked,
  };
}

function plannerInit(saved) {
  plannerDensity = new Float32Array(N * N);
  plannerBlobs = [];
  plannerTargetRects = [];
  plannerStart = null;
  plannerJobId = null;
  plannerPath = null;
  plannerHeatmap = null;
  retraceBtn.disabled = true;
  // Playback belongs to a solve, which is never restored from storage
  animStop();
  animTime = 0;
  animFrames = null;
  animFramesJobId = null;
  animValueFrames = null;
  animValueFramesJobId = null;

  if (saved) {
    if (Array.isArray(saved.density) && saved.density.length === N * N) {
      plannerDensity = Float32Array.from(saved.density);
    }
    if (Array.isArray(saved.blobs)) plannerBlobs = saved.blobs;
    if (Array.isArray(saved.targetRects)) {
      plannerTargetRects = saved.targetRects;
    } else if (saved.targetRect) {
      plannerTargetRects = [saved.targetRect]; // migrate the pre-multi-zone format
    }
    if (saved.start) plannerStart = saved.start;
    if (saved.tHours !== undefined) plannerTimeInput.value = saved.tHours;
    if (saved.kappa !== undefined) plannerKappaInput.value = saved.kappa;
    if (saved.boundaryValue !== undefined) plannerBoundaryInput.value = saved.boundaryValue;
    if (saved.fallbackSpeed !== undefined) plannerSpeedInput.value = saved.fallbackSpeed;
    if (saved.blobAmp !== undefined) blobAmpInput.value = saved.blobAmp;
    if (saved.blobSigma !== undefined) blobSigmaInput.value = saved.blobSigma;
    if (saved.densityValue !== undefined) densityValueInput.value = saved.densityValue;
    if (saved.animSpeed !== undefined) animSpeedSelect.value = saved.animSpeed;
    if (saved.showZombies !== undefined) showZombiesChk.checked = saved.showZombies;
  }
  animSpeed = parseFloat(animSpeedSelect.value) || 1;
  plannerSetMode("terrain");
  plannerUpdatePlaybackUI();
  plannerOnCanvasResized();
}

function plannerOnGridResized(newN) {
  // Cell-indexed layers don't survive an N change
  plannerDensity = new Float32Array(newN * newN);
  plannerBlobs = [];
  plannerTargetRects = [];
  plannerStart = null;
  plannerPath = null;
  plannerHeatmap = null;
  retraceBtn.disabled = true;
  animStop();
  animTime = 0;
  animFrames = null;
  animFramesJobId = null;
  animValueFrames = null;
  animValueFramesJobId = null;
  plannerUpdatePlaybackUI();
  if (plannerHint) plannerHint.textContent = "Grid resized — planner layers cleared.";
  plannerRedraw();
}

/* ---------- Boot ---------- */

/* Find the backend and leave plannerApiBase pointing at whichever answered.
   Returns the health payload, or null with plannerBackendProblem describing why.

   When an explicit backend is configured (?api= or the meta tag) it is the ONLY
   candidate. Falling back from a configured-but-unreachable backend used to make
   failures actively misleading: plannerApiBase stayed "", so the next /api/solve
   went to the page's own origin, and a static host answered 404 with an HTML
   body. The user saw "/api/solve failed (404)" -- which points at the solver,
   when the real problem was that the configured backend never resolved. The
   fallbacks cannot work in that situation anyway: the page's own origin has no
   solver, and localhost is the *viewer's* machine, not the one running it. */
let plannerBackendProblem = null;

async function plannerFindBackend() {
  const configured = plannerConfiguredApi();
  const candidates = configured
    ? [configured]
    : ["", PLANNER_API_FALLBACK];

  let lastError = null;
  for (const base of candidates) {
    try {
      const res = await fetch(base + "/api/health");
      if (!res.ok) {
        lastError = `${base || "this page's origin"} answered ${res.status}`;
        continue;
      }
      const health = await res.json();
      if (health && health.ok) {
        plannerApiBase = base;
        plannerBackendProblem = null;
        return health;
      }
      lastError = `${base || "this page's origin"} did not look like the solver`;
    } catch (e) {
      // A DNS block or a refused connection lands here. Browsers deliberately
      // give no detail, so name the address rather than echo a vague message.
      lastError = `could not reach ${base || "this page's origin"}`;
    }
  }
  plannerBackendProblem = { configured, lastError };
  return null;
}

(function plannerBoot() {
  const saved = loadFromStorage();
  plannerInit(saved && saved.planner ? saved.planner : null);
  plannerFindBackend().then((health) => {
    if (!health) {
      const p = plannerBackendProblem || {};
      plannerSetStatus(
        p.configured
          ? `Solver not reachable at ${p.configured} — ${p.lastError}. ` +
            "The address may be blocked on this network, or the solver may have " +
            "stopped. Solving is unavailable; everything else still works."
          : "Planner backend not reachable — start it with: " +
            "server/venv/bin/python server/app.py " +
            `(expected at ${PLANNER_API_FALLBACK} or this page's own origin).`,
        true
      );
      return;
    }
    if (!health.binaryFound) {
      plannerSetStatus(
        `Backend up, but the solver binary is missing — run: ${health.buildHint}`,
        true
      );
      return;
    }
    plannerSetStatus(
      plannerApiBase
        ? `Planner backend ready (${plannerApiBase}).`
        : "Planner backend ready."
    );
  });
})();
