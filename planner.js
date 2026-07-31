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

let plannerMode = "terrain";
let plannerDensity = new Float32Array(0); // screen-indexed, N*N
let plannerBlobs = []; // {row, col, amp, sigmaM}
let plannerTargetRect = null; // {r0, c0, r1, c1} normalized (r0<=r1, c0<=c1)
let plannerStart = null; // {row, col}
let plannerJobId = null;
let plannerPath = null; // backend path object, solver coords
let plannerHeatmap = null;
let plannerPolling = null;
let plannerDragAnchor = null; // target-rect drag start {row, col}
let plannerPainting = false;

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
    plannerDragAnchor = { row, col };
    plannerTargetRect = { r0: row, c0: col, r1: row, c1: col };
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
  } else if (plannerDragAnchor && plannerMode === "target") {
    plannerTargetRect = {
      r0: Math.min(plannerDragAnchor.row, row),
      c0: Math.min(plannerDragAnchor.col, col),
      r1: Math.max(plannerDragAnchor.row, row),
      c1: Math.max(plannerDragAnchor.col, col),
    };
    plannerRedraw();
  }
}

window.addEventListener("mouseup", () => {
  if (plannerPainting || plannerDragAnchor) scheduleSave();
  plannerPainting = false;
  plannerDragAnchor = null;
});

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
  if (plannerTargetRect) {
    const { r0, c0, r1, c1 } = plannerTargetRect;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        out[r * N + c] = 1;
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
  const res = await fetch(path, {
    method: payload === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `${path} failed (${res.status})`);
  }
  return body;
}

findPathBtn.addEventListener("click", async () => {
  if (!plannerTargetRect) {
    plannerSetStatus("Draw a target rectangle first.", true);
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
    options: { maxStoredSlices: 256, writeCost: false, heatmap: true },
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
    const s = job.stats;
    const p = job.path;
    let msg = `Solved in ${s.solveSeconds}s (${s.ntSolver} steps, dt=${(s.dtHours * 60).toFixed(2)} min).`;
    if (p) {
      msg += p.reachedTarget
        ? ` Path reaches the target in ${p.arrivalTimeHours.toFixed(3)} h.`
        : p.truncated
          ? " Path did not reach the target (trace truncated) — try a longer time horizon."
          : " Path did not reach the target.";
    }
    plannerSetStatus(msg, p && !p.reachedTarget);
    plannerRedraw();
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
    plannerSetStatus(
      path.reachedTarget
        ? `Path reaches the target in ${path.arrivalTimeHours.toFixed(3)} h.`
        : "Path did not reach the target.",
      !path.reachedTarget
    );
    plannerRedraw();
  } catch (e) {
    plannerSetStatus("Re-trace failed: " + e.message, true);
  } finally {
    retraceBtn.disabled = false;
  }
});

document.getElementById("clearDensityBtn").addEventListener("click", () => {
  plannerDensity.fill(0);
  plannerBlobs = [];
  plannerRedraw();
  scheduleSave();
});

document.getElementById("clearTargetBtn").addEventListener("click", () => {
  plannerTargetRect = null;
  plannerStart = null;
  plannerPath = null;
  retraceBtn.disabled = true;
  plannerRedraw();
  scheduleSave();
});

[showDensityChk, showTargetChk, showPathChk, showHeatmapChk].forEach((chk) =>
  chk.addEventListener("change", plannerRedraw)
);

/* ---------- Drawing ---------- */

