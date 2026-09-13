"use strict";

const STORAGE_KEY = "zombieTerrainEditor.v1";
const DEFAULT_N = 201;
const MIN_N = 2;
const MAX_N = 500;
const DISPLAY_MIN = 300;
const DISPLAY_MAX = 700;
const DISPLAY_SCALE = 4;
const MIN_DISPLAY_PX = 100;
const MAX_DISPLAY_PX = 2000;
const MIN_BRUSH = 1;
const MAX_BRUSH = 25;
const MIN_AREA_M = 20;
const MAX_AREA_M = 20000;
// Governs the zoom level picked for a given area (see computeTileFetchPlan).
// At the old value of 640, a typical 2000m fetch landed on zoom 15 — and at
// that zoom, voyager_nolabels doesn't render individual building footprints
// at all; they just merge into the background/farmland fill. Confirmed by
// sampling KAC's exact pixel location in a 2000m Gambier fetch: 790/961
// pixels in a window there were the plain Farmland background color, not
// the building gray, even though the same building renders distinctly at
// zoom 17+ (which smaller-area fetches, e.g. 600m, land on automatically).
// Raising this to 1024 pushes the auto-picked zoom up by ~1 level uniformly
// across all area sizes, without changing anything for elevation fetches
// (those are separately capped at ELEVATION_MAX_ZOOM regardless of this
// value, so they just hit that ceiling slightly sooner).
const TARGET_SOURCE_PX = 1024;
const MAX_MAP_TILES = 64; // raised alongside TARGET_SOURCE_PX so larger areas at the new higher zoom don't hit the tile cap
/* Kept low on purpose. OSM's tile usage policy asks for no heavy parallel
   fetching, and exceeding it is answered by dropped connections -- which is what
   put black holes in the composite. */
const TILE_FETCH_CONCURRENCY = 2;
/* A stalled tile request fires neither onload nor onerror, so without a timeout
   one blocked connection leaves the whole composite promise pending forever and
   the UI sits on "Loading the map..." with nothing to report. Safari is where
   this shows up: a content blocker, iCloud Private Relay, or a captive network
   can hold a cross-origin image open indefinitely rather than refusing it. */
const TILE_LOAD_TIMEOUT_MS = 8000;
/* Retries per tile before the provider is considered failed. OpenStreetMap's
   tile policy discourages heavy parallel fetching and its servers shed load by
   dropping requests, so a scattered failure among 36 tiles is usually transient
   and worth asking again for. */
const TILE_RETRIES = 2;
const TILE_RETRY_DELAY_MS = 400;
/* Unrecoverable tiles tolerated before abandoning a provider entirely. Two is
   enough evidence: tiles are independent requests to one host, so if two cannot
   be had after retries, the remainder will not fare better. */
const TILE_ABORT_AFTER = 2;
const MIN_GRAYSCALE_PX = 64;
const MAX_GRAYSCALE_PX = 4096;
const DEFAULT_GRAYSCALE_PX = 1600;

// Coefficient is an exposure index in [0, 1]: 1 = fully visible, no cover
// (open ground, water, pavement); 0 = cannot be spotted, full cover (dense
// forest canopy, behind walls). Approximated per terrain from real-world
// cover characteristics, not measured — user-editable via the terrain table.
//
// `color` is what's painted on the grid and shown in the palette/table —
// tuned here for visual distinctiveness. `matchColor`, where present, is a
// separate reference used only by auto-fill's nearestTerrainId: for Urban/
// Road/Grass Field the real map tiles render all three within a very tight
// near-white cluster (see the auto-fill investigation), so a *visually*
// distinctive display color (a proper gray, near-black, gold, etc.) would
// no longer resemble what's actually in the fetched image and auto-fill
// would misclassify everything again. matchColor keeps the empirically-
// tuned real-map color for classification while `color` can be anything.
const DEFAULT_TERRAINS = [
  { id: 0, name: "Open Ground", color: "#cbb676", coefficient: 1.0 },
  {
    id: 1,
    name: "Urban",
    color: "#757575",
    matchColor: "#efedea", // actual light warm-gray building/roof color in voyager_nolabels
    coefficient: 0.25,
  },
  { id: 2, name: "Forest", color: "#2e7d32", coefficient: 0.15 },
  { id: 3, name: "Water", color: "#1565c0", coefficient: 0.9 },
  {
    id: 4,
    name: "Road",
    color: "#2b2b2b",
    matchColor: "#ffffff", // local road fills render pure/near-pure white in voyager_nolabels
    coefficient: 0.95,
  },
  {
    id: 5,
    name: "Grass Field",
    color: "#d4a843",
    // Lighter and less warm than the original #fbf8f3 measured from Gambier
    // tiles, while staying close enough in hue to still match real
    // background pixels (verified against several measured samples before
    // picking this). Note: pushing this much further toward true blue
    // breaks matching entirely — HSL hue is extremely unstable for
    // near-white colors (see MIN_CHROMA_FOR_HUE above), so a color with too
    // small an R-B gap computes a wildly wrong, unstable hue instead of
    // reading as "a slightly cooler white". "Farmland" also wasn't the
    // right name for what this dominant background actually is (open
    // lawns/greens around a small college town, not crop fields), renamed
    // accordingly.
    matchColor: "#fefcf9",
    coefficient: 0.85,
  },
];
// Note: an earlier revision added a "Buildings" terrain for a peachy-tan
// color cluster (~253,237,212), assuming it was individual house footprints.
// A shape analysis (connected-component bounding boxes on the actual fetched
// Gambier tiles) proved that wrong: that color forms thin, elongated, low
// fill-ratio shapes running parallel to roads (e.g. 40x283px at only 73%
// fill, others under 10% fill spanning hundreds of pixels) — a road-halo
// decoration, not buildings. Real buildings are the compact, near-square,
// high fill-ratio blobs (dozens of them, mostly ~4x4 to 8x8px, 45-75% fill)
// that "Urban"'s gray matchColor above already correctly captures. Removed
// "Buildings" rather than leave a terrain type that reliably mislabels a
// road decoration as houses.

// Bump whenever a DEFAULT_TERRAINS `color` or `matchColor` above changes. The
// whole palette is autosaved to localStorage and restored verbatim on load, so
// without this a browser that has ever run an older build keeps that build's
// colors forever: retuning a swatch or a matchColor here would silently have no
// effect for anyone but a first-time visitor, and auto-fill would classify
// against colors that are no longer in the source. See migrateDefaultPalette.
const PALETTE_VERSION = 2;

let terrainTypes = [];
let nextTerrainId = 0;
let idToTerrain = new Map();

let N = DEFAULT_N;
let grid = new Uint16Array(0);
let selectedTerrainId = 0;
let defaultTerrainId = 0;
let displaySizePx = DISPLAY_MAX;
let brushSize = 1;

const canvas = document.getElementById("gridCanvas");
const ctx = canvas.getContext("2d", { willReadFrequently: false });
const paletteEl = document.getElementById("palette");
const tableBody = document.getElementById("terrainTableBody");
const gridSizeInput = document.getElementById("gridSizeInput");
const canvasSizeInput = document.getElementById("canvasSizeInput");
const overlayImg = document.getElementById("overlayImg");
const overlayFileInput = document.getElementById("overlayFileInput");
const paintOpacityRange = document.getElementById("paintOpacityRange");
const brushSizeInput = document.getElementById("brushSizeInput");
const brushSizeLabel = document.getElementById("brushSizeLabel");
const autoFillBtn = document.getElementById("autoFillBtn");
const autoFillSourceStatus = document.getElementById("autoFillSourceStatus");
const undoBtn = document.getElementById("undoBtn");
const redoBtn = document.getElementById("redoBtn");
const placeQueryInput = document.getElementById("placeQueryInput");
const geocodeSearchBtn = document.getElementById("geocodeSearchBtn");
const geocodeResults = document.getElementById("geocodeResults");
const latLonInput = document.getElementById("latLonInput");
const areaMetersInput = document.getElementById("areaMetersInput");
const fetchMapBtn = document.getElementById("fetchMapBtn");
const geocodeStatus = document.getElementById("geocodeStatus");
const fetchElevationBtn = document.getElementById("fetchElevationBtn");
const exportElevationBtn = document.getElementById("exportElevationBtn");
const downloadGrayscaleBtn = document.getElementById("downloadGrayscaleBtn");
const grayscaleSizeInput = document.getElementById("grayscaleSizeInput");
const elevationNativeInfo = document.getElementById("elevationNativeInfo");
const elevationPreviewCanvas = document.getElementById("elevationPreviewCanvas");
const speedBaselineInput = document.getElementById("speedBaselineInput");
const speedScaleInput = document.getElementById("speedScaleInput");
const speedOffsetInput = document.getElementById("speedOffsetInput");
const speedSpreadInput = document.getElementById("speedSpreadInput");
const speedKmhInput = document.getElementById("speedKmhInput");
const computeSpeedBtn = document.getElementById("computeSpeedBtn");
const exportElevationSpeedBtn = document.getElementById("exportElevationSpeedBtn");
const elevationStatus = document.getElementById("elevationStatus");
const previewBtn = document.getElementById("previewBtn");
const previewElevationBtn = document.getElementById("previewElevationBtn");
const previewElevationSpeedBtn = document.getElementById("previewElevationSpeedBtn");
const exportPreviewModal = document.getElementById("exportPreviewModal");
const exportPreviewTitle = document.getElementById("exportPreviewTitle");
const exportPreviewText = document.getElementById("exportPreviewText");
const previewSourceCanvas = document.getElementById("previewSourceCanvas");
const previewExportCanvas = document.getElementById("previewExportCanvas");
const exportPreviewCloseBtn = document.getElementById("exportPreviewCloseBtn");

let isPainting = false;
let lastPaintedIndex = -1;
let saveTimer = null;

