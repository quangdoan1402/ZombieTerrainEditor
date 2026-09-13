"use strict";

/* ---------- Guided wizard ----------
 * A newcomer-facing front end for the same workflow the Developer tab exposes.
 *
 * Design rule: this file owns NO model state. Every action either calls a global
 * from app.js / planner.js, or clicks the real Developer-tab control. That way the
 * two tabs can never drift apart in behaviour — there is only one implementation
 * of "fetch the map", "auto-fill", "solve", and so on.
 *
 * Loaded after app.js and planner.js, so their globals are available.
 */

const WZ_STEPS = 5;
const WZ_TAB_KEY = "zombieTerrainEditor.tab";

let wzStep = 1;
let wzTab = "guided";
let wzSkippedLocation = false;

const $ = (id) => document.getElementById(id);

const guidedPanel = $("guidedPanel");
const devPanel = $("devPanel");
const canvasStage = $("canvasStage");
const devCanvasSlot = $("devCanvasSlot");
const canvasWrap = document.querySelector(".canvas-wrap");

/* Steps that need the map visible. Step 1 reveals it only once a place loads. */
const WZ_STEPS_WITH_MAP = new Set([2, 3, 4, 5]);

/* ---------- Tabs ---------- */

function wzSetTab(tab) {
  wzTab = tab;
  const guided = tab === "guided";
  guidedPanel.hidden = !guided;
  devPanel.hidden = guided;
  $("tabGuided").classList.toggle("active", guided);
  $("tabDev").classList.toggle("active", !guided);

  // One canvas, re-parented to whichever tab is showing. A re-parented canvas
  // is not guaranteed to keep its bitmap, so always repaint after the move.
  if (guided) {
    canvasStage.appendChild(canvasWrap);
    wzApplyStepVisibility();
    wzShowRealMap(wzStep === 1);
  } else {
    devCanvasSlot.appendChild(canvasWrap);
    wzShowRealMap(false);   // the Developer tab always paints on the canvas
  }
  if (typeof fullRedraw === "function") fullRedraw();
  if (typeof plannerRedraw === "function") plannerRedraw();

  try {
    localStorage.setItem(WZ_TAB_KEY, tab);
  } catch (e) {
    /* private mode — tab choice just won't persist */
  }
}

$("tabGuided").addEventListener("click", () => wzSetTab("guided"));
$("tabDev").addEventListener("click", () => wzSetTab("dev"));

/* ---------- Step navigation ---------- */

function wzApplyStepVisibility() {
  document.querySelectorAll(".wizard-card").forEach((card) => {
    card.hidden = Number(card.dataset.step) !== wzStep;
  });
  document.querySelectorAll("#wizardDots li").forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle("current", n === wzStep);
    li.classList.toggle("done", n < wzStep);
  });
  const wantsMap = WZ_STEPS_WITH_MAP.has(wzStep) || (wzStep === 1 && wzMapLoaded());
  canvasStage.hidden = !wantsMap;
  $("wzBackBtn").disabled = wzStep === 1;
  $("wzNextBtn").hidden = wzStep === WZ_STEPS;
  if (wantsMap && typeof plannerRedraw === "function") plannerRedraw();
}

/* What each step is responsible for producing. Going back to a step discards
   everything the later ones made, so the wizard never shows a step whose inputs
   have since changed underneath its output -- zombies painted on terrain that
   was then refilled, or a route solved for a start point that has moved.

   Every clear pushes an undo entry first, so Ctrl+Z brings the work back if the
   step was revisited only to look. */
function wzHasWorkFrom(fromStep) {
  if (fromStep <= 2 && typeof grid !== "undefined" && gridHasNonDefaultPaint()) return true;
  if (fromStep <= 3 && (plannerBlobs.length || plannerDensity.some((v) => v > 0))) return true;
  if (fromStep <= 4 && (plannerTargetRects.length || plannerStart)) return true;
  if (fromStep <= 5 && (plannerPath || plannerHeatmap || plannerJobId)) return true;
  return false;
}

