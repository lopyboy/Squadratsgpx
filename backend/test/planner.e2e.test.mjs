// =====================================================================================
// Test end-to-end de planTrip, avec les accès réseau simulés (Squadrats + Valhalla).
// Lancer avec :  npm test   (le flag --experimental-test-module-mocks est dans le script)
//
// Le scénario reproduit la situation qui posait problème :
//   - un yardinho compact autour du domicile, entouré de cases neuves à sa frontière ;
//   - un secteur déjà couvert à 6 km, lui aussi entouré de cases neuves — nombreuses, mais
//     déconnectées du yardinho du coureur.
// L'ancien algorithme partait en voiture vers le second. Le test vérifie qu'on reste sur
// place, et que la boucle utilise bien tout le temps disponible.
// =====================================================================================

import test, { mock } from "node:test";
import assert from "node:assert/strict";

import { newCellsInRadius, distanceMeters, routeKeysForZoom } from "../src/lib/geo.js";
import { lonLatToTileXY, keyToCentroid, lonLatToKey } from "../src/lib/squadratsGrid.js";

const START = { lat: 49.4624, lon: 1.0495 };
const PACE = 7.5; // min/km
const DRIVE_KMH = 32;
const ROAD_FACTOR = 1.35;
const FOOT_FACTOR = 1.4;

// ---------------------------------------------------------------------------
// Grille simulée : yardinho au domicile + secteur possédé isolé à 6 km à l'est
// ---------------------------------------------------------------------------
function buildFakeGrid() {
  const squadratinhos = new Set();
  for (const cell of newCellsInRadius(START, 1.2, new Set(), 17)) squadratinhos.add(cell.key);

  const farCenter = { lat: START.lat, lon: START.lon + 6 / (111 * Math.cos((START.lat * Math.PI) / 180)) };
  for (const cell of newCellsInRadius(farCenter, 0.8, new Set(), 17)) squadratinhos.add(cell.key);

  const squadrats = new Set();
  for (const key of squadratinhos) {
    const c = keyToCentroid(key, 17);
    const { x, y } = lonLatToTileXY(c.lon, c.lat, 14);
    squadrats.add(`${x}-${y}`);
  }
  return { squadratinhos, squadrats, yard: new Set(), yardinho: new Set(squadratinhos) };
}

const FAKE_GRID = buildFakeGrid();
const routeCalls = { auto: 0, pedestrian: 0 };

// Densifie une polyligne de waypoints pour imiter une géométrie routée. Renvoie aussi
// legBreaks (index de chaque waypoint dans la géométrie), comme le vrai routage.
function densifyWithBreaks(points) {
  const coords = [];
  const breaks = [0];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const steps = Math.max(1, Math.ceil(distanceMeters(a, b) / 50));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      coords.push([a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t]);
    }
    breaks.push(coords.length); // le point suivant (début du leg d'après) sera à cet index
  }
  const last = points[points.length - 1];
  coords.push([last.lon, last.lat]);
  return { coords, breaks };
}

// Réglages du faux routage, modifiables par les tests.
const fake = {
  lake: null, // { westOfLon, eastOfLon? } : zone d'eau, waypoints dedans injoignables
  outAndBack: false // le « routage » ne sait faire que des aller-retours (aucune boucle possible)
};

function fakeRoute(profile, rawPoints) {
  routeCalls[profile] += 1;
  let points = rawPoints;
  if (fake.lake && profile === "pedestrian") {
    // un waypoint dans le lac est injoignable : le tracé reste là où il était (tronçon nul)
    points = [];
    rawPoints.forEach((p, i) => {
      const inLake = i > 0 && i < rawPoints.length - 1 && p.lon < fake.lake.westOfLon;
      points.push(inLake ? points[points.length - 1] : p);
    });
  }
  if (fake.outAndBack && profile === "pedestrian") {
    const outward = points.slice(0, -1);
    points = [...outward, ...outward.slice(0, -1).reverse(), points[points.length - 1]];
  }
  let straight = 0;
  for (let i = 0; i < points.length - 1; i++) straight += distanceMeters(points[i], points[i + 1]);
  const factor = profile === "auto" ? ROAD_FACTOR : FOOT_FACTOR;
  const distanceKm = (straight * factor) / 1000;
  const { coords, breaks } = densifyWithBreaks(points);
  return {
    distanceKm,
    durationMinutes: profile === "auto" ? (distanceKm / DRIVE_KMH) * 60 : distanceKm * 9,
    // legBreaks n'a de sens que si on n'a pas touché à la liste de waypoints
    legBreaks: breaks,
    geometry: { type: "LineString", coordinates: coords }
  };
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
    route: async (profile, points) => fakeRoute(profile, points),
    routeChunked: async (profile, points) => fakeRoute(profile, points),
    MAX_LOCATIONS_PER_REQUEST: 20
  }
});