/* ---------- Undo / redo ---------- */
/* Snapshots cover every user edit: the terrain grid and palette, and (via the
   hooks below) the planner's density, blobs, safe zones, start point and the
   results of the last solve. Whole-state restore rather than command inversion
   -- there is no per-action "undo" logic that can be wrong, and redo is free.
 *
 * Cloning rule: copy what is mutated in place (grid, plannerDensity are written
 * element-wise; blobs/targetRects are pushed and index-assigned so a shallow
 * copy suffices). Things that are *replaced* wholesale on each solve -- the
 * path, heatmap and frame sets -- are held by reference; nothing ever mutates
 * them in place, so sharing them across snapshots is safe.
 *
 * pushUndo(scope) names what the action touches. Parts not named reuse the
 * previous snapshot's copy, which is already immutable. That matters at the
 * Maximum detail preset: at N=501 a full snapshot is ~1.5 MB (grid 0.5 +
 * density 1.0), so 30 naive steps would be ~45 MB; with the hint a density
 * stroke never re-clones the grid and a paint stroke never re-clones density. */

const MAX_UNDO_STEPS = 30;
let undoStack = [];
let redoStack = [];

/* Reuse is only sound if a part is provably unchanged since the older copy was
   made — the previous snapshot was taken *before* the previous action mutated
   things, so "the caller didn't name this part" is not enough on its own.
   Each part carries a version, bumped when an action declares it will change
   it; a copy may be shared only while the versions still match. */
const stateVersion = { grid: 0, terrainTypes: 0, density: 0 };

function bumpVersions(scope) {
  for (const part of Object.keys(stateVersion)) {
    if (!scope || scope === "all" || scope.includes(part)) stateVersion[part]++;
  }
  // "planner" edits (blobs, zones, start) don't touch the density grid, but
  // everything else about them is cloned outright, so no version is needed.
}

/* scope may name "grid", "density", "terrainTypes", "planner", or "all". */
function snapshotState(scope, prev) {
  const unchanged = (part) =>
    prev && prev.versions && prev.versions[part] === stateVersion[part];
  const reuse = (part, make) =>
    unchanged(part) && prev[part] !== undefined ? prev[part] : make();

  const snap = {
    N,
    versions: { ...stateVersion },
    grid: reuse("grid", () => grid.slice()),
    terrainTypes: reuse("terrainTypes", () => terrainTypes.map((t) => ({ ...t }))),
    nextTerrainId,
    defaultTerrainId,
  };
  if (typeof plannerSnapshot === "function") {
    const reusablePlanner =
      unchanged("density") && prev.planner ? prev.planner : null;
    snap.planner = plannerSnapshot(reusablePlanner);
  }
  return snap;
}

function restoreSnapshot(snap) {
  N = snap.N;
  grid = Uint16Array.from(snap.grid);
  terrainTypes = snap.terrainTypes.map((t) => ({ ...t }));
  nextTerrainId = snap.nextTerrainId;
  defaultTerrainId = snap.defaultTerrainId;
  if (!terrainTypes.some((t) => t.id === selectedTerrainId)) {
    selectedTerrainId = terrainTypes[0].id;
  }
  rebuildIdToTerrain();
  gridSizeInput.value = N;
  sizeCanvas();
  renderPalette();
  renderTerrainTable();
  fullRedraw();
  // Restore the planner layers directly -- deliberately NOT via
  // plannerOnGridResized(), which clears the very layers being restored.
  if (snap.planner && typeof plannerRestore === "function") plannerRestore(snap.planner);
  if (typeof wzAfterRestore === "function") wzAfterRestore();
  bumpVersions("all");
  scheduleSave();
}

function updateUndoRedoButtons() {
  undoBtn.disabled = undoStack.length === 0;
  redoBtn.disabled = redoStack.length === 0;
}

function pushUndo(scope) {
  undoStack.push(snapshotState(scope, undoStack[undoStack.length - 1]));
  // The caller is about to mutate these, so later snapshots must re-clone them
  bumpVersions(scope);
  if (undoStack.length > MAX_UNDO_STEPS) undoStack.shift();
  redoStack = [];
  updateUndoRedoButtons();
}

function undo() {
  if (undoStack.length === 0) return;
  const current = snapshotState();
  const prev = undoStack.pop();
  redoStack.push(current);
  restoreSnapshot(prev);
  updateUndoRedoButtons();
}

function redo() {
  if (redoStack.length === 0) return;
  const current = snapshotState();
  const next = redoStack.pop();
  undoStack.push(current);
  restoreSnapshot(next);
  updateUndoRedoButtons();
}

function resetUndoHistory() {
  undoStack = [];
  redoStack = [];
  updateUndoRedoButtons();
}

undoBtn.addEventListener("click", undo);
redoBtn.addEventListener("click", redo);

window.addEventListener("keydown", (e) => {
  const active = document.activeElement;
  const tag = active ? active.tagName : "";
  // Only *text-entry* controls should swallow Ctrl+Z so their native undo
  // works. A range slider or checkbox is an INPUT too, and treating those as
  // editable left Ctrl+Z dead right after dragging an exposure slider.
  const TEXT_TYPES = ["text", "number", "search", "email", "url", "password", "tel"];
  const isEditable =
    tag === "TEXTAREA" ||
    (active && active.isContentEditable) ||
    (tag === "INPUT" && TEXT_TYPES.includes((active.type || "text").toLowerCase()));
  if (isEditable) return; // let native undo work in text fields

  const ctrlOrCmd = e.ctrlKey || e.metaKey;
  if (!ctrlOrCmd) return;
  const key = e.key.toLowerCase();
  if (key === "z" && !e.shiftKey) {
    e.preventDefault();
    undo();
  } else if ((key === "z" && e.shiftKey) || key === "y") {
    e.preventDefault();
    redo();
  }
});

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return { r: 200, g: 200, b: 200 };
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) };
}

function rebuildIdToTerrain() {
  idToTerrain = new Map(terrainTypes.map((t) => [t.id, t]));
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
    }
    h *= 60;
  }
  return { h, s, l, chroma: max - min };
}

function hueDiffDeg(h1, h2) {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}

// Perceptual-ish distance in HSL space, not raw RGB. Real map tiles use pale,
// desaturated colors (e.g. OSM's forest green is close to white) that plain
// RGB distance pulls toward whichever palette swatch is lightest, regardless
// of hue. Near-gray colors have meaningless hue, so they're compared purely
// by lightness (with a penalty for a gray-vs-colored mismatch); two actual
// colors are compared mostly by hue, since a pale and a vivid shade of the
// same hue should still match (pale OSM green vs. a vivid "Forest" swatch).
const GRAY_SATURATION_THRESHOLD = 0.15;

// HSL saturation is numerically unstable near white/black: as lightness
// approaches 1 (or 0), s = delta/(2-max-min) has a near-zero denominator, so
// even a 1-unit RGB difference — plain antialiasing/compression noise around
// a white road line — can compute as s≈1.0, "fully saturated". That spurious
// saturation was pulling near-white road pixels toward "Farmland" by fake
// hue similarity instead of being recognized as neutral. Below this absolute
// (lightness-independent) RGB spread, treat a color as gray regardless of
// what its computed saturation says. Kept well under Farmland's own real
// chroma (~8/255 at its reference color) so this doesn't swallow legitimate
// pale-but-tinted colors, just genuine near-white/near-black noise.
const MIN_CHROMA_FOR_HUE = 4 / 255;

function colorDistance(rgbA, rgbB) {
  const a = rgbToHsl(rgbA.r, rgbA.g, rgbA.b);
  const b = rgbToHsl(rgbB.r, rgbB.g, rgbB.b);
  const aGray = a.s < GRAY_SATURATION_THRESHOLD || a.chroma < MIN_CHROMA_FOR_HUE;
  const bGray = b.s < GRAY_SATURATION_THRESHOLD || b.chroma < MIN_CHROMA_FOR_HUE;
  const dl = a.l - b.l;
  if (aGray || bGray) {
    const grayMismatchPenalty = aGray !== bGray ? 0.5 : 0;
    return grayMismatchPenalty + dl * dl;
  }
  const dh = hueDiffDeg(a.h, b.h) / 180;
  const ds = a.s - b.s;
  return dh * dh * 4 + dl * dl * 0.3 + ds * ds * 0.3;
}

function nearestTerrainId(r, g, b) {
  let bestId = terrainTypes[0].id;
  let bestDist = Infinity;
  const sample = { r, g, b };
  for (const t of terrainTypes) {
    const trgb = hexToRgb(t.matchColor || t.color);
    const dist = colorDistance(trgb, sample);
    if (dist < bestDist) {
      bestDist = dist;
      bestId = t.id;
    }
  }
  return bestId;
}

function randomPastel() {
  const h = Math.floor(Math.random() * 360);
  return `hsl(${h}, 55%, 55%)`;
}

function hslToHex(hslStr) {
  // fallback: draw offscreen to resolve any CSS color to hex
  const d = document.createElement("div");
  d.style.color = hslStr;
  document.body.appendChild(d);
  const rgb = getComputedStyle(d).color;
  document.body.removeChild(d);
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(rgb);
  if (!m) return "#999999";
  return (
    "#" +
    [m[1], m[2], m[3]]
      .map((v) => parseInt(v, 10).toString(16).padStart(2, "0"))
      .join("")
  );
}

/* ---------- Persistence ---------- */

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveToStorage, 400);
}