function plannerOnCanvasResized() {
  plannerCanvas.width = displaySizePx;
  plannerCanvas.height = displaySizePx;
  plannerCanvas.style.width = displaySizePx + "px";
  plannerCanvas.style.height = displaySizePx + "px";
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

function plannerRedraw() {
  if (!plannerCanvas.width) return;
  const W = plannerCanvas.width;
  plannerCtx.clearRect(0, 0, W, W);

  // Heatmap (oriented hm.grid[i][j], i -> x/east, j -> y/north)
  if (showHeatmapChk.checked && plannerHeatmap) {
    const hm = plannerHeatmap;
    const range = Math.max(1e-9, hm.max - hm.min);
    const cell = W / hm.n;
    for (let i = 0; i < hm.n; i++) {
      for (let j = 0; j < hm.n; j++) {
        const v = hm.grid[i][j];
        if (v === null) continue;
        plannerCtx.fillStyle = plannerHeatColor((v - hm.min) / range);
        plannerCtx.fillRect(i * cell, W - (j + 1) * cell, cell + 0.5, cell + 0.5);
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
  if (showTargetChk.checked && plannerTargetRect) {
    const { r0, c0, r1, c1 } = plannerTargetRect;
    const a = plannerCellRect(r0, c0);
    const bpx = plannerCellRect(r1 + 1, c1 + 1);
    plannerCtx.fillStyle = "rgba(60,200,90,0.25)";
    plannerCtx.fillRect(a.x, a.y, bpx.x - a.x, bpx.y - a.y);
    plannerCtx.strokeStyle = "rgba(60,220,100,0.95)";
    plannerCtx.lineWidth = 2;
    plannerCtx.strokeRect(a.x, a.y, bpx.x - a.x, bpx.y - a.y);
  }

  // Path
  if (showPathChk.checked && plannerPath && plannerPath.points.length > 1) {
    plannerCtx.lineJoin = "round";
    plannerCtx.lineCap = "round";
    for (const [style, width] of [
      ["rgba(255,255,255,0.9)", 5],
      ["rgba(240,80,60,1)", 2.5],
    ]) {
      plannerCtx.strokeStyle = style;
      plannerCtx.lineWidth = width;
      plannerCtx.beginPath();
      plannerPath.points.forEach((pt, k) => {
        const { px, py } = plannerSolverToCanvas(pt.x, pt.y);
        if (k === 0) plannerCtx.moveTo(px, py);
        else plannerCtx.lineTo(px, py);
      });
      plannerCtx.stroke();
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
}

/* ---------- Persistence / lifecycle ---------- */

function plannerSerialize() {
  return {
    density: Array.from(plannerDensity, (v) => Math.round(v * 1000) / 1000),
    blobs: plannerBlobs,
    targetRect: plannerTargetRect,
    start: plannerStart,
    tHours: plannerTimeInput.value,
    kappa: plannerKappaInput.value,
    boundaryValue: plannerBoundaryInput.value,
    fallbackSpeed: plannerSpeedInput.value,
    blobAmp: blobAmpInput.value,
    blobSigma: blobSigmaInput.value,
    densityValue: densityValueInput.value,
  };
}

function plannerInit(saved) {
  plannerDensity = new Float32Array(N * N);
  plannerBlobs = [];
  plannerTargetRect = null;
  plannerStart = null;
  plannerJobId = null;
  plannerPath = null;
  plannerHeatmap = null;
  retraceBtn.disabled = true;

  if (saved) {
    if (Array.isArray(saved.density) && saved.density.length === N * N) {
      plannerDensity = Float32Array.from(saved.density);
    }
    if (Array.isArray(saved.blobs)) plannerBlobs = saved.blobs;
    if (saved.targetRect) plannerTargetRect = saved.targetRect;
    if (saved.start) plannerStart = saved.start;
    if (saved.tHours !== undefined) plannerTimeInput.value = saved.tHours;
    if (saved.kappa !== undefined) plannerKappaInput.value = saved.kappa;
    if (saved.boundaryValue !== undefined) plannerBoundaryInput.value = saved.boundaryValue;
    if (saved.fallbackSpeed !== undefined) plannerSpeedInput.value = saved.fallbackSpeed;
    if (saved.blobAmp !== undefined) blobAmpInput.value = saved.blobAmp;
    if (saved.blobSigma !== undefined) blobSigmaInput.value = saved.blobSigma;
    if (saved.densityValue !== undefined) densityValueInput.value = saved.densityValue;
  }
  plannerSetMode("terrain");
  plannerOnCanvasResized();
}

function plannerOnGridResized(newN) {
  // Cell-indexed layers don't survive an N change
  plannerDensity = new Float32Array(newN * newN);
  plannerBlobs = [];
  plannerTargetRect = null;
  plannerStart = null;
  plannerPath = null;
  plannerHeatmap = null;
  retraceBtn.disabled = true;
  if (plannerHint) plannerHint.textContent = "Grid resized — planner layers cleared.";
  plannerRedraw();
}

/* ---------- Boot ---------- */

(function plannerBoot() {
  const saved = loadFromStorage();
  plannerInit(saved && saved.planner ? saved.planner : null);
  fetch("/api/health")
    .then((r) => r.json())
    .then((h) => {
      if (!h.binaryFound) {
        plannerSetStatus(
          `Backend up, but the solver binary is missing — run: ${h.buildHint}`,
          true
        );
      } else {
        plannerSetStatus("Planner backend ready.");
      }
    })
    .catch(() => {
      plannerSetStatus(
        "Planner backend not reachable — start it with: python server/app.py",
        true
      );
    });
})();
