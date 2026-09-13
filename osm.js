/* Terrain from OpenStreetMap tags, instead of from basemap pixel colours.
 *
 * The old path guessed land cover by matching tile pixels against reference
 * colours. That is a lossy proxy for something OSM already states exactly, and it
 * broke twice: once when a stale palette in localStorage shadowed the tuned
 * matchColor values, and once when CARTO began watermarking tiles, whose neutral
 * grey text classified as Urban and stamped phantom buildings across the map.
 *
 * Here the tags are read directly. Forest is landuse=forest, not "a greenish
 * pixel". The basemap becomes purely decorative.
 *
 * The colour classifier in app.js stays: an image the user uploads themselves has
 * no tags, so pixel colour is the only signal available for that path.
 */

/* Which OSM tags become which terrain. Order within a category does not matter;
   precedence between categories is decided by draw order in osmRasterize. */
const OSM_TERRAIN_RULES = [
  { terrain: "Forest",      match: t => t.landuse === "forest" || t.natural === "wood" || t.natural === "scrub" },
  { terrain: "Grass Field", match: t => ["grass","meadow","farmland","recreation_ground","cemetery","orchard","vineyard"].includes(t.landuse)
                                     || ["park","pitch","golf_course","stadium","garden"].includes(t.leisure) },
  { terrain: "Water",       match: t => t.natural === "water" || t.landuse === "reservoir" || !!t.waterway },
  { terrain: "Urban",       match: t => !!t.building },
  { terrain: "Road",        match: t => !!t.highway },
];

/* Whether a feature encloses ground or merely traces a line across it.
 *
 * This distinction is not cosmetic. Rivers are mapped as centrelines, and filling
 * the two that cross the Gambier box as if they were polygons put 78% of the map
 * under water -- which then painted over the forest, because water draws later.
 * A tagged value is not enough to know the shape; the geometry has to be asked
 * what it is. */
const OSM_AREA_WATERWAYS = ["riverbank", "dock", "basin"];

function osmIsArea(el) {
  const t = el.tags || {};
  if (t.area === "yes") return true;
  if (t.highway) return false;                       // roads and paths are lines
  if (t.natural === "tree_row") return false;        // a hedgerow, not a wood
  if (t.waterway) return OSM_AREA_WATERWAYS.includes(t.waterway);
  if (t.building || t.landuse || t.leisure || t.natural) return true;
  return false;
}

/* Linear features get stroked with a width in metres, like roads. */
const OSM_LINE_WIDTH_M = {
  river: 14, stream: 4, canal: 10, ditch: 2, drain: 2, tree_row: 6,
};
const OSM_LINE_DEFAULT_WIDTH_M = 4;

function osmLineWidthM(tags) {
  return OSM_LINE_WIDTH_M[tags.waterway] ?? OSM_LINE_WIDTH_M[tags.natural]
      ?? OSM_LINE_DEFAULT_WIDTH_M;
}

/* Road width in metres by highway class. A cell is ~10 m at 2 km over 201 cells,
   so a footway is deliberately sub-cell: it only claims a cell where several
   converge, which is what we want. */
const OSM_ROAD_WIDTH_M = {
  motorway: 20, trunk: 18, primary: 16, secondary: 12, tertiary: 10,
  unclassified: 8, residential: 8, service: 5, living_street: 6,
  track: 4, path: 2, footway: 2, cycleway: 2, steps: 2, pedestrian: 6,
};
const OSM_ROAD_DEFAULT_WIDTH_M = 6;

/* landuse=residential deliberately absent from the rules above: it covers whole
   neighbourhoods, gardens and streets included, while the buildings inside carry
   their own tags. Mapping it to Urban would flood entire districts with
   maximum-exposure terrain. It falls through to the base terrain, and the
   building polygons supply Urban. */

/* What ground no feature describes becomes.

   OpenStreetMap here maps paths and buildings thoroughly and land cover barely at
   all, so this is not an edge case: around Gambier it is ~70% of the grid. Open
   Ground would score all of that as the most exposed terrain in the model, while
   the gaps between mapped features are overwhelmingly lawn and field. Grass Field
   is the honest guess. Coverage is still reported, so a thinly mapped area is
   visible rather than silently assumed to be grass. */
const OSM_BASE_TERRAIN = "Grass Field";
const OSM_UNMAPPED_KEY = 0x000000;

function osmBuildQuery(bbox) {
  // south,west,north,east — Overpass's order.
  const b = `${bbox.south.toFixed(6)},${bbox.west.toFixed(6)},${bbox.north.toFixed(6)},${bbox.east.toFixed(6)}`;
  // Relations are not optional. Querying only ways returns 3 forest features for
  // the Gambier area; the woodland that actually covers it is a single
  // multipolygon relation. Large landuse is nearly always mapped that way.
  const keys = ["landuse", "natural", "leisure", "building", "waterway"];
  const parts = [];
  for (const k of keys) {
    parts.push(`way["${k}"](${b});`);
    parts.push(`relation["${k}"](${b});`);
  }
  parts.push(`way["highway"](${b});`);   // roads are lines; relations add nothing
  return `[out:json][timeout:60];(${parts.join("")});out geom;`;
}

