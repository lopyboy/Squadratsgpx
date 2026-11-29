// Tests du mode ubersquadratinho : calcul du plus grand carré, fenêtres N+1, et planUber
// de bout en bout avec Squadrats et le routage simulés.

import test, { mock } from "node:test";
import assert from "node:assert/strict";

import { largestSquare, findUberWindows, missingInWindow } from "../src/lib/uber.js";
import { distanceMeters, areaBounds } from "../src/lib/geo.js";
import { lonLatToTileXY, keyToCentroid } from "../src/lib/squadratsGrid.js";

const START = { lat: 49.4624, lon: 1.0495 };
const t0 = lonLatToTileXY(START.lon, START.lat, 17);

function squareSet(x, y, n, holes = []) {
  const s = new Set();
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) s.add(`${x + i}-${y + j}`);
  for (const h of holes) s.delete(h);
  return s;
}

// ---------------------------------------------------------------- lib

test("largestSquare trouve le plus grand carré plein et ignore un trou", () => {
  const bounds = { minX: t0.x - 30, maxX: t0.x + 30, minY: t0.y - 30, maxY: t0.y + 30 };
  const full = squareSet(t0.x, t0.y, 8);
  assert.equal(largestSquare(full, bounds).size, 8);

  const holed = squareSet(t0.x, t0.y, 8, [`${t0.x + 3}-${t0.y + 3}`]);
  const r = largestSquare(holed, bounds);
  assert.ok(r.size >= 4 && r.size < 8, `carré avec un trou en plein milieu : ${r.size}`);

  assert.equal(largestSquare(new Set(), bounds).size, 0);
});

test("findUberWindows : un carré N×N plein appelle une fenêtre (N+1)² à 2N+1 cases manquantes", () => {
  const bounds = { minX: t0.x - 30, maxX: t0.x + 30, minY: t0.y - 30, maxY: t0.y + 30 };
  const owned = squareSet(t0.x, t0.y, 6);
  const wins = findUberWindows(owned, bounds, 7, {
    start: { tileX: t0.x, tileY: t0.y },
    maxMissing: 40,
    limit: 5
  });
  assert.ok(wins.length >= 1);
  assert.equal(wins[0].missing, 13); // 2×6 + 1
  assert.equal(missingInWindow(owned, wins[0].x, wins[0].y, 7).length, 13);
});

test("findUberWindows : une fenêtre qui n'a qu'un trou ressort en premier", () => {
  const bounds = { minX: t0.x - 30, maxX: t0.x + 30, minY: t0.y - 30, maxY: t0.y + 30 };
  const owned = squareSet(t0.x, t0.y, 7, [`${t0.x + 3}-${t0.y + 3}`]);
  const wins = findUberWindows(owned, bounds, 7, { start: { tileX: t0.x, tileY: t0.y }, maxMissing: 40 });
  assert.equal(wins[0].missing, 1);
});

// ---------------------------------------------------------------- planUber

const N = 10;
const OWNED = squareSet(t0.x - 5, t0.y - 5, N);
const FAKE_GRID = { squadratinhos: OWNED, squadrats: new Set(), yard: new Set(), yardinho: new Set() };
let routeOffsetMeters = 0; // simule un routage qui s'écarte des cases visées
let routeCalls = 0;
let outAndBack = false; // le « routage » ne sait que faire l'aller-retour

function densify(points) {
  const coords = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const steps = Math.max(1, Math.ceil(distanceMeters(a, b) / 30));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      coords.push([a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t]);
    }
  }
  const last = points[points.length - 1];
  coords.push([last.lon, last.lat]);
  return coords;
}
function fakeRoute(_profile, points) {
  routeCalls++;
  if (outAndBack) {
    const out = points.slice(0, -1);
    points = [...out, ...out.slice(0, -1).reverse(), points[points.length - 1]];
  }
  const shifted = points.map((p, i) =>
    i === 0 || i === points.length - 1 ? p : { lon: p.lon + routeOffsetMeters / 70000, lat: p.lat }
  );
  const coords = densify(shifted);
  let m = 0;
  for (let i = 0; i < shifted.length - 1; i++) m += distanceMeters(shifted[i], shifted[i + 1]);
  return { distanceKm: (m * 1.2) / 1000, durationMinutes: m / 80, geometry: { type: "LineString", coordinates: coords } };
}