function wzClearFrom(fromStep) {
  if (!wzHasWorkFrom(fromStep)) return false;
  pushUndo("all");

  if (fromStep <= 5) {
    // Step 5: the solve and its playback.
    animStop();
    animTime = 0;
    plannerPath = null;
    plannerHeatmap = null;
    plannerJobId = null;
    animFrames = null;
    animFramesJobId = null;
    animValueFrames = null;
    animValueFramesJobId = null;
    retraceBtn.disabled = true;
    plannerUpdatePlaybackUI();
  }
  if (fromStep <= 4) {
    plannerTargetRects.length = 0;
    plannerStart = null;
  }
  if (fromStep <= 3) {
    plannerDensity.fill(0);
    plannerBlobs.length = 0;
  }
  if (fromStep <= 2) {
    // Terrain back to the default fill, leaving the map itself in place: step 1
    // owns the map, and going back to step 2 should not discard the location.
    grid.fill(defaultTerrainId);
    fullRedraw();
  }

  plannerRedraw();
  scheduleSave();
  return true;
}

function wzGoTo(step) {
  const target = Math.max(1, Math.min(WZ_STEPS, step));
  // Only going *backwards* discards; jumping forward to review changes nothing.
  if (target < wzStep) wzClearFrom(target + 1);
  wzStep = target;
  wzApplyStepVisibility();
  wzOnEnterStep();
  guidedPanel.scrollIntoView({ block: "start", behavior: "smooth" });
}

$("wzBackBtn").addEventListener("click", () => wzGoTo(wzStep - 1));
$("wzNextBtn").addEventListener("click", () => wzGoTo(wzStep + 1));
document.querySelectorAll("#wizardDots li").forEach((li) => {
  li.addEventListener("click", () => wzGoTo(Number(li.dataset.step)));
});

/* Per-step setup: put the canvas in the right interaction mode and refresh
   anything that reflects state the user may have changed elsewhere. */
function wzOnEnterStep() {
  wzShowRealMap(wzStep === 1);
  if (wzStep === 2) {
    plannerSetMode("terrain");
    wzRenderTerrainList();
  } else if (wzStep === 3) {
    wzSyncModeButtons("#wzZombieModes");
  } else if (wzStep === 4) {
    wzSyncModeButtons("#wzEscapeModes");
    wzUpdateReadiness();
  } else if (wzStep === 5) {
    plannerSetMode("terrain");
    wzUpdateEstimate();
  } else {
    plannerSetMode("terrain");
  }
}

/* ---------- Step 1: location ---------- */

function wzMapLoaded() {
  return !!(overlayImg.src && overlayImg.style.display !== "none");
}

/* On step 1 the point is to see the real place, so the terrain canvas (which
   sits above #overlayImg) is made transparent and the OpenStreetMap composite
   shows through. Painting resumes from step 2, where the canvas comes back. */
function wzShowRealMap(show) {
  // Only hide the terrain layer when there is actually a map behind it —
  // otherwise step 1 before a fetch would show an empty void.
  const real = show && wzMapLoaded();
  canvas.style.opacity = real ? "0" : paintOpacityRange.value / 100;
  canvas.style.cursor = real ? "grab" : "crosshair";
  $("wzPanHint").hidden = !real;
}

/* ---------- Drag to recentre ---------- */
/* Dragging pans the view; on release the centre is converted back to lat/lon
   and the place is reloaded around the new point. */

let wzPanFrom = null; // {x, y} client coords at mousedown
let wzPanBy = { dx: 0, dy: 0 };

function wzHandlesPointer() {
  return wzTab === "guided" && wzStep === 1 && wzMapLoaded();
}

function wzPointerDown(e) {
  wzPanFrom = { x: e.clientX, y: e.clientY };
  wzPanBy = { dx: 0, dy: 0 };
  canvas.style.cursor = "grabbing";
}

function wzPointerMove(e) {
  if (!wzPanFrom) return;
  wzPanBy = { dx: e.clientX - wzPanFrom.x, dy: e.clientY - wzPanFrom.y };
  // Live feedback only — the real move happens on release
  overlayImg.style.transform = `translate(${wzPanBy.dx}px, ${wzPanBy.dy}px)`;
}