function saveToStorage() {
  const payload = {
    paletteVersion: PALETTE_VERSION,
    terrainTypes,
    nextTerrainId,
    N,
    grid: Array.from(grid),
    selectedTerrainId,
    defaultTerrainId,
    displaySizePx,
    brushSize,
    planner:
      typeof plannerSerialize === "function" ? plannerSerialize() : undefined,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch (e) {
    console.warn("Autosave failed:", e);
  }
}

function loadFromStorage() {
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch (e) {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

/* ---------- Grid lifecycle ---------- */

function createGrid(newN, fillId) {
  N = newN;
  grid = new Uint16Array(N * N).fill(fillId);
  defaultTerrainId = fillId;
  // Resize the planner's cell-indexed layers BEFORE anything redraws. Shrinking
  // the grid used to leave a larger density array in place, and the redraw that
  // sizeCanvas() triggers threw RangeError partway through createGrid — so this
  // very call never completed and the planner kept stale, wrongly-sized layers.
  if (typeof plannerOnGridResized === "function") plannerOnGridResized(N);
  sizeCanvas();
  fullRedraw();
}

function computeAutoDisplaySize(n) {
  return Math.max(DISPLAY_MIN, Math.min(DISPLAY_MAX, n * DISPLAY_SCALE));
}

function sizeCanvas() {
  canvas.width = N;
  canvas.height = N;
  // The requested size goes on the wrap, not the canvas: the canvas fills the
  // wrap at 100% and the wrap is capped at max-width: 100%, so a screen
  // narrower than displaySizePx scales the whole map down instead of clipping
  // it. canvas.parentElement rather than a cached node because the wizard
  // re-parents the wrap between the two tabs.
  canvas.parentElement.style.width = displaySizePx + "px";
  if (typeof plannerOnCanvasResized === "function") plannerOnCanvasResized();
}

function gridHasNonDefaultPaint() {
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== defaultTerrainId) return true;
  }
  return false;
}

/* ---------- Rendering ---------- */

function fullRedraw() {
  const imgData = ctx.createImageData(N, N);
  const data = imgData.data;
  for (let row = 0; row < N; row++) {
    for (let col = 0; col < N; col++) {
      const idx = row * N + col;
      const terrain = idToTerrain.get(grid[idx]) || terrainTypes[0];
      const { r, g, b } = hexToRgb(terrain.color);
      const p = idx * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

function paintCellPixel(row, col, terrainId) {
  const terrain = idToTerrain.get(terrainId);
  ctx.fillStyle = terrain.color;
  ctx.fillRect(col, row, 1, 1);
}

/* ---------- Painting interaction ---------- */

function clientToCell(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  let col = Math.floor(((clientX - rect.left) / rect.width) * N);
  let row = Math.floor(((clientY - rect.top) / rect.height) * N);
  col = Math.max(0, Math.min(N - 1, col));
  row = Math.max(0, Math.min(N - 1, row));
  return { row, col };
}

function paintAt(clientX, clientY) {
  const { row, col } = clientToCell(clientX, clientY);
  const idx = row * N + col;
  if (idx === lastPaintedIndex) return;
  lastPaintedIndex = idx;

  const half = Math.floor((brushSize - 1) / 2);
  const rowStart = Math.max(0, row - half);
  const rowEnd = Math.min(N - 1, row + (brushSize - 1 - half));
  const colStart = Math.max(0, col - half);
  const colEnd = Math.min(N - 1, col + (brushSize - 1 - half));

  for (let r = rowStart; r <= rowEnd; r++) {
    for (let c = colStart; c <= colEnd; c++) {
      const i = r * N + c;
      if (grid[i] !== selectedTerrainId) {
        grid[i] = selectedTerrainId;
        paintCellPixel(r, c, selectedTerrainId);
      }
    }
  }
}

/* Pointer Events rather than mouse events, so one set of handlers serves mouse,
   touch and pen. Mouse-only listeners made every drag interaction -- painting,
   density strokes, safe-zone drags, the step-1 map recentre -- dead on a phone:
   a touch tap synthesises a click, but a touch drag is claimed by the browser
   for scrolling and never produces a mousemove. (`touch-action: none` on
   .canvas-wrap is the other half of that fix.)

   Only the first pointer down is tracked, so the second finger of a pinch
   doesn't paint a stray stroke. */
let activePointerId = null;

canvas.addEventListener("pointerdown", (e) => {
  if (activePointerId !== null) return; // a second finger; ignore it
  activePointerId = e.pointerId;
  // Keep receiving moves even when the finger slides off the canvas, which
  // replaces what the window-level mouseup and mouseleave used to cover.
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch (err) {
    /* capture is best-effort; the handlers still work without it */
  }

  // Step 1 of the guided tab shows the real map and drags to recentre, so it
  // claims the pointer before painting or any planner mode can.
  if (typeof wzHandlesPointer === "function" && wzHandlesPointer()) {
    wzPointerDown(e);
    return;
  }
  // Planner modes (blob/density/target/start) take over the canvas; terrain
  // painting only runs in the default mode. Guarded so app.js still works
  // standalone without planner.js.
  if (typeof plannerHandlesPointer === "function" && plannerHandlesPointer()) {
    plannerPointerDown(e);
    return;
  }
  pushUndo("grid");
  isPainting = true;
  lastPaintedIndex = -1;
  paintAt(e.clientX, e.clientY);
});

canvas.addEventListener("pointermove", (e) => {
  // Hover still moves the mouse cursor with no button held; the individual
  // handlers already no-op unless a drag is in progress.
  if (activePointerId !== null && e.pointerId !== activePointerId) return;
  if (typeof wzHandlesPointer === "function" && wzHandlesPointer()) {
    wzPointerMove(e);
    return;
  }
  if (typeof plannerHandlesPointer === "function" && plannerHandlesPointer()) {
    plannerPointerMove(e);
    return;
  }
  if (!isPainting) return;
  paintAt(e.clientX, e.clientY);
});

/* pointercancel matters on iOS: the system can take the gesture over mid-stroke
   (an edge swipe, an incoming call) and no pointerup ever arrives. Without this
   isPainting would latch on and the next tap would paint a line across the map. */
function endCanvasPointer(e) {
  if (e && activePointerId !== null && e.pointerId !== activePointerId) return;
  activePointerId = null;
  lastPaintedIndex = -1;
  if (isPainting) {
    isPainting = false;
    scheduleSave();
  }
}

window.addEventListener("pointerup", endCanvasPointer);
window.addEventListener("pointercancel", endCanvasPointer);

/* ---------- Palette ---------- */

function renderPalette() {
  paletteEl.innerHTML = "";
  terrainTypes.forEach((t) => {
    const row = document.createElement("div");
    row.className = "swatch-row" + (t.id === selectedTerrainId ? " selected" : "");
    row.innerHTML = `
      <span class="swatch-chip" style="background:${t.color}"></span>
      <span class="swatch-name">${escapeHtml(t.name)}</span>
      <span class="swatch-coef">${t.coefficient}</span>
    `;
    row.addEventListener("click", () => {
      selectedTerrainId = t.id;
      renderPalette();
    });
    paletteEl.appendChild(row);
  });
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

/* ---------- Terrain table ---------- */

/* Settings controls (terrain name, colour, exposure) fire `input` on every
   keystroke and every slider pixel. Snapshot once when the interaction starts
   so one rename or one drag is one undo step, not dozens. */
function armUndoOnInteraction(el, scope) {
  let armed = false;
  const arm = () => {
    if (armed) return;
    armed = true;
    pushUndo(scope);
  };
  const disarm = () => { armed = false; };
  el.addEventListener("focus", arm);
  el.addEventListener("pointerdown", arm);
  el.addEventListener("blur", disarm);
  el.addEventListener("pointerup", disarm);
  el.addEventListener("change", disarm);
}

function renderTerrainTable() {
  tableBody.innerHTML = "";
  terrainTypes.forEach((t) => {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = t.name;
    armUndoOnInteraction(nameInput, "terrainTypes");
    nameInput.addEventListener("input", () => {
      t.name = nameInput.value;
      renderPalette();
      scheduleSave();
    });
    nameTd.appendChild(nameInput);

    const colorTd = document.createElement("td");
    const colorInput = document.createElement("input");
    colorInput.type = "color";
    colorInput.value = t.color;
    armUndoOnInteraction(colorInput, "terrainTypes");
    colorInput.addEventListener("input", () => {
      t.color = colorInput.value;
      renderPalette();
      fullRedraw();
      scheduleSave();
    });
    colorTd.appendChild(colorInput);

    const coefTd = document.createElement("td");
    const coefInput = document.createElement("input");
    coefInput.type = "number";
    coefInput.step = "0.01";
    coefInput.min = "0";
    coefInput.max = "1";
    coefInput.title = "Exposure index: 0 = full cover (can't be spotted), 1 = fully visible (no cover)";
    coefInput.value = t.coefficient;
    armUndoOnInteraction(coefInput, "terrainTypes");
    coefInput.addEventListener("input", () => {
      const v = parseFloat(coefInput.value);
      t.coefficient = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
      renderPalette();
      scheduleSave();
    });
    coefInput.addEventListener("change", () => {
      coefInput.value = t.coefficient;
    });
    coefTd.appendChild(coefInput);

    const delTd = document.createElement("td");
    const delBtn = document.createElement("button");
    delBtn.textContent = "Delete";
    delBtn.className = "danger";
    delBtn.disabled = terrainTypes.length <= 1;
    delBtn.addEventListener("click", () => deleteTerrain(t.id));
    delTd.appendChild(delBtn);

    tr.appendChild(nameTd);
    tr.appendChild(colorTd);
    tr.appendChild(coefTd);
    tr.appendChild(delTd);
    tableBody.appendChild(tr);
  });
}

function deleteTerrain(id) {
  if (terrainTypes.length <= 1) return;
  const idx = terrainTypes.findIndex((t) => t.id === id);
  if (idx === -1) return;
  pushUndo("grid,terrainTypes");
  terrainTypes.splice(idx, 1);
  rebuildIdToTerrain();

  const fallbackId = terrainTypes[0].id;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === id) grid[i] = fallbackId;
  }
  if (defaultTerrainId === id) defaultTerrainId = fallbackId;
  if (selectedTerrainId === id) selectedTerrainId = fallbackId;

  renderPalette();
  renderTerrainTable();
  fullRedraw();
  scheduleSave();
}

document.getElementById("addTerrainBtn").addEventListener("click", () => {
  pushUndo("terrainTypes");
  const id = nextTerrainId++;
  const color = hslToHex(randomPastel());
  terrainTypes.push({ id, name: "New Terrain", color, coefficient: 1.0 });
  rebuildIdToTerrain();
  renderPalette();
  renderTerrainTable();
  scheduleSave();
});

/* ---------- Grid controls ---------- */

document.getElementById("resizeBtn").addEventListener("click", () => {
  let requested = parseInt(gridSizeInput.value, 10);
  if (!Number.isFinite(requested)) return;
  requested = Math.max(MIN_N, Math.min(MAX_N, requested));
  gridSizeInput.value = requested;

  if (grid.length && gridHasNonDefaultPaint()) {
    const ok = window.confirm(
      "Resizing clears the current grid and any painted terrain. Continue?"
    );
    if (!ok) return;
  }
  pushUndo("all");
  createGrid(requested, terrainTypes[0].id);
  scheduleSave();
});

document.getElementById("fillAllBtn").addEventListener("click", () => {
  pushUndo("grid");
  grid.fill(selectedTerrainId);
  fullRedraw();
  scheduleSave();
});

canvasSizeInput.addEventListener("change", () => {
  let v = parseInt(canvasSizeInput.value, 10);
  if (!Number.isFinite(v)) return;
  v = Math.max(MIN_DISPLAY_PX, Math.min(MAX_DISPLAY_PX, v));
  canvasSizeInput.value = v;
  displaySizePx = v;
  sizeCanvas();
  scheduleSave();
});

/* ---------- Location lookup + map fetch ---------- */
/* Geocodes via Nominatim, fetches basemap tiles around the point, and
   composites them into a single image that's loaded through the same overlay
   pipeline as a manually-uploaded file. Both endpoints were verified to send
   Access-Control-Allow-Origin, so canvas pixel reads on the composite are safe.

   The map tiles come from CARTO's "voyager_nolabels" style rather than
   OSM's own tile.openstreetmap.org, specifically because OSM's standard
   style bakes text labels (street/place names) into the raster — those
   pixels have no real terrain meaning but auto-fill can't tell that, so they
   were getting misclassified as terrain (usually dark text -> "Road").
   voyager_nolabels has no text baked in at all, and — unlike CARTO's other
   label-free style, "light_nolabels" (Positron), which is nearly monochrome
   and would collapse our hue-based terrain matching — still keeps clear hue
   separation between water/parks/land, verified directly against
   nearestTerrainId before adopting it. */

function lonLatToGlobalPixel(lon, lat, zoom) {
  const n = Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * n * 256;
  const latRad = (lat * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n * 256;
  return { x, y };
}

function metersPerPixel(lat, zoom) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}

function fetchTileImage(urlTemplate, z, x, y) {
  const n = Math.pow(2, z);
  const xw = ((x % n) + n) % n; // wrap longitude around the antimeridian
  const url = urlTemplate
    .replace("{z}", String(z))
    .replace("{x}", String(xw))
    .replace("{y}", String(y));
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    const timer = setTimeout(() => {
      img.src = ""; // drop the in-flight load rather than leaving it pending
      settle(reject, new Error(`Timed out loading tile ${url}`));
    }, TILE_LOAD_TIMEOUT_MS);
    img.onload = () => settle(resolve, img);
    img.onerror = () => settle(reject, new Error(`Failed to load tile ${url}`));
    img.src = url;
  });
}

async function runWithConcurrency(items, worker, concurrency) {
  let idx = 0;
  async function runner() {
    while (idx < items.length) {
      const i = idx++;
      await worker(items[i]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, runner)
  );
}

// Shared by both the OSM map fetch and the elevation fetch: picks a zoom level
// that keeps the composited image around TARGET_SOURCE_PX regardless of the
// requested area width, then works out exactly which tiles are needed.
function computeTileFetchPlan(lat, lon, areaMeters, maxZoom) {
  const wantedMpp = areaMeters / TARGET_SOURCE_PX;
  let zoom = Math.round(
    Math.log2((156543.03392 * Math.cos((lat * Math.PI) / 180)) / wantedMpp)
  );
  zoom = Math.max(1, Math.min(maxZoom, zoom));

  const mpp = metersPerPixel(lat, zoom);
  const desiredPx = Math.max(16, Math.round(areaMeters / mpp));

  const center = lonLatToGlobalPixel(lon, lat, zoom);
  const left = center.x - desiredPx / 2;
  const top = center.y - desiredPx / 2;

  const tileMinX = Math.floor(left / 256);
  const tileMaxX = Math.floor((left + desiredPx - 1) / 256);
  const tileMinY = Math.floor(top / 256);
  const tileMaxY = Math.floor((top + desiredPx - 1) / 256);

  const tileCoords = [];
  for (let ty = tileMinY; ty <= tileMaxY; ty++) {
    for (let tx = tileMinX; tx <= tileMaxX; tx++) {
      tileCoords.push({ tx, ty });
    }
  }
  if (tileCoords.length > MAX_MAP_TILES) {
    throw new Error(
      `That area needs ${tileCoords.length} map tiles (max ${MAX_MAP_TILES}). Try a smaller area width.`
    );
  }
  return { zoom, desiredPx, left, top, tileCoords };
}

async function fetchTileComposite(urlTemplate, lat, lon, areaMeters, maxZoom, onProgress) {
  const plan = computeTileFetchPlan(lat, lon, areaMeters, maxZoom);
  const composite = document.createElement("canvas");
  composite.width = plan.desiredPx;
  composite.height = plan.desiredPx;
  const compCtx = composite.getContext("2d");
  // plan.left/top are fractional (a sub-pixel geographic offset), so drawing
  // each tile at its raw tx*256-left position places it at a non-integer
  // pixel. Some browsers (observed on Safari/macOS) rasterize that with a
  // faint blended/gapped seam at tile edges instead of butting them exactly
  // together — for elevation data those blended-away pixels decode to a
  // corrupted value, and since the grayscale preview min-max normalizes the
  // whole image, that seam stretches into a stark line. Rounding each
  // tile's draw position to the nearest integer pixel keeps every tile
  // exactly 256px apart (since 256 is itself an integer) while eliminating
  // the sub-pixel placement that causes the seam; disabling image smoothing
  // removes any remaining GPU-side blending since tiles are drawn 1:1, no
  // scaling needed.
  compCtx.imageSmoothingEnabled = false;

  /* Every tile must arrive, or the composite is a lie: a missing tile leaves a
     black rectangle that looks like unmapped ground, and auto-fill would happily
     classify it. An earlier version tolerated scattered failures and only gave up
     after several in a row, which produced exactly that -- a map with black holes
     and no error to explain them.
     
     So: retry individual tiles, since the usual cause is transient rate limiting
     rather than a dead host, and treat any tile still missing at the end as a
     failure of this provider so the caller can try the next one. */
  const host = (() => {
    try { return new URL(urlTemplate).host; } catch (e) { return "the tile server"; }
  })();
  let done = 0;
  let firstFailure = null;
  let aborted = false;
  const missing = [];
  const total = plan.tileCoords.length;

  await runWithConcurrency(
    plan.tileCoords,
    async ({ tx, ty }) => {
      if (aborted) return;                       // this provider is already lost
      for (let attempt = 0; attempt <= TILE_RETRIES; attempt++) {
        try {
          const img = await fetchTileImage(urlTemplate, plan.zoom, tx, ty);
          compCtx.drawImage(img, Math.round(tx * 256 - plan.left), Math.round(ty * 256 - plan.top));
          done++;
          if (onProgress) onProgress(done, total, host);
          return;
        } catch (e) {
          if (!firstFailure) firstFailure = e;
          if (aborted) return;
          if (attempt < TILE_RETRIES) {
            // Back off before retrying; a rate limiter wants time, not another
            // immediate request.
            await new Promise((r) => setTimeout(r, TILE_RETRY_DELAY_MS * (attempt + 1)));
          }
        }
      }
      missing.push({ tx, ty });
      /* Stop the moment a couple of tiles are unrecoverable. A host that stalls
         rather than refusing costs a full timeout per attempt, so without this
         a blocked provider works through every tile three times over before
         admitting defeat -- minutes of "Fetching map tiles..." to reach a
         conclusion the first two tiles already established, and then the same
         again for each provider in the fallback chain. */
      if (missing.length >= TILE_ABORT_AFTER) aborted = true;
      done++;
      if (onProgress) onProgress(done, total, host);
    },
    TILE_FETCH_CONCURRENCY
  );

  if (missing.length) {
    throw new Error(
      `Could not load map tiles from ${host}` +
      (aborted ? ` — gave up after ${missing.length} failed`
               : ` — ${missing.length} of ${total} failed`) +
      `. The host may be rate limiting or blocked here.` +
      ` (${firstFailure ? firstFailure.message : "no detail"})`
    );
  }

  return { canvas: composite, desiredPx: plan.desiredPx, zoom: plan.zoom };
}

/* OpenStreetMap's own tiles, which need no key.
 *
 * This used to be CARTO's voyager_nolabels, chosen because it renders no text:
 * labels would have been classified as terrain. That constraint is gone now that
 * land cover comes from OSM tags rather than tile pixels (see osm.js), so the
 * basemap is purely decorative and its labels are a help rather than a hazard.
 * Dropping CARTO also drops its API-key requirement and its watermark, and gets
 * ahead of its raster basemaps being retired.
 *
 * OSM's tile policy expects light use and an identifying Referer, which the
 * browser sends automatically. A whole map fetch is 25-42 tiles. */
const MAP_TILE_TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

/* Alternates, tried in order when the one before it cannot be reached. All are
   keyless and all render OSM data, so which one answers changes only the look --
   nothing reads these pixels now that terrain comes from OSM tags. Having more
   than one matters because a single blocked host is otherwise the difference
   between a working map and a blank stage: a content blocker, a filtering
   network or Private Relay can refuse one domain while leaving another alone. */
const MAP_TILE_FALLBACKS = [
  MAP_TILE_TEMPLATE,
  "https://tile.openstreetmap.de/{z}/{x}/{y}.png",
  // Humanitarian style, served by OSM France. CyclOSM was here and 404s on every
  // path now, which made the last fallback useless -- verify a provider actually
  // answers before trusting it as a backstop.
  "https://a.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
];

function mapTileTemplate() {
  return MAP_TILE_TEMPLATE;
}

async function fetchMapOverlay(lat, lon, areaMeters, onProgress) {
  let lastError = null;
  for (const template of MAP_TILE_FALLBACKS) {
    try {
      const { canvas: composite, zoom } = await fetchTileComposite(
        template, lat, lon, areaMeters, 19,
        (done, total) => onProgress && onProgress(done, total, new URL(template).host)
      );
      return { canvas: composite, zoom };
    } catch (e) {
      lastError = e;   // try the next provider rather than giving up on one host
    }
  }
  throw lastError || new Error("no tile provider could be reached");
}

function parseLatLon(str) {
  const parts = str.split(",").map((s) => parseFloat(s.trim()));
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
    return null;
  }
  const [lat, lon] = parts;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/* ---------- Elevation → walking speed (Tangram Heightmapper's data source) ---------- */
/* Replicates ElevationGrayScale.m: fetch elevation, take the 4-directional
   absolute slope (replicate-padded like MATLAB's padarray), then run it
   through the Gaussian speed curve. Unlike the original script, elevation
   comes from decoded Terrarium tiles in real meters directly, rather than a
   grayscale PNG rescaled by a manually-guessed min/max elevation range, so
   there's one less place for error to creep in. */

const ELEVATION_TILE_TEMPLATE =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const ELEVATION_MAX_ZOOM = 14; // matches Heightmapper's own scene.yaml cap

// Elevation is kept at its own native tile resolution throughout — it isn't
// resampled to match the terrain grid's N, since that would needlessly
// upsample or throw away detail for no reason (the two are independent
// datasets that just happen to share a lat/lon + area width).
let elevationSrcGrid = null; // Float64Array(srcSize*srcSize), decoded elevation in meters
let elevationSrcSize = 0;
let elevationAreaMeters = null; // area width (m) used for the fetch that produced elevationSrcGrid
let elevationSpeedGrid = null; // Float64Array(srcSize*srcSize), computed walking speed

function decodeTerrariumComposite(canvas, size) {
  const cctx = canvas.getContext("2d");
  const data = cctx.getImageData(0, 0, size, size).data;
  const elevation = new Float64Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const p = i * 4;
    elevation[i] = data[p] * 256 + data[p + 1] + data[p + 2] / 256 - 32768;
  }
  return elevation;
}

// 4-directional absolute slope with replicate-edge padding, matching
// padarray(Elevation, [1,1], 'replicate') + the shifted-neighbor subtraction
// in ElevationGrayScale.m exactly (clamping an out-of-range neighbor index
// back to the edge is equivalent to replicating the edge pixel).
function computeSlopeGrid(elevationNxN, n, areaMeters) {
  const dx = areaMeters / (n - 1);
  const at = (r, c) => {
    const rr = Math.max(0, Math.min(n - 1, r));
    const cc = Math.max(0, Math.min(n - 1, c));
    return elevationNxN[rr * n + cc];
  };
  const slope = new Float64Array(n * n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const center = elevationNxN[r * n + c];
      const north = at(r - 1, c);
      const south = at(r + 1, c);
      const west = at(r, c - 1);
      const east = at(r, c + 1);
      slope[r * n + c] =
        (Math.abs(east - center) +
          Math.abs(west - center) +
          Math.abs(north - center) +
          Math.abs(south - center)) /
        dx /
        4;
    }
  }
  return slope;
}