/* Ask our own origin first, then the solver, then Overpass directly -- the same
   ordering as geocodePlace(), for the same reason: same-origin is what Safari's
   tracking prevention does not refuse. */
async function osmFetch(query) {
  const solverBase = typeof plannerApiBase === "string" ? plannerApiBase : "";
  const sources = ["", solverBase].filter((b, i, all) => all.indexOf(b) === i);
  let lastError = null;

  for (const base of sources) {
    try {
      const res = await fetch(`${base}/api/osm`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: query,
      });
      if (!res.ok) throw new Error(`proxy returned ${res.status}`);
      const data = await res.json();
      if (data && Array.isArray(data.elements)) return data;
      throw new Error(data.error || "unexpected response");
    } catch (e) {
      lastError = e;
    }
  }

  const res = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    body: new URLSearchParams({ data: query }),
  }).catch((e) => {
    throw new Error(`${lastError ? lastError.message + "; " : ""}direct lookup failed: ${e.message}`);
  });
  if (!res.ok) throw new Error(`Overpass returned ${res.status}`);
  return res.json();
}

/* Rings for one element, as arrays of {lat, lon}. A way is a single ring; a
   relation contributes each of its outer and inner member ways. Inner rings are
   returned too and filled with the even-odd rule, so holes stay holes. */
function osmRings(el) {
  if (el.type === "way" && el.geometry) return [el.geometry];
  if (el.type === "relation" && el.members) {
    return el.members
      .filter((m) => m.geometry && m.geometry.length > 2)
      .map((m) => m.geometry);
  }
  return [];
}

function osmTerrainFor(tags) {
  if (!tags) return null;
  for (const rule of OSM_TERRAIN_RULES) {
    if (rule.match(tags)) return rule.terrain;
  }
  return null;
}

/* Paint the OSM features onto a canvas the same size and position as the basemap
   composite, so the two line up exactly and painting corrections over the map
   stays meaningful. Returns {canvas, colorToId, coverage}. */
function osmRasterize(data, plan, lat) {
  const size = plan.desiredPx;
  const cv = document.createElement("canvas");
  cv.width = size;
  cv.height = size;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.imageSmoothingEnabled = false;   // hard edges; every pixel must be an exact colour

  const idOf = (name) => {
    const t = terrainTypes.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
    return t ? t.id : terrainTypes[0].id;
  };
  /* An index image, not a picture -- but canvas anti-aliases path edges anyway,
     and there is no switch to stop it. With neighbouring greys (#01..#06) a Road
     edge blended over the base landed on #03 or #04, which are valid Grass and
     Water keys: with every water feature deleted, 11,225 "water" pixels remained
     and 8 phantom water cells won their vote.

     Every channel here is 0 or 255, and no two colours agree on all three. A
     partial blend of two of them puts at least one channel strictly between, so
     it can never equal a key; it lands on an unknown colour and osmToGrid skips
     it. */
  const palette = {
    "Forest": "#ff0000", "Grass Field": "#00ff00",
    "Water": "#0000ff", "Urban": "#ffff00", "Road": "#ff00ff",
  };
  const colorToId = new Map([[OSM_UNMAPPED_KEY, idOf(OSM_BASE_TERRAIN)]]);
  for (const [name, hex] of Object.entries(palette)) {
    colorToId.set(parseInt(hex.slice(1), 16), idOf(name));
  }

  // The unmapped key keeps its own colour even though it shares a terrain with
  // mapped grass, so coverage can still tell the two apart.
  cx.fillStyle = "#000000";
  cx.fillRect(0, 0, size, size);

  const toPx = (pt) => {
    const g = lonLatToGlobalPixel(pt.lon, pt.lat, plan.zoom);
    return { x: g.x - plan.left, y: g.y - plan.top };
  };

  const drawArea = (el, color) => {
    const rings = osmRings(el);
    if (!rings.length) return;
    cx.beginPath();
    for (const ring of rings) {
      ring.forEach((pt, i) => {
        const p = toPx(pt);
        if (i === 0) cx.moveTo(p.x, p.y); else cx.lineTo(p.x, p.y);
      });
      cx.closePath();
    }
    cx.fillStyle = color;
    cx.fill("evenodd");   // inner rings punch holes
  };

  const els = (data.elements || []).filter((e) => e.tags && osmTerrainFor(e.tags));
  const areas = els.filter(osmIsArea);
  const lines = els.filter((e) => !osmIsArea(e));
  const mpp = metersPerPixel(lat, plan.zoom);

  cx.lineCap = "round";
  cx.lineJoin = "round";
  const stroke = (el, color, widthM) => {
    cx.strokeStyle = color;
    cx.lineWidth = Math.max(1, widthM / mpp);
    for (const ring of osmRings(el)) {
      cx.beginPath();
      ring.forEach((pt, i) => {
        const p = toPx(pt);
        if (i === 0) cx.moveTo(p.x, p.y); else cx.lineTo(p.x, p.y);
      });
      cx.stroke();
    }
  };

  // Painter's order: ground cover, then water, then buildings, then roads on top.
  // Areas and lines of the same terrain are drawn together so a river and a lake
  // land in the same pass.
  for (const name of ["Forest", "Grass Field", "Water", "Urban"]) {
    for (const el of areas) {
      if (osmTerrainFor(el.tags) === name) drawArea(el, palette[name]);
    }
    for (const el of lines) {
      if (osmTerrainFor(el.tags) === name) stroke(el, palette[name], osmLineWidthM(el.tags));
    }
  }

  for (const el of els) {
    if (!el.tags.highway) continue;
    const widthM = OSM_ROAD_WIDTH_M[el.tags.highway] ?? OSM_ROAD_DEFAULT_WIDTH_M;
    stroke(el, palette["Road"], widthM);
  }

  return { canvas: cv, colorToId, featureCount: els.length };
}