window.addEventListener("pointerup", wzEndPan);
window.addEventListener("pointercancel", wzEndPan);

function wzEndPan() {
  if (!wzPanFrom) return;
  const { dx, dy } = wzPanBy;
  wzPanFrom = null;
  overlayImg.style.transform = "";
  canvas.style.cursor = "grab";
  if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return; // a click, not a drag

  const parsed = parseLatLon(latLonInput.value);
  if (!parsed) return;
  const areaM = wzAreaMeters();
  const rect = canvas.getBoundingClientRect();
  const metersPerPx = areaM / (rect.width || 1);

  // Dragging the map right reveals what lies to the west, so the centre moves
  // west (lon decreases); dragging down reveals the north, so lat increases.
  const dLatM = dy * metersPerPx;
  const dLonM = -dx * metersPerPx;
  const lat = parsed.lat + dLatM / 111320;
  const lon =
    parsed.lon + dLonM / (111320 * Math.cos((parsed.lat * Math.PI) / 180));

  latLonInput.value = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  $("wzStep1Status").textContent = "Recentring…";
  wzLoadPlace();
}

$("wzSearchBtn").addEventListener("click", () => {
  placeQueryInput.value = $("wzPlaceInput").value;
  geocodeSearchBtn.click();
  wzWatchGeocodeResults();
});
$("wzPlaceInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("wzSearchBtn").click();
});

/* Mirror the Developer tab's result list into the card, so picking a result
   sets latLonInput exactly the way the original flow does. */
let wzGeoObserver = null;
let wzGeoBtnObserver = null;
let wzGeoTimeout = null;

function wzWatchGeocodeResults() {
  const out = $("wzGeoResults");
  out.textContent = "Searching…";
  $("wzSearchBtn").disabled = true;

  // Watch for the list to fill rather than polling for it. But results only
  // appear on success -- a failed or blocked request never touches the list, so
  // the *completion* signal is the real handler re-enabling its own button in
  // its `finally`. Watching only the list is what left this stuck on
  // "Searching…" when a lookup failed.
  if (wzGeoObserver) wzGeoObserver.disconnect();
  if (wzGeoBtnObserver) wzGeoBtnObserver.disconnect();
  clearTimeout(wzGeoTimeout);

  const finish = (ok) => {
    if (wzGeoObserver) { wzGeoObserver.disconnect(); wzGeoObserver = null; }
    if (wzGeoBtnObserver) { wzGeoBtnObserver.disconnect(); wzGeoBtnObserver = null; }
    clearTimeout(wzGeoTimeout);
    $("wzSearchBtn").disabled = false;
    if (ok) return;
    // Never echo the in-flight "Searching..." back as the final answer — that
    // is exactly how a failure used to masquerade as a search that never ends.
    const msg = (geocodeStatus.textContent || "").trim();
    out.textContent =
      msg && !/^searching/i.test(msg)
        ? msg
        : "Couldn't reach the place-search service. Check your connection, " +
          "or type coordinates straight into the Developer tab.";
  };

  const render = () => {
    const items = geocodeResults.querySelectorAll(".geocode-result");
    if (!items.length) return false;
    out.innerHTML = "";
    items.forEach((src) => {
      const item = document.createElement("div");
      item.className = "geocode-result";
      item.textContent = src.textContent;
      // A div with cursor:pointer is invisible to the keyboard and to screen
      // readers, so the one step the flow cannot proceed without was reachable
      // by mouse alone.
      item.setAttribute("role", "button");
      item.tabIndex = 0;
      item.addEventListener("click", () => {
        src.click(); // sets latLonInput through the original handler
        out.querySelectorAll(".geocode-result").forEach((n) => {
          n.classList.remove("chosen");
          n.setAttribute("aria-pressed", "false");
        });
        item.classList.add("chosen");
        item.setAttribute("aria-pressed", "true");
        $("wzStep1Status").textContent = "Selected: " + src.textContent;
      });
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          item.click();
        }
      });
      out.appendChild(item);
    });
    // Pick the top result automatically. Nominatim already returns these in
    // relevance order, and leaving nothing selected was a dead end: "Load this
    // place" gates on latLonInput, so searching and then pressing it just
    // answered "pick one of the results" without loading anything. Selecting is
    // still one click away for any other row.
    const first = out.querySelector(".geocode-result");
    if (first) first.click();
    finish(true);
    return true;
  };

  if (render()) return;                       // already there (cached response)

  wzGeoObserver = new MutationObserver(render);
  wzGeoObserver.observe(geocodeResults, { childList: true });

  // The lookup is over when the real Search button comes back — whether it
  // succeeded, found nothing, or threw.
  wzGeoBtnObserver = new MutationObserver(() => {
    if (!geocodeSearchBtn.disabled && !render()) finish(false);
  });
  wzGeoBtnObserver.observe(geocodeSearchBtn, {
    attributes: true,
    attributeFilter: ["disabled"],
  });

  // Backstop only, in case the handler dies without re-enabling its button
  wzGeoTimeout = setTimeout(() => finish(false), 30000);
}