function computeWalkingSpeedGrid(slopeGrid, params) {
  const out = new Float64Array(slopeGrid.length);
  for (let i = 0; i < slopeGrid.length; i++) {
    const t = params.steepnessScale * slopeGrid[i] + params.offset;
    out[i] = (params.baseline + Math.exp(-(t * t) / params.spread)) * params.kmhFactor;
  }
  return out;
}

function sampleBilinear(src, srcSize, x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(srcSize - 1, x0 + 1);
  const y1 = Math.min(srcSize - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const v00 = src[y0 * srcSize + x0];
  const v10 = src[y0 * srcSize + x1];
  const v01 = src[y1 * srcSize + x0];
  const v11 = src[y1 * srcSize + x1];
  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

// Renders src (srcSize x srcSize) as a min-max-normalized grayscale image
// into destCanvas, resampling to whatever size destCanvas already has, with
// bilinear smoothing — this matters when destCanvas is much bigger than
// srcSize (e.g. displaying/exporting at 1600px when the real tile data tops
// out around 275px), so the upsampled image reads as smooth like a WebGL
// texture rather than visibly blocky nearest-neighbor pixels.
function renderGrayscale(src, srcSize, destCanvas) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < src.length; i++) {
    if (src[i] < min) min = src[i];
    if (src[i] > max) max = src[i];
  }
  const range = Math.max(1e-6, max - min);
  const size = destCanvas.width;
  const dctx = destCanvas.getContext("2d");
  const imgData = dctx.createImageData(size, size);
  for (let row = 0; row < size; row++) {
    const srcY = srcSize <= 1 ? 0 : (row / (size - 1)) * (srcSize - 1);
    for (let col = 0; col < size; col++) {
      const srcX = srcSize <= 1 ? 0 : (col / (size - 1)) * (srcSize - 1);
      const v = sampleBilinear(src, srcSize, srcX, srcY);
      const gray = Math.round(((v - min) / range) * 255);
      const p = (row * size + col) * 4;
      imgData.data[p] = gray;
      imgData.data[p + 1] = gray;
      imgData.data[p + 2] = gray;
      imgData.data[p + 3] = 255;
    }
  }
  dctx.putImageData(imgData, 0, 0);
  return { min, max };
}