const { planTrip, __test } = await import("../src/services/planner.js");

const basePlan = {
  uid: "fake-uid",
  start: START,
  paceMinPerKm: PACE,
  totalMinutes: 120,
  marginMinutes: 5,
  maxDriveMinutes: 15
};


// Distance à vol d'oiseau entre le domicile et un point du plan, en km.
const kmFromHome = (p) => distanceMeters(START, p) / 1000;

// ---------------------------------------------------------------------------
// Le défaut d'origine : partir loin chercher des cases qui n'agrandissent rien
// ---------------------------------------------------------------------------

test("les départs candidats se placent sur la frontière du yardinho, pas sur les zones vierges", async () => {
  // Le rayon de recherche dépasse 10 km et l'essentiel de cette surface est vierge : c'est
  // exactement ce qui attirait l'ancien algorithme (« centres de densité de cases neuves »).
  const plan = await planTrip({ ...basePlan, maxDriveMinutes: 40 });

  assert.equal(plan.ok, true, plan.message);
  assert.ok(plan.debug.carSearchRadiusKm > 8, "le scénario doit bien offrir de grandes zones lointaines");

  const drivers = plan.debug.candidates.filter((c) => !c.isStart);
  assert.ok(drivers.length >= 2, "des départs en voiture doivent être proposés");
  for (const c of drivers) {
    assert.ok(
      kmFromHome(c) < 3.5,
      `candidat à ${kmFromHome(c).toFixed(1)} km : l'algo est reparti chercher une zone vierge lointaine`
    );
  }
});

test("le plan retenu agrandit réellement le yardinho", async () => {
  const plan = await planTrip({ ...basePlan, maxDriveMinutes: 40 });

  assert.equal(plan.ok, true, plan.message);
  assert.ok(plan.yardinho.connectivityUsed, "la pondération de connexité doit être active");
  assert.ok(plan.yardinho.growth > 0, "une boucle qui n'agrandit pas le yardinho ne doit pas gagner");
  const attached = plan.newSquaresCount - plan.yardinho.isolatedNew; // cases gagnées qui servent le yardinho
  assert.ok(
    attached >= plan.newSquaresCount * 0.5,
    `trop de cases inutiles : ${attached}/${plan.newSquaresCount} servent le yardinho`
  );
  assert.ok(
    kmFromHome(plan.runStart) < 3.5,
    `départ de course à ${kmFromHome(plan.runStart).toFixed(1)} km du domicile`
  );
});

test("un trajet voiture n'est retenu que s'il bat nettement le départ local", async () => {
  const plan = await planTrip({ ...basePlan, maxDriveMinutes: 40 });
  const local = plan.debug.candidates.find((c) => c.isStart);
  assert.ok(local && local.score != null, "le départ local doit toujours être évalué");

  if (plan.driveRoute) {
    const selected = plan.debug.candidates.find(
      (c) => c.lon === plan.debug.selected.lon && c.lat === plan.debug.selected.lat
    ) || plan.debug.candidates.find((c) => c.score != null && !c.isStart);

    assert.ok(
      selected.score >= local.score * plan.debug.driveGainThreshold,
      `départ en voiture retenu sans gain suffisant : ${selected.score} vs ${local.score} × ${plan.debug.driveGainThreshold}`
    );
    // Garde-fou anti-régression : le plan de la capture initiale faisait 64 min de voiture.
    assert.ok(
      plan.timeBudget.driveToMinutes * 2 < basePlan.totalMinutes * 0.25,
      `${Math.round(plan.timeBudget.driveToMinutes * 2)} min de voiture sur ${basePlan.totalMinutes} min de budget`
    );
  }
});