$("wzQualitySelect").addEventListener("change", () => {
  wzApplyQuality();
  wzUpdateEstimate();
});
$("wzAreaSelect").addEventListener("change", () => {
  wzUpdateEstimate();
  // Re-fetch at the new size so what's on screen always matches the selection
  if (wzMapLoaded() && latLonInput.value.trim()) wzLoadPlace();
});

/* Resolution presets. Applying one resizes the grid, which clears the painted
   map and the planner layers -- so this lives in step 1, before any work. */
function wzApplyQuality() {
  const n = parseInt($("wzQualitySelect").value, 10);
  if (!Number.isFinite(n) || n === N) return;
  const est = wzEstimateCost(n);
  if (est.ramGB > wzMachineRamGB() * 0.75) {
    const ok = window.confirm(
      `This detail level needs about ${est.ramGB.toFixed(1)} GB of memory to solve ` +
      `and roughly ${wzFormatSeconds(est.seconds)}.\n\n` +
      `Your machine has about ${wzMachineRamGB()} GB. It may run very slowly or fail.\n\n` +
      `A smaller area or a shorter deadline brings it back in range. Continue anyway?`
    );
    if (!ok) {
      $("wzQualitySelect").value = String(N);
      return;
    }
  }
  gridSizeInput.value = n;
  resizeBtn.click();          // confirms with the user if paint would be lost
  $("wzQualitySelect").value = String(N);
}

function wzAreaMeters() {
  return parseFloat($("wzAreaSelect").value) || 500;
}

/* Shared by the Load button and by dropping a drag: fetch the basemap, then
   chain the elevation + walking-speed steps the user shouldn't have to know
   about separately. */
async function wzLoadPlace() {
  const btn = $("wzLoadMapBtn");
  areaMetersInput.value = wzAreaMeters();
  if (!latLonInput.value.trim()) {
    $("wzStep1Status").textContent = "Search for a place first, then pick one of the results.";
    return;
  }
  wzSkippedLocation = false;
  btn.disabled = true;
  if (!$("wzStep1Status").textContent.startsWith("Recentring")) {
    $("wzStep1Status").textContent = "Loading the map…";
  }
  fetchMapBtn.click();
  await wzUntil(() => !fetchMapBtn.disabled, 60000);
  // Whether the map arrived is a fact about the overlay, not about the message:
  // the two fetches hit different hosts (tiles vs. AWS elevation), so one can
  // fail while the other succeeds. This used to report the hills' outcome over
  // the map's, which is how "Map and hills loaded" appeared above an empty stage.
  const mapOk = wzMapLoaded();
  const mapMsg = geocodeStatus.textContent;
  $("wzStep1Status").textContent = mapMsg;

  if ($("wzUseHillsChk").checked) {
    $("wzStep1Status").textContent = mapOk
      ? "Map loaded. Fetching the hills…"
      : "The map could not be loaded. Fetching the hills anyway…";
    fetchElevationBtn.click();
    await wzUntil(() => !fetchElevationBtn.disabled, 60000);
    const hillsOk = !computeSpeedBtn.disabled;
    if (hillsOk) {
      computeSpeedBtn.click();   // chained: two presses the user shouldn't need to know about
    }
    if (mapOk && hillsOk) {
      $("wzStep1Status").textContent =
        "Map and hills loaded — your running speed now follows the slope. " +
        "Drag the map to recentre, or go on to mark the terrain.";
    } else if (mapOk) {
      $("wzStep1Status").textContent =
        "Map loaded, but the elevation fetch failed: " + elevationStatus.textContent;
    } else if (hillsOk) {
      $("wzStep1Status").textContent =
        "Hills loaded, but the map did not: " + mapMsg +
        " You can still mark the terrain by hand, or skip to flat ground.";
    } else {
      $("wzStep1Status").textContent =
        "Neither the map nor the hills could be loaded. " + mapMsg;
    }
  }
  btn.disabled = false;
  wzApplyStepVisibility();
  wzShowRealMap(wzStep === 1);
  wzUpdateEstimate();
}