/* Downsample the index image to the N x N grid by majority vote per cell.
   Colours are exact by construction, so there is no nearest-colour matching and
   none of the threshold tuning the pixel classifier needs. */
function osmToGrid(raster, destN) {
  const { canvas, colorToId } = raster;
  const src = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
  const srcW = canvas.width, srcH = canvas.height;
  const out = new Uint16Array(destN * destN);
  let explicit = 0;

  for (let row = 0; row < destN; row++) {
    const y0 = Math.floor((row / destN) * srcH);
    const y1 = Math.max(y0 + 1, Math.floor(((row + 1) / destN) * srcH));
    for (let col = 0; col < destN; col++) {
      const x0 = Math.floor((col / destN) * srcW);
      const x1 = Math.max(x0 + 1, Math.floor(((col + 1) / destN) * srcW));
      const counts = new Map();
      for (let y = y0; y < y1; y++) {
        let p = (y * srcW + x0) * 4;
        for (let x = x0; x < x1; x++) {
          const key = (src[p] << 16) | (src[p + 1] << 8) | src[p + 2];
          // Blended edge pixels match no key; they carry no vote.
          if (colorToId.has(key)) counts.set(key, (counts.get(key) || 0) + 1);
          p += 4;
        }
      }
      let bestKey = OSM_UNMAPPED_KEY, best = -1;
      for (const [k, n] of counts) {
        if (n > best) { best = n; bestKey = k; }
      }
      const id = colorToId.get(bestKey);
      out[row * destN + col] = id;
      // Count by colour, not id: mapped grass and the unmapped base share an id.
      if (bestKey !== OSM_UNMAPPED_KEY) explicit++;
    }
  }
  return { grid: out, coverage: explicit / (destN * destN) };
}

/* The geographic box the basemap composite covers, inverted from the same plan
   the tiles were fetched with so the two describe the same ground. */
function osmBboxForPlan(plan) {
  const n = Math.pow(2, plan.zoom) * 256;
  const toLonLat = (px, py) => {
    const lon = (px / n) * 360 - 180;
    const k = Math.PI - (2 * Math.PI * py) / n;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(k) - Math.exp(-k)));
    return { lon, lat };
  };
  const tl = toLonLat(plan.left, plan.top);
  const br = toLonLat(plan.left + plan.desiredPx, plan.top + plan.desiredPx);
  return { north: tl.lat, west: tl.lon, south: br.lat, east: br.lon };
}

/* Bundled extracts committed to the repo, so the poster location works with no
   network at all -- immune to the campus DNS filtering that already broke the
   tunnel, and to Overpass being slow, rate-limited or down on the day.
   An extract is used when it fully contains the requested box. */
const OSM_BUNDLED = [
  { url: "data/osm/gambier-2km.json",
    north: 40.3846, south: 40.3666, west: -82.4089, east: -82.3853 },
];

function osmBundledFor(bbox) {
  return OSM_BUNDLED.find(
    (b) => bbox.north <= b.north && bbox.south >= b.south
        && bbox.west >= b.west && bbox.east <= b.east
  );
}

/* Returns {json, cached}. Prefers a bundled extract, falls back to the network. */
async function osmLoad(bbox, _plan) {
  const bundled = osmBundledFor(bbox);
  if (bundled) {
    try {
      const res = await fetch(bundled.url);
      if (res.ok) {
        const json = await res.json();
        if (json && Array.isArray(json.elements) && json.elements.length) {
          return { json, cached: true };
        }
      }
    } catch (e) {
      /* fall through to the network */
    }
  }
  return { json: await osmFetch(osmBuildQuery(bbox)), cached: false };
}