// ---------------------------------------------------------------------------
// Budget temps
// ---------------------------------------------------------------------------

test("la boucle consomme le temps de course disponible sans le dépasser", async () => {
  const plan = await planTrip({ ...basePlan });

  assert.equal(plan.ok, true, plan.message);
  const budgetKm = plan.timeBudget.runMinutesAvailable / PACE;
  const ratio = plan.runRoute.distanceKm / budgetKm;
  assert.ok(ratio > 0.8, `budget de course sous-utilisé : ${(ratio * 100).toFixed(0)} %`);
  assert.ok(ratio <= 1.07, `budget de course dépassé : ${(ratio * 100).toFixed(0)} %`);

  const total =
    plan.timeBudget.driveToMinutes +
    plan.timeBudget.driveFromMinutes +
    plan.timeBudget.runMinutesActual +
    plan.timeBudget.marginMinutes;
  assert.ok(total <= basePlan.totalMinutes * 1.03, `budget temps dépassé : ${total.toFixed(1)} min`);
});

test("maxDriveMinutes = 0 interdit toute proposition de trajet voiture", async () => {
  const plan = await planTrip({ ...basePlan, maxDriveMinutes: 0 });

  assert.equal(plan.ok, true, plan.message);
  assert.equal(plan.driveRoute, null);
  assert.equal(plan.debug.candidates.filter((c) => !c.isStart).length, 0);
  assert.equal(plan.timeBudget.maxDriveMinutes, 0);
  assert.ok(kmFromHome(plan.runStart) < 0.1);
});

// ---------------------------------------------------------------------------
// Sorties
// ---------------------------------------------------------------------------

test("le GPX exporté correspond au tracé de course et la boucle est fermée", async () => {
  const plan = await planTrip({ ...basePlan });

  assert.match(plan.gpx, /^<\?xml/);
  assert.match(plan.gpx, /<trkseg>/);
  assert.equal(
    (plan.gpx.match(/<trkpt/g) || []).length,
    plan.runRoute.geometry.coordinates.length
  );

  const coords = plan.runRoute.geometry.coordinates;
  const first = { lon: coords[0][0], lat: coords[0][1] };
  const last = { lon: coords[coords.length - 1][0], lat: coords[coords.length - 1][1] };
  assert.ok(distanceMeters(first, last) < 50, "la boucle doit revenir à son point de départ");
});

test("l'aperçu carte distingue les cases rattachées des cases isolées", async () => {
  const plan = await planTrip({ ...basePlan });
  const cats = plan.squaresPreview.new.features.map((f) => f.properties.category);

  assert.equal(cats.length, plan.newSquaresCount);
  assert.ok(cats.every((c) => c === "new-connected" || c === "new-isolated"));
  assert.equal(cats.filter((c) => c === "new-connected").length, plan.newSquaresCount - plan.yardinho.isolatedNew);
  // Les cases possédées sont bornées à l'emprise de la boucle : la réponse doit rester légère.
  assert.ok(
    plan.squaresPreview.owned.features.length < 4000,
    `aperçu trop lourd : ${plan.squaresPreview.owned.features.length} polygones`
  );
});

// ---------------------------------------------------------------------------
// Cas limites
// ---------------------------------------------------------------------------

test("un temps total dérisoire renvoie une erreur explicite plutôt qu'un plan dégradé", async () => {
  const plan = await planTrip({ ...basePlan, totalMinutes: 10 });

  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "NO_TIME");
  assert.match(plan.message, /min/);
});

test("le nombre d'appels au service de routage public reste raisonnable", async () => {
  routeCalls.auto = 0;
  routeCalls.pedestrian = 0;
  await planTrip({ ...basePlan });

  const total = routeCalls.auto + routeCalls.pedestrian;
  assert.ok(total <= 14, `trop d'appels au service de routage public : ${total}`);
});

// ---------------------------------------------------------------------------
// Mode « distance cible » (l'utilisateur saisit des km, pas un temps)
// ---------------------------------------------------------------------------