const realGridLib = await import("../src/lib/squadratsGrid.js");
mock.module("../src/lib/squadratsGrid.js", {
  namedExports: { ...realGridLib, fetchTimestamp: async () => "1700000000" }
});
mock.module("../src/services/squadratsClient.js", {
  namedExports: { fetchGridForArea: async () => FAKE_GRID, verifyUid: async () => ({ ok: true }) }
});
mock.module("../src/services/routingClient.js", {
  namedExports: {
    route: async (p, pts) => fakeRoute(p, pts),
    routeChunked: async (p, pts) => fakeRoute(p, pts),
    MAX_LOCATIONS_PER_REQUEST: 10
  }
});
const { planUber } = await import("../src/services/uberPlanner.js");

const base = { uid: "fake", start: { lat: START.lat, lon: START.lon }, maxKm: 15 };

test("planUber : 10×10 -> propose des trajets pour 11×11 qui couvrent toutes les cases manquantes", async () => {
  routeOffsetMeters = 0;
  const r = await planUber(base);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.currentUber, N);
  assert.equal(r.targetSize, N + 1);
  assert.ok(r.options.length >= 1);
  const best = r.options[0];
  assert.equal(best.complete, true, `${best.uncoveredCount} cases non couvertes`);
  assert.equal(best.missingCount, 2 * N + 1);
  assert.ok(best.distanceKm < 15, `${best.distanceKm.toFixed(1)} km`);
  // trié par distance croissante parmi les trajets complets
  const complete = r.options.filter((o) => o.complete);
  for (let i = 1; i < complete.length; i++) assert.ok(complete[i].distanceKm >= complete[i - 1].distanceKm);
  // sorties pour la carte et le GPX
  assert.match(best.gpx, /<trkseg>/);
  assert.equal(best.windowRing.length, 5);
  assert.equal(best.squaresPreview.new.features.length, best.missingCount);
});

test("planUber : un trajet avec une case non couverte est proposé, marqué incomplet, après les complets", async () => {
  routeOffsetMeters = 1500; // le routage s'écarte beaucoup : impossible de couvrir les cases
  const r = await planUber(base);
  routeOffsetMeters = 0;
  assert.equal(r.ok, true, r.message);
  assert.ok(r.options.length > 0 && r.options.length <= 2);
  assert.ok(r.options.every((o) => !o.complete && o.uncoveredCount > 0));
  assert.ok(r.options[0].squaresPreview.new.features.some((f) => f.properties.category === "uber-uncovered"));
  assert.equal(r.completeCount, 0);
});

test("planUber : les trajets complets passent avant les incomplets", async () => {
  routeOffsetMeters = 0;
  const r = await planUber(base);
  assert.equal(r.ok, true, r.message);
  const flags = r.options.map((o) => o.complete);
  assert.deepEqual(flags, [...flags].sort((a, b) => Number(b) - Number(a)));
  assert.ok(r.options[0].complete);
});

test("planUber : la taille d'uber saisie par l'utilisateur relève la cible", async () => {
  const r = await planUber({ ...base, currentUber: 14, maxKm: 6 });
  // un carré 15×15 est trop loin d'être complet pour 6 km : erreur explicite, pas un faux plan
  assert.equal(r.ok, false);
  assert.equal(r.targetSize, 15);
  assert.match(r.message, /10×10/);
});

test("planUber : trop peu de km => message clair", async () => {
  const r = await planUber({ ...base, maxKm: 1 });
  assert.equal(r.ok, false);
  assert.ok(["NO_LOOP_FOUND"].includes(r.reason));
});

test("planUber : moins de 14 appels de routage", async () => {
  routeCalls = 0;
  await planUber(base);
  assert.ok(routeCalls <= 8, `${routeCalls} appels`);
});

test("planUber sans aller-retour : les propositions renvoyées sont propres", async () => {
  routeOffsetMeters = 0;
  const r = await planUber({ ...base, noBacktrack: true });
  if (r.ok) {
    assert.equal(r.noBacktrack, true);
    assert.ok(r.options.every((o) => o.complete && o.retracedMeters <= Math.max(120, o.distanceKm * 40)));
  } else {
    assert.match(r.message, /aller-retour/);
  }
});

test("planUber sans aller-retour : un routage qui ne sait que repasser au même endroit est refusé", async () => {
  outAndBack = true;
  try {
    const r = await planUber({ ...base, noBacktrack: true });
    assert.equal(r.ok, false);
    assert.match(r.message, /aller-retour/);
    // sans l'option, les mêmes tracés sont acceptés
    const r2 = await planUber(base);
    assert.equal(r2.ok, true, r2.message);
  } finally {
    outAndBack = false;
  }
});