$("wzLoadMapBtn").addEventListener("click", wzLoadPlace);

$("wzSkipLocationBtn").addEventListener("click", () => {
  wzSkippedLocation = true;
  $("wzStep1Status").textContent =
    "Skipping the map — flat ground and a constant walking speed (set it under Advanced in step 4).";
  wzGoTo(2);
});

/* ---------- Step 2: terrain ---------- */

$("wzAutoFillBtn").addEventListener("click", async () => {
  if (autoFillBtn.disabled) {
    $("wzStep2Status").textContent =
      "There's no map to read yet — go back to step 1 and load a place, or just paint the terrain by hand.";
    return;
  }
  const btn = $("wzAutoFillBtn");
  btn.disabled = true;
  $("wzStep2Status").textContent = "Reading the map…";
  let res;
  try {
    res = await runAutoFill();
  } finally {
    btn.disabled = false;
  }
  wzRenderTerrainList();
  if (!res.ok) {
    $("wzStep2Status").textContent = res.reason;
    return;
  }

  /* How much of the grid a real feature accounted for is the difference
     between "the fill is broken" and "OpenStreetMap does not describe the
     ground here". Around Gambier it maps paths and buildings in detail but
     barely any land cover, so most cells fall to the base terrain and the
     result reads as an empty street map. Saying so beats leaving the user to
     guess -- the number was only ever shown on the Developer tab, which is
     exactly where a guided user never looks. */
  let msg = "Filled in from the map. Paint over anything it got wrong.";
  if (res.fromMap && res.coverage !== null) {
    const pct = Math.round(100 * res.coverage);
    msg += ` OpenStreetMap described ${pct}% of the ground here`;
    msg += pct < 50
      ? `; the rest defaulted to ${OSM_BASE_TERRAIN}, so paint in the`
        + " woods, water and open ground it left out."
      : ".";
  }
  $("wzStep2Status").textContent = msg;
});

$("wzBrushRange").addEventListener("input", () => {
  brushSizeInput.value = $("wzBrushRange").value;
  brushSizeInput.dispatchEvent(new Event("input"));
  $("wzBrushLabel").textContent = $("wzBrushRange").value;
});

/* Terrain list with an exposure slider per type. Writes straight into
   terrainTypes so the Developer tab's table shows the same numbers. */
function wzRenderTerrainList() {
  const list = $("wzTerrainList");
  list.innerHTML = "";
  terrainTypes.forEach((t) => {
    const row = document.createElement("div");
    row.className = "wz-terrain" + (t.id === selectedTerrainId ? " selected" : "");

    const swatch = document.createElement("span");
    swatch.className = "wz-swatch";
    swatch.style.background = t.color;

    const name = document.createElement("span");
    name.className = "wz-terrain-name";
    name.textContent = t.name;

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.05";
    slider.value = t.coefficient;
    slider.title = "How easily zombies spot you here";

    const value = document.createElement("span");
    value.className = "wz-exposure-value";
    value.textContent = wzExposureWord(t.coefficient);

    // One undo step per drag, not one per slider pixel
    armUndoOnInteraction(slider, "terrainTypes");
    slider.addEventListener("input", () => {
      t.coefficient = parseFloat(slider.value);
      value.textContent = wzExposureWord(t.coefficient);
      renderPalette();
      renderTerrainTable();
      scheduleSave();
    });

    row.addEventListener("click", (e) => {
      if (e.target === slider) return;
      selectedTerrainId = t.id;
      renderPalette();
      wzRenderTerrainList();
    });

    row.append(swatch, name, slider, value);
    list.appendChild(row);
  });
}