function invalidateElevationState() {
  elevationAreaMeters = null;
  elevationSpeedGrid = null;
  elevationSrcGrid = null;
  elevationSrcSize = 0;
  computeSpeedBtn.disabled = true;
  exportElevationBtn.disabled = true;
  previewElevationBtn.disabled = true;
  exportElevationSpeedBtn.disabled = true;
  previewElevationSpeedBtn.disabled = true;
  downloadGrayscaleBtn.disabled = true;
  elevationNativeInfo.textContent = "";
  elevationPreviewCanvas.getContext("2d").clearRect(0, 0, elevationPreviewCanvas.width, elevationPreviewCanvas.height);
}

// gridData is indexed [row * n + col] with row 0 = north (screen top) and
// col 0 = west (screen left), matching the map tiles it was painted/decoded from.
// The solver expects CSV row i to vary with x (increasing east) and CSV column j
// to vary with y (increasing north), so this transposes and flips to match --
// the same reorientation applied to the MATLAB-exported speed matrix.
function reorientForExport(gridData, n) {
  const out = new Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      out[i * n + j] = gridData[(n - 1 - j) * n + i];
    }
  }
  return out;
}

// Undoes reorientForExport the way the solver actually consumes it (CSV row i
// -> x, increasing east; CSV column j -> y, increasing north), laid back out
// north-up (screen row 0 = north) so it can be compared directly against the
// original painted/fetched grid for the preview feature below.
function reconstructFromOriented(oriented, n) {
  const disp = new Array(n * n);
  for (let screenRow = 0; screenRow < n; screenRow++) {
    for (let screenCol = 0; screenCol < n; screenCol++) {
      const x = screenCol;
      const y = n - 1 - screenRow;
      disp[screenRow * n + screenCol] = oriented[x * n + y];
    }
  }
  return disp;
}

function renderTerrainGridToCanvas(idGrid, n, canvas) {
  canvas.width = n;
  canvas.height = n;
  const c = canvas.getContext("2d");
  const imgData = c.createImageData(n, n);
  const data = imgData.data;
  for (let k = 0; k < n * n; k++) {
    const terrain = idToTerrain.get(idGrid[k]) || terrainTypes[0];
    const { r, g, b } = hexToRgb(terrain.color);
    const p = k * 4;
    data[p] = r;
    data[p + 1] = g;
    data[p + 2] = b;
    data[p + 3] = 255;
  }
  c.putImageData(imgData, 0, 0);
}

function renderNumericGridToCanvas(arr, n, canvas) {
  canvas.width = n;
  canvas.height = n;
  const c = canvas.getContext("2d");
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < arr.length; k++) {
    if (arr[k] < min) min = arr[k];
    if (arr[k] > max) max = arr[k];
  }
  const range = Math.max(1e-9, max - min);
  const imgData = c.createImageData(n, n);
  const data = imgData.data;
  for (let k = 0; k < n * n; k++) {
    const gray = Math.round(((arr[k] - min) / range) * 255);
    const p = k * 4;
    data[p] = gray;
    data[p + 1] = gray;
    data[p + 2] = gray;
    data[p + 3] = 255;
  }
  c.putImageData(imgData, 0, 0);
}