for (const targetKm of [5, 10, 18]) {
  test(`mode km : ${targetKm} km demandés -> boucle proche de la cible qui agrandit le yardinho`, async () => {
    const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm, maxDriveMinutes: 0 });

    assert.equal(plan.ok, true, plan.message);
    assert.equal(plan.mode, "distance");
    assert.equal(plan.driveRoute, null);
    const ratio = plan.runRoute.distanceKm / targetKm;
    assert.ok(ratio >= 0.8 && ratio <= 1.05, `${plan.runRoute.distanceKm.toFixed(2)} km pour ${targetKm} km demandés`);
    assert.ok(plan.yardinho.growth > 0, "le yardinho doit grandir");
  });
}

test("mode km : plus de km => au moins autant de croissance du yardinho", async () => {
  const small = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 5, maxDriveMinutes: 0 });
  const big = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 15, maxDriveMinutes: 0 });
  assert.ok(big.yardinho.growth >= small.yardinho.growth, `${big.yardinho.growth} < ${small.yardinho.growth}`);
});

test("mode km : le trajet voiture ne réduit pas la distance de course", async () => {
  const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 10, maxDriveMinutes: 30 });
  assert.equal(plan.ok, true, plan.message);
  const ratio = plan.runRoute.distanceKm / 10;
  assert.ok(ratio >= 0.8 && ratio <= 1.05, `${plan.runRoute.distanceKm.toFixed(2)} km pour 10 km demandés`);
});

test("mode km : une distance hors limites est refusée explicitement", async () => {
  const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 500 });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "BAD_REQUEST");
});


// ---------------------------------------------------------------------------
// Tracés optimisés : plus de détour pour des cases déjà couvertes ailleurs
// ---------------------------------------------------------------------------

import { buildYardinhoCore } from "../src/lib/yardinho.js";

test("dropRedundantNodes retire un waypoint planté dans une zone déjà possédée", async () => {
  const lonPerKm = 1 / (111.32 * Math.cos((START.lat * Math.PI) / 180));
  const latPerKm = 1 / 110.57;
  const at = (eastKm, northKm) => ({ lon: START.lon + eastKm * lonPerKm, lat: START.lat + northKm * latPerKm });

  // n3 est en plein milieu du yardinho : y aller ne rapporte aucune case neuve
  const nodes = [at(1.8, 0), at(1.8, 1.8), at(0.2, -0.8), at(-1.8, 1.8)];
  const routed = fakeRoute("pedestrian", [START, ...nodes, START]);
  // les deux tronçons qui desservent n3 ne traversent que des cases déjà possédées
  const owned17 = new Set(FAKE_GRID.squadratinhos);
  const lb = routed.legBreaks;
  for (const key of routeKeysForZoom(routed.geometry.coordinates.slice(lb[2], lb[4] + 1), 17, lonLatToKey)) owned17.add(key);
  const ctx = {
    owned17,
    owned14: new Set(),
    core: buildYardinhoCore(owned17, START),
    useConnectivity: true,
    cellWeights: new Map(),
    noBacktrack: false
  };
  const scored = __test.scoreRoutedLoop(routed.geometry.coordinates, ctx);
  const attempt = { routed, scored, nodes, spurs: [], legBreaks: routed.legBreaks, retrace: null };

  const { attempt: out, dropped } = await __test.dropRedundantNodes(attempt, START, ctx);

  assert.ok(dropped >= 1, "le waypoint inutile doit être retiré");
  assert.ok(out.nodes.length < nodes.length);
  assert.ok(out.routed.distanceKm < routed.distanceKm - 0.5, "le tracé doit raccourcir nettement");
  assert.ok(out.scored.score >= scored.score - 0.011, "sans rien perdre en score");
});