function wzExposureWord(c) {
  if (c <= 0.2) return "hidden";
  if (c <= 0.45) return "sheltered";
  if (c <= 0.7) return "part open";
  return "exposed";
}

/* ---------- Step 3 & 4: canvas modes ---------- */

function wzSyncModeButtons(scope) {
  document.querySelectorAll(scope + " [data-wzmode]").forEach((b) => {
    b.classList.toggle("active", b.dataset.wzmode === plannerMode);
  });
}

document.querySelectorAll("[data-wzmode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    plannerSetMode(btn.dataset.wzmode);
    wzSyncModeButtons("#wzZombieModes");
    wzSyncModeButtons("#wzEscapeModes");
    wzUpdateReadiness();
  });
});

$("wzClearDensityBtn").addEventListener("click", () => {
  clearDensityBtn.click();
  $("wzStep3Status").textContent = "Cleared.";
});
$("wzClearTargetBtn").addEventListener("click", () => {
  clearTargetBtn.click();
  wzUpdateReadiness();
});
$("wzRemoveZoneBtn").addEventListener("click", () => {
  removeLastTargetBtn.click();
  wzUpdateReadiness();
});

["wzBlobAmp", "wzBlobSigma"].forEach((id) => {
  $(id).addEventListener("input", () => {
    blobAmpInput.value = $("wzBlobAmp").value;
    blobSigmaInput.value = $("wzBlobSigma").value;
  });
});

$("wzDeadline").addEventListener("input", () => {
  plannerTimeInput.value = $("wzDeadline").value;
  wzUpdateEstimate();
});
[["wzKappa", "plannerKappaInput"], ["wzBoundary", "plannerBoundaryInput"],
 ["wzFallbackSpeed", "plannerSpeedInput"]].forEach(([from, to]) => {
  $(from).addEventListener("input", () => {
    $(to).value = $(from).value;
    wzUpdateEstimate();
  });
});

function wzUpdateReadiness() {
  const zones = typeof plannerTargetRects !== "undefined" ? plannerTargetRects.length : 0;
  const start = typeof plannerStart !== "undefined" && plannerStart;
  const zoneText = zones === 0
    ? "none drawn yet"
    : `<b>${zones} drawn ✓</b>`;
  $("wzReadiness").innerHTML =
    `Safe zones: ${zoneText} &nbsp;·&nbsp; ` +
    `Your position: ${start ? "<b>set ✓</b>" : "not placed yet"}`;
}
// The canvas is what actually sets these, so refresh when any drag ends.
window.addEventListener("pointerup", () => {
  if (wzTab === "guided" && wzStep === 4) wzUpdateReadiness();
});

/* ---------- Step 5: solve and watch ---------- */

/* Reported by the backend, which runs on the machine that does the solving.
   navigator.deviceMemory is useless here — capped at 8 and rounded to powers
   of two, it read 32 GB on a 17 GB machine during testing. Until the backend
   answers, assume a conservative 8 GB so warnings err toward appearing. */
let wzMachineRam = 8;

function wzMachineRamGB() {
  return wzMachineRam;
}

fetch((typeof plannerApiBase === "string" ? plannerApiBase : "") + "/api/health")
  .then((r) => r.json())
  .then((h) => {
    if (h && typeof h.machineRamGB === "number" && h.machineRamGB > 0) {
      wzMachineRam = h.machineRamGB;
      wzUpdateEstimate();
    }
  })
  .catch(() => {
    /* no backend — the 8 GB assumption stands */
  });

/* Mirrors the solver's own sizing: dt = h/(sqrt(2)*fmax), nt = T/dt, and two
   full nt x N x N double arrays held in RAM. */