function csvSnippet(oriented, n, maxRows, maxCols) {
  const rows = Math.min(n, maxRows);
  const cols = Math.min(n, maxCols);
  let text = `// ${rows} of ${n} CSV rows, ${cols} of ${n} columns each (row varies with x/east, column with y/north)\n`;
  for (let i = 0; i < rows; i++) {
    const vals = [];
    for (let j = 0; j < cols; j++) {
      const v = oriented[i * n + j];
      vals.push(typeof v === "number" && !Number.isInteger(v) ? v.toFixed(4) : String(v));
    }
    text += vals.join(", ") + (cols < n ? ", ..." : "") + "\n";
  }
  if (rows < n) text += "...\n";
  return text;
}

// Shows a preview of what exportGridAsCsv would produce: a side-by-side
// comparison of the current grid against that CSV read back the way the
// solver reads it, plus a literal snippet of the exported values.
function showExportPreview({ title, visualGrid, csvGrid, mode, n }) {
  exportPreviewTitle.textContent = title;

  const orientedVisual = reorientForExport(visualGrid, n);
  const reconstructed = reconstructFromOriented(orientedVisual, n);

  if (mode === "terrain") {
    renderTerrainGridToCanvas(visualGrid, n, previewSourceCanvas);
    renderTerrainGridToCanvas(reconstructed, n, previewExportCanvas);
  } else {
    renderNumericGridToCanvas(visualGrid, n, previewSourceCanvas);
    renderNumericGridToCanvas(reconstructed, n, previewExportCanvas);
  }

  const orientedCsv = reorientForExport(csvGrid, n);
  exportPreviewText.textContent = csvSnippet(orientedCsv, n, 6, 8);

  exportPreviewModal.hidden = false;
}

exportPreviewCloseBtn.addEventListener("click", () => {
  exportPreviewModal.hidden = true;
});
exportPreviewModal.addEventListener("click", (e) => {
  if (e.target === exportPreviewModal) exportPreviewModal.hidden = true;
});

function exportGridAsCsv(gridData, n, filename) {
  const oriented = reorientForExport(gridData, n);
  const lines = new Array(n);
  for (let i = 0; i < n; i++) {
    const values = new Array(n);
    for (let j = 0; j < n; j++) {
      values[j] = oriented[i * n + j];
    }
    lines[i] = values.join(",");
  }
  const csv = lines.join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function getGrayscaleSize() {
  let v = parseInt(grayscaleSizeInput.value, 10);
  if (!Number.isFinite(v)) v = DEFAULT_GRAYSCALE_PX;
  v = Math.max(MIN_GRAYSCALE_PX, Math.min(MAX_GRAYSCALE_PX, v));
  grayscaleSizeInput.value = v;
  return v;
}

function describeResolutionRelation(chosenSize, nativeSize) {
  const factor = chosenSize / nativeSize;
  if (factor > 1.01) return `~${factor.toFixed(1)}x upsampled (interpolated, not real detail)`;
  if (factor < 0.99) return `~${(1 / factor).toFixed(1)}x downsampled from native`;
  return "matches native resolution";
}

function updateElevationPreview() {
  if (!elevationSrcGrid) return;
  const size = getGrayscaleSize();
  elevationPreviewCanvas.width = size;
  elevationPreviewCanvas.height = size;
  const { min, max } = renderGrayscale(elevationSrcGrid, elevationSrcSize, elevationPreviewCanvas);
  const realPixels = elevationSrcSize * elevationSrcSize;
  elevationNativeInfo.textContent =
    `Elevation range: ${min.toFixed(1)}m to ${max.toFixed(1)}m (black = ${min.toFixed(1)}m, white = ${max.toFixed(1)}m). ` +
    `True resolution: ${elevationSrcSize}×${elevationSrcSize} px (${realPixels.toLocaleString()} real data points). ` +
    `Preview/export currently at ${size}×${size} px (${describeResolutionRelation(size, elevationSrcSize)}).`;
}

grayscaleSizeInput.addEventListener("change", updateElevationPreview);

fetchElevationBtn.addEventListener("click", async () => {
  const parsed = parseLatLon(latLonInput.value);
  if (!parsed) {
    elevationStatus.textContent = 'Enter a valid "lat, lon" first (use Search above).';
    return;
  }
  let areaMeters = parseFloat(areaMetersInput.value);
  if (!Number.isFinite(areaMeters)) areaMeters = 500;
  areaMeters = Math.max(MIN_AREA_M, Math.min(MAX_AREA_M, areaMeters));

  fetchElevationBtn.disabled = true;
  elevationStatus.textContent = "Fetching elevation tiles...";
  try {
    const { canvas: composite, desiredPx } = await fetchTileComposite(
      ELEVATION_TILE_TEMPLATE,
      parsed.lat,
      parsed.lon,
      areaMeters,
      ELEVATION_MAX_ZOOM
    );
    const srcElevation = decodeTerrariumComposite(composite, desiredPx);
    elevationAreaMeters = areaMeters;
    elevationSrcGrid = srcElevation;
    elevationSrcSize = desiredPx;
    updateElevationPreview();
    computeSpeedBtn.disabled = false;
    exportElevationBtn.disabled = false;
    previewElevationBtn.disabled = false;
    downloadGrayscaleBtn.disabled = false;
    exportElevationSpeedBtn.disabled = true;
    previewElevationSpeedBtn.disabled = true;
    elevationSpeedGrid = null;
    elevationStatus.textContent = `Fetched elevation for ${areaMeters}m × ${areaMeters}m at native ${desiredPx}×${desiredPx}.`;
  } catch (e) {
    elevationStatus.textContent = "Elevation fetch failed: " + e.message;
  } finally {
    fetchElevationBtn.disabled = false;
  }
});

computeSpeedBtn.addEventListener("click", () => {
  if (!elevationSrcGrid) {
    elevationStatus.textContent = "Fetch elevation first.";
    return;
  }
  const params = {
    baseline: parseFloat(speedBaselineInput.value) || 0,
    steepnessScale: parseFloat(speedScaleInput.value) || 0,
    offset: parseFloat(speedOffsetInput.value) || 0,
    spread: parseFloat(speedSpreadInput.value) || 1,
    kmhFactor: parseFloat(speedKmhInput.value) || 1,
  };
  const slopeGrid = computeSlopeGrid(elevationSrcGrid, elevationSrcSize, elevationAreaMeters);
  elevationSpeedGrid = computeWalkingSpeedGrid(slopeGrid, params);
  exportElevationSpeedBtn.disabled = false;
  previewElevationSpeedBtn.disabled = false;
  elevationStatus.textContent = "Computed walking speed from elevation slope.";
});

exportElevationBtn.addEventListener("click", () => {
  if (!elevationSrcGrid) return;
  exportGridAsCsv(elevationSrcGrid, elevationSrcSize, `elevation_meters_${elevationSrcSize}x${elevationSrcSize}.csv`);
});

previewElevationBtn.addEventListener("click", () => {
  if (!elevationSrcGrid) return;
  showExportPreview({
    title: `Elevation CSV preview (${elevationSrcSize}×${elevationSrcSize})`,
    visualGrid: elevationSrcGrid,
    csvGrid: elevationSrcGrid,
    mode: "numeric",
    n: elevationSrcSize,
  });
});

downloadGrayscaleBtn.addEventListener("click", () => {
  if (!elevationSrcGrid) return;
  const size = getGrayscaleSize();
  const full = document.createElement("canvas");
  full.width = size;
  full.height = size;
  renderGrayscale(elevationSrcGrid, elevationSrcSize, full);
  full.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `elevation_grayscale_${size}x${size}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, "image/png");
});

exportElevationSpeedBtn.addEventListener("click", () => {
  if (!elevationSpeedGrid) return;
  exportGridAsCsv(elevationSpeedGrid, elevationSrcSize, `elevationSpeed_${elevationSrcSize}x${elevationSrcSize}.csv`);
});

previewElevationSpeedBtn.addEventListener("click", () => {
  if (!elevationSpeedGrid) return;
  showExportPreview({
    title: `Elevation speed CSV preview (${elevationSrcSize}×${elevationSrcSize})`,
    visualGrid: elevationSpeedGrid,
    csvGrid: elevationSpeedGrid,
    mode: "numeric",
    n: elevationSrcSize,
  });
});

/* Look a place up through a proxy of ours, never straight from the page.
 *
 * Calling Nominatim directly is fragile: Safari's tracking prevention and
 * content blockers can refuse the cross-origin request outright (which is what
 * once made the search appear to hang forever), and a browser cannot send the
 * identifying User-Agent that Nominatim's usage policy asks for.
 *
 * Order matters. Same origin comes first because that is precisely what Safari
 * does not block -- deployed, that is the Vercel function in api/geocode.py;
 * locally it is server/app.py serving the page. The solver backend is tried
 * next, which covers the editor being opened on a different port during
 * development. The direct call stays last as a bare fallback, knowing it is the
 * one Safari may refuse. */
async function geocodePlace(q) {
  const solverBase = typeof plannerApiBase === "string" ? plannerApiBase : "";
  const sources = ["", solverBase].filter((b, i, all) => all.indexOf(b) === i);

  let lastError = null;
  for (const base of sources) {
    try {
      const res = await fetch(`${base}/api/geocode?q=${encodeURIComponent(q)}`);
      if (!res.ok) throw new Error(`proxy returned ${res.status}`);
      const data = await res.json();
      if (Array.isArray(data)) return data;
      throw new Error(data.error || "unexpected response");
    } catch (e) {
      lastError = e;
    }
  }

  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
  const res = await fetch(url).catch((e) => {
    throw new Error(`${lastError ? lastError.message + "; " : ""}direct lookup failed: ${e.message}`);
  });
  if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
  return res.json();
}

geocodeSearchBtn.addEventListener("click", async () => {
  const q = placeQueryInput.value.trim();
  if (!q) return;
  geocodeStatus.textContent = "Searching...";
  geocodeSearchBtn.disabled = true;
  geocodeResults.innerHTML = "";
  try {
    const results = await geocodePlace(q);
    if (results.length === 0) {
      geocodeStatus.textContent = "No results found.";
      return;
    }
    geocodeStatus.textContent = `${results.length} result(s) — pick one:`;
    results.forEach((r) => {
      const item = document.createElement("div");
      item.className = "geocode-result";
      item.textContent = r.display_name;
      item.addEventListener("click", () => {
        latLonInput.value = `${parseFloat(r.lat).toFixed(6)}, ${parseFloat(r.lon).toFixed(6)}`;
        geocodeStatus.textContent = `Selected: ${r.display_name}`;
      });
      geocodeResults.appendChild(item);
    });
  } catch (e) {
    geocodeStatus.textContent = "Search failed: " + e.message;
  } finally {
    geocodeSearchBtn.disabled = false;
  }
});

fetchMapBtn.addEventListener("click", async () => {
  const parsed = parseLatLon(latLonInput.value);
  if (!parsed) {
    geocodeStatus.textContent = 'Enter a valid "lat, lon" (e.g. 40.3859, -82.3999).';
    return;
  }
  let areaMeters = parseFloat(areaMetersInput.value);
  if (!Number.isFinite(areaMeters)) areaMeters = 500;
  areaMeters = Math.max(MIN_AREA_M, Math.min(MAX_AREA_M, areaMeters));
  areaMetersInput.value = areaMeters;

  fetchMapBtn.disabled = true;
  geocodeStatus.textContent = "Fetching map tiles...";
  try {
    const { canvas: composite, zoom } = await fetchMapOverlay(
      parsed.lat, parsed.lon, areaMeters,
      (done, total, host) => {
        geocodeStatus.textContent =
          `Fetching map tiles… ${done} of ${total}` + (host ? ` from ${host}` : "");
      }
    );
    overlayImg.onload = () => {
      autoFillBtn.disabled = false;
    };
    overlayImg.src = composite.toDataURL("image/png");
    overlayImg.style.display = "block";
    overlaySourceInfo = { type: "map", lat: parsed.lat, lon: parsed.lon, areaMeters, zoom };
    renderAutoFillSourceStatus();
    geocodeStatus.textContent = `Loaded ${areaMeters}m × ${areaMeters}m around (${parsed.lat.toFixed(5)}, ${parsed.lon.toFixed(5)}). Click "Auto-fill from Overlay" to classify terrain.`;
  } catch (e) {
    geocodeStatus.textContent = "Fetch failed: " + e.message;
  } finally {
    fetchMapBtn.disabled = false;
  }
});

/* ---------- Overlay image (visual tracing aid, not persisted/exported) ---------- */

// Tracks where the currently-loaded overlay actually came from, so
// auto-fill's classification can be traced back and independently checked
// (e.g. by revisiting the same coordinates, or re-opening the same file).
let overlaySourceInfo = null; // {type:"map", lat, lon, areaMeters, zoom} | {type:"upload", filename} | null

function renderAutoFillSourceStatus() {
  if (!overlaySourceInfo) {
    autoFillSourceStatus.innerHTML = "";
    return;
  }
  if (overlaySourceInfo.type === "map") {
    const { lat, lon, areaMeters, zoom } = overlaySourceInfo;
    const latStr = lat.toFixed(5);
    const lonStr = lon.toFixed(5);
    const osmUrl = `https://www.openstreetmap.org/#map=${zoom}/${latStr}/${lonStr}`;
    autoFillSourceStatus.innerHTML =
      `Auto-fill source: OpenStreetMap land-cover tags, centered at ${latStr}, ${lonStr}, ` +
      `${areaMeters}m × ${areaMeters}m, zoom ${zoom} — ` +
      `<a href="${osmUrl}" target="_blank" rel="noopener">verify on OpenStreetMap</a>.`;
  } else if (overlaySourceInfo.type === "upload") {
    autoFillSourceStatus.textContent =
      `Auto-fill source: the colours of the uploaded file "${overlaySourceInfo.filename}" ` +
      `— an uploaded image carries no map tags, so it is classified by colour. ` +
      `Verify by re-opening that file yourself.`;
  }
}

overlayFileInput.addEventListener("change", () => {
  const file = overlayFileInput.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    overlayImg.onload = () => {
      autoFillBtn.disabled = false;
    };
    overlayImg.src = reader.result;
    overlayImg.style.display = "block";
    overlaySourceInfo = { type: "upload", filename: file.name };
    renderAutoFillSourceStatus();
  };
  reader.readAsDataURL(file);
});

