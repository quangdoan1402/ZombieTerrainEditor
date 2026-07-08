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
const TARGET_SOURCE_PX = 640;
const MAX_MAP_TILES = 36;
const TILE_FETCH_CONCURRENCY = 4;
const MIN_GRAYSCALE_PX = 64;
const MAX_GRAYSCALE_PX = 4096;
const DEFAULT_GRAYSCALE_PX = 1600;

const DEFAULT_TERRAINS = [
  { id: 0, name: "Open Ground", color: "#cbb676", coefficient: 1.0 },
  { id: 1, name: "Urban", color: "#888888", coefficient: 0.3 },
  { id: 2, name: "Forest", color: "#2e7d32", coefficient: 0.9 },
  { id: 3, name: "Water", color: "#1565c0", coefficient: 0.1 },
  { id: 4, name: "Road", color: "#444444", coefficient: 1.5 },
];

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
const elevationPreviewCanvas = document.getElementById("elevationPreviewCanvas");
const speedBaselineInput = document.getElementById("speedBaselineInput");
const speedScaleInput = document.getElementById("speedScaleInput");
const speedOffsetInput = document.getElementById("speedOffsetInput");
const speedSpreadInput = document.getElementById("speedSpreadInput");
const speedKmhInput = document.getElementById("speedKmhInput");
const computeSpeedBtn = document.getElementById("computeSpeedBtn");
const exportElevationSpeedBtn = document.getElementById("exportElevationSpeedBtn");
const elevationStatus = document.getElementById("elevationStatus");

let isPainting = false;
let lastPaintedIndex = -1;
let saveTimer = null;

/* ---------- Undo / redo ---------- */
/* Snapshots cover everything a grid-mutating action can touch (grid, N,
   terrainTypes) so undoing a terrain deletion can't leave the grid
   referencing a terrain id that no longer exists in the palette. */

const MAX_UNDO_STEPS = 30;
let undoStack = [];
let redoStack = [];

function snapshotState() {
  return {
    N,
    grid: grid.slice(),
    terrainTypes: terrainTypes.map((t) => ({ ...t })),
    nextTerrainId,
    defaultTerrainId,
  };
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
  scheduleSave();
}

function updateUndoRedoButtons() {
  undoBtn.disabled = undoStack.length === 0;
  redoBtn.disabled = redoStack.length === 0;
}