function wzEstimateCost(n) {
  const L = wzAreaMeters() / 1000;
  const T = parseFloat($("wzDeadline").value) || 1;
  const speed = wzMaxSpeedKmh();
  const h = L / (n - 1);
  const dt = h / (Math.SQRT2 * speed);
  const nt = Math.ceil(T / dt) + 1;
  const ramGB = (2 * nt * n * n * 8) / 1e9;
  const seconds = 10 * (nt / 2829) * Math.pow(n / 201, 2); // anchored on a measured 201 run
  return { nt, ramGB, seconds };
}

function wzMaxSpeedKmh() {
  if (typeof plannerHasElevationSpeed === "function" && plannerHasElevationSpeed()
      && elevationSpeedGrid) {
    let m = 0;
    for (let i = 0; i < elevationSpeedGrid.length; i++) {
      if (elevationSpeedGrid[i] > m) m = elevationSpeedGrid[i];
    }
    if (m > 0) return m;
  }
  return parseFloat($("wzFallbackSpeed").value) || 5;
}

function wzFormatSeconds(s) {
  if (s < 90) return `${Math.max(1, Math.round(s))} seconds`;
  return `${(s / 60).toFixed(1)} minutes`;
}

function wzUpdateEstimate() {
  const est = wzEstimateCost(N);
  const label = $("wzQualitySelect").selectedOptions[0]
    ? $("wzQualitySelect").selectedOptions[0].textContent : "";
  const heavy = est.ramGB > wzMachineRamGB() * 0.75;
  const text =
    `${label} · ${N}×${N} grid · about ${wzFormatSeconds(est.seconds)} to solve, ` +
    `using roughly ${est.ramGB.toFixed(1)} GB of memory.`;
  const note = $("wzQualityNote");
  if (note) {
    note.textContent = text;
    note.classList.toggle("warn", heavy);
  }
  const est5 = $("wzEstimate");
  if (est5) {
    est5.textContent = heavy
      ? text + " That's a lot for this machine — a shorter deadline or smaller area helps."
      : text;
    est5.classList.toggle("warn", heavy);
  }
}

$("wzSolveBtn").addEventListener("click", () => {
  if (!plannerTargetRects.length || !plannerStart) {
    $("wzSolveStatus").textContent =
      "Go back to step 4 — you still need at least one safe zone and a start point.";
    $("wzSolveStatus").classList.add("status-error");
    return;
  }
  /* With no zombies anywhere the running cost is zero everywhere, so every
     route is equally good, the value function is flat and the traced path has
     no direction to prefer -- it walks in a straight line and gives up. That
     reads as a solver failure unless we name the real cause. */
  const density = plannerBuildInitialGrid();
  let densitySum = 0;
  for (let i = 0; i < density.length; i++) densitySum += density[i];
  if (densitySum === 0 && (parseFloat($("wzBoundary").value) || 0) === 0) {
    $("wzSolveStatus").textContent =
      "There are no zombies on the map yet, so every route is equally safe and " +
      "there's nothing to plan around. Go back to step 3 and drop a crowd first.";
    $("wzSolveStatus").classList.add("status-error");
    return;
  }
  $("wzSolveStatus").classList.remove("status-error");
  plannerTimeInput.value = $("wzDeadline").value;
  findPathBtn.click();
  wzFollowSolve();
});

/* Mirror the planner's own status line into the card while it polls. */
function wzFollowSolve() {
  const out = $("wzSolveStatus");
  const timer = setInterval(() => {
    out.textContent = plannerStatus.textContent;
    out.classList.toggle("status-error", plannerStatus.classList.contains("status-error"));
    const done = !findPathBtn.disabled;
    $("wzPlayback").hidden = plannerPlayback.hidden;
    if (done) {
      clearInterval(timer);
      wzSyncPlaybackUI();
    }
  }, 500);
}

$("wzPlayBtn").addEventListener("click", () => {
  playPauseBtn.click();
  setTimeout(wzSyncPlaybackUI, 60);
});
$("wzScrub").addEventListener("input", () => {
  animScrub.value = $("wzScrub").value;
  animScrub.dispatchEvent(new Event("input"));
  wzSyncPlaybackUI();
});
$("wzSpeedSelect").addEventListener("change", () => {
  animSpeedSelect.value = $("wzSpeedSelect").value;
  animSpeedSelect.dispatchEvent(new Event("change"));
});
$("wzShowZombies").addEventListener("change", () => {
  showZombiesChk.checked = $("wzShowZombies").checked;
  showZombiesChk.dispatchEvent(new Event("change"));
});
$("wzShowDanger").addEventListener("change", () => {
  showHeatmapChk.checked = $("wzShowDanger").checked;
  showHeatmapChk.dispatchEvent(new Event("change"));
});