document.getElementById("removeOverlayBtn").addEventListener("click", () => {
  overlayImg.removeAttribute("src");
  overlayImg.style.display = "none";
  overlayFileInput.value = "";
  autoFillBtn.disabled = true;
  overlaySourceInfo = null;
  renderAutoFillSourceStatus();
});

// Thin/sparse features (streams, individual house footprints) are
// functionally significant even when they cover only a sliver of a grid
// cell's area — but averaging colors first (as an earlier version of this
// did) blends them with a much larger patch of surrounding background into
// some in-between color that no longer resembles the real feature at all,
// which is why they were going uncaptured. Classifying every source pixel
// individually on its own true color, then voting per cell, avoids that
// blending problem entirely. On top of that, a plain vote would still
// nearly always lose to whatever fills most of the cell, since a real
// stream or a house is rarely the outright majority of a coarse grid
// cell's pixels — so these terrains get a presence-based override instead
// of needing a majority, at a threshold tuned per terrain rather than a
// single shared one: individual building footprints measured out to ~1% of
// raw pixels in a fetched Gambier, OH tile — sparser than water lines or
// road segments — so they need a lower bar to ever register at all.
const THIN_FEATURE_THRESHOLDS = {
  water: 0.08,
  road: 0.08,
  urban: 0.04,
}; // terrain name (lowercase) -> min fraction of a cell's pixels; add more if the same issue shows up elsewhere

/* Pixels that belong to text stamped over the map rather than to the map.
 *
 * CARTO watermarks unkeyed raster tiles with a diagonal "API KEY REQUIRED".
 * Measured on a real tile that is ~1.9% of the pixels, and every one of them
 * classifies as Urban -- their neutral grey is nearest to Urban's matchColor
 * #efedea. With urban's presence threshold at 4%, any cell the text crosses
 * flipped to Urban, so auto-fill grew diagonal streaks of buildings that are
 * not there.
 *
 * Nothing genuine in voyager_nolabels is both neutral and this dark: roads
 * render white or near-white, buildings #efedea, water blue, woodland green.
 * (Urban #757575 and Road #2b2b2b are *display* colours -- classification
 * compares against matchColor, which is what the tiles actually contain.) So
 * dropping neutral-and-dark pixels removes the overlay and nothing else, and it
 * keeps working if a key is added later or a future style stamps something new.
 */
const OVERLAY_TEXT_MAX_CHROMA = 0.06;   // near-neutral
/* Sits in a real gap in the data. Binning the near-neutral pixels of a
   watermarked tile by brightness: the solid strokes land at 110-210, their
   anti-aliased edges at 220-235, then nothing until buildings (#efedea, mean
   236.7), land (#fbf8f3, 247.3) and roads (~255). Nothing genuine in this style
   is both neutral and darker than 235 -- a building edge anti-aliased against
   the land blends *between* 236.7 and 247.3, never below. Cutting at 235
   therefore takes the strokes and their edges and leaves real features alone;
   at 200 the edges survived and the streaks were still plainly visible.
   Worth re-checking against a keyed (watermark-free) tile when one is
   available, since that is the only true reference. */
const OVERLAY_TEXT_MAX_MEAN = 235;

function isOverlayTextPixel(r, g, b) {
  const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
  return chroma < OVERLAY_TEXT_MAX_CHROMA && (r + g + b) / 3 < OVERLAY_TEXT_MAX_MEAN;
}

function classifyCellVotes(srcData, srcW, x0, x1, y0, y1) {
  const counts = new Map();
  let total = 0;
  let skipped = 0;
  for (let y = y0; y < y1; y++) {
    let p = (y * srcW + x0) * 4;
    for (let x = x0; x < x1; x++) {
      if (isOverlayTextPixel(srcData[p], srcData[p + 1], srcData[p + 2])) {
        skipped++;
        p += 4;
        continue;
      }
      const id = nearestTerrainId(srcData[p], srcData[p + 1], srcData[p + 2]);
      counts.set(id, (counts.get(id) || 0) + 1);
      total++;   // voted pixels only, so the presence thresholds keep their meaning
      p += 4;
    }
  }

  // A cell buried under the watermark has nothing trustworthy left to vote on;
  // classifying from a handful of survivors is worse than using everything.
  if (total === 0 || skipped > total) {
    counts.clear();
    total = 0;
    for (let y = y0; y < y1; y++) {
      let p = (y * srcW + x0) * 4;
      for (let x = x0; x < x1; x++) {
        const id = nearestTerrainId(srcData[p], srcData[p + 1], srcData[p + 2]);
        counts.set(id, (counts.get(id) || 0) + 1);
        total++;
        p += 4;
      }
    }
  }

  let bestId = null;
  let bestCount = -1;
  for (const [id, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestId = id;
    }
  }

  // If more than one thin-feature terrain clears its own threshold in this
  // cell, prefer whichever has the most pixels among those that qualify.
  let overrideId = null;
  let overrideCount = -1;
  for (const [id, count] of counts) {
    if (id === bestId) continue;
    const terrain = idToTerrain.get(id);
    if (!terrain) continue;
    const threshold = THIN_FEATURE_THRESHOLDS[terrain.name.trim().toLowerCase()];
    if (threshold !== undefined && count / total >= threshold && count > overrideCount) {
      overrideId = id;
      overrideCount = count;
    }
  }

  return overrideId !== null ? overrideId : bestId;
}