test("dropRedundantNodes garde un waypoint qui apporte des cases uniques", async () => {
  const lonPerKm = 1 / (111.32 * Math.cos((START.lat * Math.PI) / 180));
  const latPerKm = 1 / 110.57;
  const at = (eastKm, northKm) => ({ lon: START.lon + eastKm * lonPerKm, lat: START.lat + northKm * latPerKm });
  const nodes = [at(1.8, 0), at(1.8, 1.8), at(-1.8, 1.8)]; // tous en zone neuve
  const routed = fakeRoute("pedestrian", [START, ...nodes, START]);
  const owned17 = FAKE_GRID.squadratinhos;
  const ctx = {
    owned17, owned14: new Set(), core: buildYardinhoCore(owned17, START),
    useConnectivity: true, cellWeights: new Map(), noBacktrack: false
  };
  const scored = __test.scoreRoutedLoop(routed.geometry.coordinates, ctx);
  const { attempt: out } = await __test.dropRedundantNodes(
    { routed, scored, nodes, spurs: [], legBreaks: routed.legBreaks }, START, ctx
  );
  assert.equal(out.nodes.length, nodes.length);
  assert.ok(out.scored.score >= scored.score);
});

// ---------------------------------------------------------------------------
// Cases injoignables (lac) : on ne s'obstine pas, on propose autre chose
// ---------------------------------------------------------------------------

test("des cases dans un lac sont abandonnées et le plan reste valide", async () => {
  const lonPerKm = 1 / (111.32 * Math.cos((START.lat * Math.PI) / 180));
  fake.lake = { westOfLon: START.lon - 1.0 * lonPerKm };
  try {
    const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 10, maxDriveMinutes: 0 });
    assert.equal(plan.ok, true, plan.message);
    const local = plan.debug.candidates.find((c) => c.isStart);
    assert.ok(local.unreachableAnchors > 0, "des cibles dans le lac doivent être détectées comme injoignables");
    assert.ok(plan.yardinho.growth > 0);
    // aucune case du lac n'est comptée comme gagnée sans avoir été traversée
    const inLake = plan.squaresPreview.new.features.filter((f) => {
      const [lon] = f.geometry.coordinates[0][0];
      return lon < fake.lake.westOfLon - 0.004;
    });
    assert.equal(inLake.length, 0);
  } finally {
    fake.lake = null;
  }
});

// ---------------------------------------------------------------------------
// Option « aucun aller-retour »
// ---------------------------------------------------------------------------

test("aucun aller-retour : la boucle proposée ne repasse pas par les mêmes rues", async () => {
  const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 10, maxDriveMinutes: 0, noBacktrack: true });
  assert.equal(plan.ok, true, plan.message);
  assert.equal(plan.noBacktrack, true);
  const limit = Math.max(120, 0.04 * plan.runRoute.distanceKm * 1000);
  assert.ok(plan.retracedMeters <= limit, `${plan.retracedMeters} m repassés`);
});

test("aucun aller-retour : si le réseau n'offre que des aller-retours, pas de faux plan", async () => {
  fake.outAndBack = true;
  try {
    const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 10, maxDriveMinutes: 0, noBacktrack: true });
    assert.equal(plan.ok, false);
    assert.match(plan.message, /sans aller-retour/);
  } finally {
    fake.outAndBack = false;
  }
});

test("addNearbyCells ajoute une case neuve voisine du tracé qui agrandit le yardinho", async () => {
  const lonPerKm = 1 / (111.32 * Math.cos((START.lat * Math.PI) / 180));
  const latPerKm = 1 / 110.57;
  const at = (e, n) => ({ lon: START.lon + e * lonPerKm, lat: START.lat + n * latPerKm });
  const nodes = [at(1.15, -0.6), at(1.15, 0.6)];
  const routed = fakeRoute("pedestrian", [START, ...nodes, START]);
  const owned17 = FAKE_GRID.squadratinhos;
  const ctx = {
    owned17, owned14: new Set(), core: buildYardinhoCore(owned17, START),
    useConnectivity: true, cellWeights: new Map(), noBacktrack: false
  };
  const scored = __test.scoreRoutedLoop(routed.geometry.coordinates, ctx);
  const attempt = { routed, scored, nodes, spurs: [], legBreaks: routed.legBreaks, retrace: null };
  const { attempt: out, added } = await __test.addNearbyCells(attempt, START, ctx, 50);
  assert.ok(added >= 1, "au moins une case voisine doit être ajoutée");
  assert.ok(out.scored.score > scored.score);
  assert.ok(out.routed.distanceKm - routed.distanceKm <= 0.15 * added + 1e-6, "détour minime");

  // plafond de distance : rien n'est ajouté si le tracé est déjà au maximum
  const none = await __test.addNearbyCells(attempt, START, ctx, 0.1);
  assert.equal(none.added, 0);
});