function pushUndo() {
  undoStack.push(snapshotState());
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
  const isEditable = tag === "INPUT" || tag === "TEXTAREA" || (active && active.isContentEditable);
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
  return { h, s, l };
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

function colorDistance(rgbA, rgbB) {
  const a = rgbToHsl(rgbA.r, rgbA.g, rgbA.b);
  const b = rgbToHsl(rgbB.r, rgbB.g, rgbB.b);
  const aGray = a.s < GRAY_SATURATION_THRESHOLD;
  const bGray = b.s < GRAY_SATURATION_THRESHOLD;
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
    const trgb = hexToRgb(t.color);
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
    terrainTypes,
    nextTerrainId,
    N,
    grid: Array.from(grid),
    selectedTerrainId,
    defaultTerrainId,
    displaySizePx,
    brushSize,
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
  sizeCanvas();
  fullRedraw();
}

function computeAutoDisplaySize(n) {
  return Math.max(DISPLAY_MIN, Math.min(DISPLAY_MAX, n * DISPLAY_SCALE));
}

function sizeCanvas() {
  canvas.width = N;
  canvas.height = N;
  canvas.style.width = displaySizePx + "px";
  canvas.style.height = displaySizePx + "px";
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

canvas.addEventListener("mousedown", (e) => {
  pushUndo();
  isPainting = true;
  lastPaintedIndex = -1;
  paintAt(e.clientX, e.clientY);
});

canvas.addEventListener("mousemove", (e) => {
  if (!isPainting) return;
  paintAt(e.clientX, e.clientY);
});

window.addEventListener("mouseup", () => {
  if (isPainting) {
    isPainting = false;
    scheduleSave();
  }
});

canvas.addEventListener("mouseleave", () => {
  lastPaintedIndex = -1;
});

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

function renderTerrainTable() {
  tableBody.innerHTML = "";
  terrainTypes.forEach((t) => {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = t.name;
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
    coefInput.step = "any";
    coefInput.value = t.coefficient;
    coefInput.addEventListener("input", () => {
      const v = parseFloat(coefInput.value);
      t.coefficient = Number.isFinite(v) ? v : 0;
      renderPalette();
      scheduleSave();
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
  pushUndo();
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
  pushUndo();
  createGrid(requested, terrainTypes[0].id);
  scheduleSave();
});

document.getElementById("fillAllBtn").addEventListener("click", () => {
  pushUndo();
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

/* ---------- Location lookup + OSM map fetch ---------- */
/* Geocodes via Nominatim, fetches OSM tiles around the point, and composites
   them into a single image that's loaded through the same overlay pipeline
   as a manually-uploaded file. Both endpoints were verified to send
   Access-Control-Allow-Origin, so canvas pixel reads on the composite are safe. */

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
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load tile ${url}`));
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

async function fetchTileComposite(urlTemplate, lat, lon, areaMeters, maxZoom) {
  const plan = computeTileFetchPlan(lat, lon, areaMeters, maxZoom);
  const composite = document.createElement("canvas");
  composite.width = plan.desiredPx;
  composite.height = plan.desiredPx;
  const compCtx = composite.getContext("2d");

  await runWithConcurrency(
    plan.tileCoords,
    async ({ tx, ty }) => {
      const img = await fetchTileImage(urlTemplate, plan.zoom, tx, ty);
      compCtx.drawImage(img, tx * 256 - plan.left, ty * 256 - plan.top);
    },
    TILE_FETCH_CONCURRENCY
  );

  return { canvas: composite, desiredPx: plan.desiredPx };
}

const OSM_TILE_TEMPLATE = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

async function fetchMapOverlay(lat, lon, areaMeters) {
  const { canvas: composite } = await fetchTileComposite(
    OSM_TILE_TEMPLATE,
    lat,
    lon,
    areaMeters,
    19
  );
  return composite;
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
}

function invalidateElevationState() {
  elevationAreaMeters = null;
  elevationSpeedGrid = null;
  elevationSrcGrid = null;
  elevationSrcSize = 0;
  computeSpeedBtn.disabled = true;
  exportElevationBtn.disabled = true;
  exportElevationSpeedBtn.disabled = true;
  downloadGrayscaleBtn.disabled = true;
  elevationPreviewCanvas.getContext("2d").clearRect(0, 0, elevationPreviewCanvas.width, elevationPreviewCanvas.height);
}

function exportGridAsCsv(gridData, n, filename) {
  const lines = new Array(n);
  for (let row = 0; row < n; row++) {
    const values = new Array(n);
    for (let col = 0; col < n; col++) {
      values[col] = gridData[row * n + col];
    }
    lines[row] = values.join(",");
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

function updateElevationPreview() {
  if (!elevationSrcGrid) return;
  const size = getGrayscaleSize();
  elevationPreviewCanvas.width = size;
  elevationPreviewCanvas.height = size;
  renderGrayscale(elevationSrcGrid, elevationSrcSize, elevationPreviewCanvas);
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
    downloadGrayscaleBtn.disabled = false;
    exportElevationSpeedBtn.disabled = true;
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
  elevationStatus.textContent = "Computed walking speed from elevation slope.";
});

exportElevationBtn.addEventListener("click", () => {
  if (!elevationSrcGrid) return;
  exportGridAsCsv(elevationSrcGrid, elevationSrcSize, `elevation_meters_${elevationSrcSize}x${elevationSrcSize}.csv`);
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

geocodeSearchBtn.addEventListener("click", async () => {
  const q = placeQueryInput.value.trim();
  if (!q) return;
  geocodeStatus.textContent = "Searching...";
  geocodeSearchBtn.disabled = true;
  geocodeResults.innerHTML = "";
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
    const results = await res.json();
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
    const composite = await fetchMapOverlay(parsed.lat, parsed.lon, areaMeters);
    overlayImg.onload = () => {
      autoFillBtn.disabled = false;
    };
    overlayImg.src = composite.toDataURL("image/png");
    overlayImg.style.display = "block";
    geocodeStatus.textContent = `Loaded ${areaMeters}m × ${areaMeters}m around (${parsed.lat.toFixed(5)}, ${parsed.lon.toFixed(5)}). Click "Auto-fill from Overlay" to classify terrain.`;
  } catch (e) {
    geocodeStatus.textContent = "Fetch failed: " + e.message;
  } finally {
    fetchMapBtn.disabled = false;
  }
});

/* ---------- Overlay image (visual tracing aid, not persisted/exported) ---------- */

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
  };
  reader.readAsDataURL(file);
});

document.getElementById("removeOverlayBtn").addEventListener("click", () => {
  overlayImg.removeAttribute("src");
  overlayImg.style.display = "none";
  overlayFileInput.value = "";
  autoFillBtn.disabled = true;
});

autoFillBtn.addEventListener("click", () => {
  if (!overlayImg.src || overlayImg.style.display === "none") return;
  if (gridHasNonDefaultPaint()) {
    const ok = window.confirm(
      "Auto-fill overwrites the entire grid based on the overlay image's colors. Continue?"
    );
    if (!ok) return;
  }
  pushUndo();

  const off = document.createElement("canvas");
  off.width = N;
  off.height = N;
  const offCtx = off.getContext("2d");
  offCtx.drawImage(overlayImg, 0, 0, N, N);

  let sample;
  try {
    sample = offCtx.getImageData(0, 0, N, N).data;
  } catch (e) {
    alert("Could not read the overlay image's pixel data: " + e.message);
    return;
  }

  for (let row = 0; row < N; row++) {
    for (let col = 0; col < N; col++) {
      const idx = row * N + col;
      const p = idx * 4;
      grid[idx] = nearestTerrainId(sample[p], sample[p + 1], sample[p + 2]);
    }
  }
  fullRedraw();
  scheduleSave();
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

/* ---------- Init ---------- */

function initState(saved) {
  if (saved && Array.isArray(saved.terrainTypes) && saved.terrainTypes.length > 0) {
    terrainTypes = saved.terrainTypes;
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
}

initState(loadFromStorage());