function classifyOverlayToGrid(img, destN) {
  const srcW = img.naturalWidth;
  const srcH = img.naturalHeight;
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = srcW;
  srcCanvas.height = srcH;
  const srcCtx = srcCanvas.getContext("2d");
  srcCtx.drawImage(img, 0, 0);
  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const result = new Uint16Array(destN * destN);
  for (let row = 0; row < destN; row++) {
    const y0 = Math.floor((row / destN) * srcH);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) / destN) * srcH));
    for (let col = 0; col < destN; col++) {
      const x0 = Math.floor((col / destN) * srcW);
      const x1 = Math.max(x0 + 1, Math.floor(((col + 1) / destN) * srcW));
      result[row * destN + col] = classifyCellVotes(srcData, srcW, x0, x1, y0, y1);
    }
  }
  return result;
}

/* Runs the fill and reports what actually happened.
 *
 * This used to be the click handler itself, which left the wizard's button no
 * way to know the outcome: it called click() on an async handler and then
 * announced "Filled in from the map" immediately, while Overpass was still
 * being awaited. A failure showed up as a success message over an unchanged
 * grid. Returning a result instead lets every caller tell the truth. */
async function runAutoFill() {
  if (!overlayImg.src || overlayImg.style.display === "none") {
    return { ok: false, reason: "There is no map loaded to read terrain from." };
  }
  const fromMap = overlaySourceInfo && overlaySourceInfo.type === "map"
    && typeof osmBuildQuery === "function";
  if (gridHasNonDefaultPaint()) {
    const ok = window.confirm(
      fromMap
        ? "Auto-fill overwrites the entire grid with land cover from OpenStreetMap. Continue?"
        : "Auto-fill overwrites the entire grid based on the overlay image's colors. Continue?"
    );
    if (!ok) return { ok: false, reason: "Left the grid as it was." };
  }

  let classified, note = "", coverage = null, featureCount = null;
  if (fromMap) {
    const { lat, lon, areaMeters } = overlaySourceInfo;
    autoFillBtn.disabled = true;
    const previous = autoFillSourceStatus.textContent;
    autoFillSourceStatus.textContent = "Reading land cover from OpenStreetMap\u2026";
    try {
      // Same plan the tiles were fetched with, so the two describe the same
      // ground and the result lines up with what is on screen.
      const plan = computeTileFetchPlan(lat, lon, areaMeters, 19);
      const data = await osmLoad(osmBboxForPlan(plan), plan);
      const raster = osmRasterize(data.json, plan, lat);
      const res = osmToGrid(raster, N);
      classified = res.grid;
      coverage = res.coverage;
      featureCount = raster.featureCount;
      note = ` ${(100 * res.coverage).toFixed(0)}% of cells came from a mapped feature`
           + ` (${raster.featureCount} features${data.cached ? ", bundled extract" : ""}).`;
      if (res.coverage < 0.15) {
        note += " That is low \u2014 OpenStreetMap may not cover this area in detail.";
      }
    } catch (e) {
      autoFillSourceStatus.textContent = previous;
      autoFillBtn.disabled = false;
      return { ok: false, reason: "Could not read map data: " + e.message };
    }
    autoFillBtn.disabled = false;
  } else {
    try {
      classified = classifyOverlayToGrid(overlayImg, N);
    } catch (e) {
      return { ok: false, reason: "Could not read the overlay image's pixel data: " + e.message };
    }
  }

  pushUndo("grid");
  for (let i = 0; i < grid.length; i++) {
    grid[i] = classified[i];
  }
  fullRedraw();
  renderAutoFillSourceStatus();
  if (note) autoFillSourceStatus.textContent += note;
  scheduleSave();
  return { ok: true, fromMap, coverage, featureCount, note };
}

/* Two sources, picked by where the overlay came from.
 *
 * A fetched map has a known place and extent, so its terrain is read from
 * OpenStreetMap's tags -- exact land cover instead of a guess from pixel colour.
 * An uploaded image has no tags at all, so colour is the only signal there and
 * the pixel classifier still handles it. */
autoFillBtn.addEventListener("click", async () => {
  const res = await runAutoFill();
  if (!res.ok) autoFillSourceStatus.textContent = res.reason;
});

paintOpacityRange.addEventListener("input", () => {
  canvas.style.opacity = paintOpacityRange.value / 100;
});

brushSizeInput.addEventListener("input", () => {
  let v = parseInt(brushSizeInput.value, 10);
  if (!Number.isFinite(v)) return;
  v = Math.max(MIN_BRUSH, Math.min(MAX_BRUSH, v));
  brushSize = v;
  brushSizeLabel.textContent = String(v);
  scheduleSave();
});

document.getElementById("resetBtn").addEventListener("click", () => {
  const ok = window.confirm(
    "This clears all saved terrain data and restores defaults. Continue?"
  );
  if (!ok) return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    /* ignore */
  }
  overlayImg.removeAttribute("src");
  overlayImg.style.display = "none";
  overlayFileInput.value = "";
  autoFillBtn.disabled = true;
  overlaySourceInfo = null;
  renderAutoFillSourceStatus();
  paintOpacityRange.value = 100;
  canvas.style.opacity = 1;
  brushSize = 1;
  brushSizeInput.value = 1;
  brushSizeLabel.textContent = "1";
  invalidateElevationState();
  grayscaleSizeInput.value = DEFAULT_GRAYSCALE_PX;
  elevationStatus.textContent = "";
  placeQueryInput.value = "";
  latLonInput.value = "";
  geocodeResults.innerHTML = "";
  geocodeStatus.textContent = "";
  resetUndoHistory();
  initState(null);
});

/* ---------- CSV export ---------- */

document.getElementById("exportBtn").addEventListener("click", () => {
  const coefficients = new Float64Array(N * N);
  for (let i = 0; i < grid.length; i++) {
    coefficients[i] = idToTerrain.get(grid[i]).coefficient;
  }
  exportGridAsCsv(coefficients, N, `terrain_${N}x${N}.csv`);
});

previewBtn.addEventListener("click", () => {
  const coefficients = new Float64Array(N * N);
  for (let i = 0; i < grid.length; i++) {
    coefficients[i] = idToTerrain.get(grid[i]).coefficient;
  }
  showExportPreview({
    title: `Terrain CSV preview (${N}×${N})`,
    visualGrid: grid,
    csvGrid: coefficients,
    mode: "terrain",
    n: N,
  });
});

/* ---------- Init ---------- */

/* Re-apply the source's colors to the built-in terrains in a saved palette.
 *
 * Only the terrains that still carry a default's name are touched, and only
 * their two color fields: coefficients, ids, renamed terrains and any types the
 * user added themselves are left exactly as saved. Runs once per palette
 * version bump, so a swatch the user deliberately recolored afterwards sticks.
 * Returns the names it changed, for the status line. */
function migrateDefaultPalette(list) {
  const byName = new Map(
    DEFAULT_TERRAINS.map((t) => [t.name.trim().toLowerCase(), t])
  );
  const changed = [];
  for (const t of list) {
    const def = byName.get((t.name || "").trim().toLowerCase());
    if (!def) continue;
    if (t.color !== def.color || t.matchColor !== def.matchColor) {
      changed.push(t.name);
    }
    t.color = def.color;
    if (def.matchColor) t.matchColor = def.matchColor;
    else delete t.matchColor;
  }
  return changed;
}

function initState(saved) {
  let migrated = false;
  if (saved && Array.isArray(saved.terrainTypes) && saved.terrainTypes.length > 0) {
    terrainTypes = saved.terrainTypes;
    if (saved.paletteVersion !== PALETTE_VERSION) {
      migrated = true;
      const changed = migrateDefaultPalette(terrainTypes);
      if (changed.length) {
        console.info(
          "Restored the default colors for: " + changed.join(", ") +
            ". Re-run auto-fill to reclassify with them."
        );
      }
    }
    nextTerrainId = saved.nextTerrainId || Math.max(...terrainTypes.map((t) => t.id)) + 1;
    rebuildIdToTerrain();

    N = saved.N || DEFAULT_N;
    defaultTerrainId = saved.defaultTerrainId ?? terrainTypes[0].id;
    selectedTerrainId = saved.selectedTerrainId ?? terrainTypes[0].id;
    displaySizePx = saved.displaySizePx || computeAutoDisplaySize(N);
    brushSize = Math.max(MIN_BRUSH, Math.min(MAX_BRUSH, saved.brushSize || 1));
    brushSizeInput.value = brushSize;
    brushSizeLabel.textContent = String(brushSize);

    if (Array.isArray(saved.grid) && saved.grid.length === N * N) {
      grid = Uint16Array.from(saved.grid);
    } else {
      grid = new Uint16Array(N * N).fill(defaultTerrainId);
    }
    gridSizeInput.value = N;
    canvasSizeInput.value = displaySizePx;
    sizeCanvas();
  } else {
    terrainTypes = DEFAULT_TERRAINS.map((t) => ({ ...t }));
    nextTerrainId = terrainTypes.length;
    rebuildIdToTerrain();
    selectedTerrainId = terrainTypes[0].id;
    gridSizeInput.value = DEFAULT_N;
    displaySizePx = computeAutoDisplaySize(DEFAULT_N);
    canvasSizeInput.value = displaySizePx;
    createGrid(DEFAULT_N, terrainTypes[0].id);
  }
  renderPalette();
  renderTerrainTable();
  fullRedraw();
  // On first page load planner.js isn't parsed yet (it loads after app.js and
  // initializes itself); this guarded call covers runtime re-inits (Reset).
  if (typeof plannerInit === "function") plannerInit(saved ? saved.planner : null);
  // Stamp the palette version straight away, or the migration re-runs on every
  // load and keeps overwriting a swatch the user recolored on purpose. Deferred
  // to here (rather than run inline) so the save captures the planner layers
  // that plannerInit just restored instead of blanking them.
  if (migrated) scheduleSave();
}

initState(loadFromStorage());