function wzSyncPlaybackUI() {
  $("wzPlayBtn").innerHTML = playPauseBtn.innerHTML;
  $("wzScrub").value = animScrub.value;
  $("wzTimeLabel").textContent = animTimeLabel.textContent;
  $("wzPlayback").hidden = plannerPlayback.hidden;
}
setInterval(() => {
  if (wzTab === "guided" && wzStep === 5 && !plannerPlayback.hidden) wzSyncPlaybackUI();
}, 250);

$("wzRestartBtn").addEventListener("click", () => {
  if (!window.confirm("Start over? This clears the map, the terrain, the zombies and the route.")) return;
  // resetBtn asks for confirmation of its own, which would be a second dialog
  // for one decision already made -- and cancelling that one left the map on
  // screen, looking as though Start over had done nothing. Do the reset here.
  wzResetAll();
});

/* Everything the Developer tab's Reset does, minus its own confirm, plus
   returning the wizard to its first step. */
function wzResetAll() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    /* private mode; the in-memory reset below still applies */
  }
  if (typeof animStop === "function") animStop();

  overlayImg.removeAttribute("src");
  overlayImg.style.display = "none";
  overlayImg.style.transform = "";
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

  // Put the wizard itself back to the beginning, and clear the text each step
  // leaves behind -- otherwise step 1 still reports the place just discarded.
  $("wzPlaceInput").value = "";
  $("wzGeoResults").innerHTML = "";
  for (const id of ["wzStep1Status", "wzStep2Status", "wzStep3Status",
                    "wzStep4Status", "wzSolveStatus"]) {
    const el = $(id);
    if (el) el.textContent = "";
  }
  wzSkippedLocation = false;
  wzGoTo(1);
  wzShowRealMap(false);
}

/* Called by app.js after an undo/redo restores state, so the guided panels
   don't keep showing stale zone counts or exposure words. */
function wzAfterRestore() {
  wzRenderTerrainList();
  wzUpdateReadiness();
  wzUpdateEstimate();
  wzUpdatePlaybackUIFromPlanner();
}

function wzUpdatePlaybackUIFromPlanner() {
  const hasPath = !!(plannerPath && plannerPath.points.length > 1);
  $("wzPlayback").hidden = !hasPath;
  if (hasPath) wzSyncPlaybackUI();
}

/* ---------- Boot ---------- */

(function wzBoot() {
  // Keep the guided controls showing whatever the shared state already holds.
  $("wzBrushRange").value = brushSizeInput.value;
  $("wzBrushLabel").textContent = brushSizeInput.value;
  $("wzDeadline").value = plannerTimeInput.value;
  $("wzKappa").value = plannerKappaInput.value;
  $("wzBoundary").value = plannerBoundaryInput.value;
  $("wzFallbackSpeed").value = plannerSpeedInput.value;
  $("wzBlobAmp").value = blobAmpInput.value;
  $("wzBlobSigma").value = blobSigmaInput.value;
  if ([...$("wzQualitySelect").options].some((o) => Number(o.value) === N)) {
    $("wzQualitySelect").value = String(N);
  }

  wzRenderTerrainList();
  wzUpdateReadiness();
  wzUpdateEstimate();

  let saved = null;
  try {
    saved = localStorage.getItem(WZ_TAB_KEY);
  } catch (e) {
    /* ignore */
  }
  wzStep = 1;
  wzApplyStepVisibility();
  wzSetTab(saved === "dev" ? "dev" : "guided");   // guided unless explicitly chosen
})();

/* Small helper: wait until cond() is true (or timeout), polling cheaply. */
function wzUntil(cond, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (cond() || Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve();
      }
    }, 120);
  });
}