test("meilleur rendement : une boucle au moins aussi rentable par km que la boucle pleine distance", async () => {
  const plain = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 14, maxDriveMinutes: 0 });
  const ratio = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 14, maxDriveMinutes: 0, bestRatio: true });
  assert.equal(plain.ok, true, plain.message);
  assert.equal(ratio.ok, true, ratio.message);
  assert.equal(ratio.bestRatio, true);
  const km = (p) => p.runRoute.distanceKm;
  assert.ok(km(ratio) <= 14 * 1.03 + 1e-6, `${km(ratio)} km`);
  const perKm = (p) => p.yardinho.growth / km(p);
  assert.ok(Math.abs(ratio.growthPerKm - perKm(ratio)) < 0.01);
  assert.ok(perKm(ratio) >= perKm(plain) - 1e-6, `${perKm(ratio)} < ${perKm(plain)}`);
  assert.ok(ratio.yardinho.growth > 0);
});

test("trimForRatio retire un maillon faible qui fait baisser le rendement", async () => {
  const lonPerKm = 1 / (111.32 * Math.cos((START.lat * Math.PI) / 180));
  const latPerKm = 1 / 110.57;
  const at = (e, n) => ({ lon: START.lon + e * lonPerKm, lat: START.lat + n * latPerKm });
  // n3 : long crochet sur des cases déjà possédées -> beaucoup de km, presque aucun score
  const nodes = [at(1.8, 0), at(1.8, 1.8), at(0.2, -0.8), at(-1.8, 1.8)];
  const routed = fakeRoute("pedestrian", [START, ...nodes, START]);
  const owned17 = new Set(FAKE_GRID.squadratinhos);
  const lb = routed.legBreaks;
  for (const key of routeKeysForZoom(routed.geometry.coordinates.slice(lb[2], lb[4] + 1), 17, lonLatToKey)) owned17.add(key);
  const ctx = { owned17, owned14: new Set(), core: buildYardinhoCore(owned17, START), useConnectivity: true, cellWeights: new Map(), noBacktrack: false, bestRatio: true };
  const scored = __test.scoreRoutedLoop(routed.geometry.coordinates, ctx);
  const attempt = { routed, scored, nodes, spurs: [], legBreaks: routed.legBreaks, retrace: null };
  const { attempt: out, dropped } = await __test.trimForRatio(attempt, START, ctx);
  assert.ok(dropped >= 1);
  assert.ok(out.scored.score / out.routed.distanceKm > scored.score / routed.distanceKm);
});

test("une poche de cases à toi hors yardinho, séparée par un trou, est visée et raccordée", async () => {
  const saved = new Set(FAKE_GRID.squadratinhos);
  const { x: x0, y: y0 } = lonLatToTileXY(START.lon, START.lat, 17);
  FAKE_GRID.squadratinhos.clear();
  const block = (xa, xb, ya, yb) => {
    for (let x = xa; x <= xb; x++) for (let y = ya; y <= yb; y++) FAKE_GRID.squadratinhos.add(`${x}-${y}`);
  };
  block(x0 - 7, x0 + 5, y0 - 6, y0 + 6); // yardinho autour du départ (intérieur 11×11 = 121)
  block(x0 + 7, x0 + 14, y0 - 6, y0 + 6); // poche à toi, séparée par la colonne x0+6 (intérieur 6×11 = 66)
  try {
    const plan = await planTrip({ ...basePlan, totalMinutes: null, targetKm: 5, maxDriveMinutes: 0 });
    assert.equal(plan.ok, true, plan.message);
    // combler le trou raccorde la poche : la croissance dépasse largement les quelques cases du trou
    assert.ok(plan.yardinho.growth >= 40, `croissance = ${plan.yardinho.growth}`);
    assert.ok(plan.yardinho.absorbedOwned >= 30, `absorbé = ${plan.yardinho.absorbedOwned}`);
  } finally {
    FAKE_GRID.squadratinhos.clear();
    for (const k of saved) FAKE_GRID.squadratinhos.add(k);
  }
});
