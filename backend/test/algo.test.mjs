// =====================================================================================
// Tests du cœur algorithmique — modules purs uniquement (aucun appel réseau).
// Lancer avec :  npm test   (depuis backend/)
//
// Ce qui est couvert ici, ce sont précisément les deux défauts qui rendaient les plans
// inutilisables :
//   1. des cases lointaines et déconnectées valorisées comme des cases de frontière ;
//   2. une boucle qui n'utilisait qu'une fraction du budget de course disponible.
// =====================================================================================

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildYardinhoCore,
  computeFrontierDepth,
  computeYardinhoGrowth,
  computeCellPotential,
  connectivityWeight
} from "../src/lib/yardinho.js";
import {
  newCellsInRadius,
  areaBounds,
  makeInAreaTest,
  distanceMeters,
  routeKeysForZoom
} from "../src/lib/geo.js";
import { keyToCentroid, lonLatToTileXY } from "../src/lib/squadratsGrid.js";
import { buildLoop, tourStraightMeters, trimNodes } from "../src/services/loopBuilder.js";
import { pruneDeadEndSpurs, trackLengthMeters } from "../src/lib/trackCleanup.js";

const ZOOM = 17;
const START = { lat: 49.4624, lon: 1.0495 }; // secteur de test (Rouen), cf. capture utilisateur

// Bloc carré de cases possédées centré sur `origin`, de côté `size`.
function ownedBlock(origin, size) {
  const set = new Set();
  for (let dx = 0; dx < size; dx++) {
    for (let dy = 0; dy < size; dy++) {
      set.add(`${origin.x + dx}-${origin.y + dy}`);
    }
  }
  return set;
}

// -------------------------------------------------------------------------------------
// Connexité du yardinho
// -------------------------------------------------------------------------------------

// Définition du yardinho : composante connexe de cases INTÉRIEURES (possédées + leurs 4 voisines
// possédées). Un bloc 7×7 plein a donc un yardinho de 5×5 = 25 cases.
const base = lonLatToTileXY(START.lon, START.lat, ZOOM);
const k = (dx, dy) => `${base.x + dx}-${base.y + dy}`;
const coreOf = (owned) => buildYardinhoCore(owned, keyToCentroid(k(3, 3), ZOOM));

test("le yardinho ne compte que les cases dont les 4 voisines sont possédées", () => {
  const owned = ownedBlock(base, 7);
  owned.add(k(40, 40)); // case isolée très loin
  const core = coreOf(owned);

  assert.equal(core.size, 25, "bloc 7×7 => 5×5 cases intérieures");
  assert.ok(!core.has(k(0, 0)), "un coin du bloc n'est pas intérieur");
  assert.ok(core.has(k(3, 3)));
  assert.ok(!core.has(k(40, 40)));
});

test("un trou dans le bloc retire la case et ses 4 voisines du yardinho", () => {
  const owned = ownedBlock(base, 7);
  owned.delete(k(3, 3));
  const core = coreOf(owned);
  // seeds : la case la plus proche du centre qui reste intérieure
  assert.ok(![k(3, 3), k(2, 3), k(4, 3), k(3, 2), k(3, 4)].some((key) => core.has(key)));
});

test("une seule case gagnée sur le bord complète une case du bord : +1", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  const g = computeYardinhoGrowth(owned, core, new Set([k(7, 3)]));
  assert.equal(g.growth, 1);
  assert.equal(g.newConnected, 1);
});

test("une colonne entière gagnée le long du bord vaut +5", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  const column = new Set([1, 2, 3, 4, 5].map((y) => k(7, y)));
  assert.equal(computeYardinhoGrowth(owned, core, column).growth, 5);
});

test("un couloir d'une case de large n'agrandit presque rien", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  const corridor = new Set([7, 8, 9, 10, 11, 12].map((dx) => k(dx, 3)));
  const g = computeYardinhoGrowth(owned, core, corridor);
  assert.equal(g.growth, 1, "seule la case collée au bloc complète une case du bord");
  assert.ok(g.connectedKeys.size < corridor.size, "le reste du couloir est inutile");
});

test("un paquet de cases loin du yardinho ne l'agrandit pas", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  const faraway = new Set();
  for (let dx = 0; dx < 5; dx++) for (let dy = 0; dy < 5; dy++) faraway.add(k(30 + dx, 30 + dy));
  const g = computeYardinhoGrowth(owned, core, faraway);
  assert.equal(g.growth, 0);
  assert.equal(g.connectedKeys.size, 0);
});

test("combler le fossé raccroche un second bloc : le pont vaut très cher", () => {
  const owned = ownedBlock(base, 7);
  for (let dx = 8; dx <= 12; dx++) for (let dy = 1; dy <= 5; dy++) owned.add(k(dx, dy)); // bloc 5×5 orphelin
  const core = coreOf(owned);
  assert.equal(core.size, 25, "le second bloc n'est pas encore relié");

  const column = new Set([1, 2, 3, 4, 5].map((y) => k(7, y)));
  const g = computeYardinhoGrowth(owned, core, column);
  assert.equal(g.absorbedOwned, 9, "le cœur 3×3 du second bloc rejoint le yardinho");
  assert.equal(g.newConnected, 11);
  assert.equal(g.growth, 20, "5 cases courues = +20 de yardinho");
});

test("computeFrontierDepth part des cases qui font avancer le yardinho", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  const bounds = areaBounds(START, 4, ZOOM);
  const depth = computeFrontierDepth(owned, core, { inArea: makeInAreaTest(bounds) });

  assert.equal(depth.get(k(7, 3)), 1);
  assert.equal(depth.get(k(8, 3)), 2);
  assert.equal(depth.get(k(12, 3)), 6);

  assert.ok(connectivityWeight(1) > connectivityWeight(6), "une case de frontière pèse plus qu'une case éloignée");
  assert.ok(connectivityWeight(undefined) < connectivityWeight(20), "case hors de portée = plancher");
});

test("computeCellPotential : une case qui complète une case du bord vaut 1, un trou vaut davantage", () => {
  const owned = ownedBlock(base, 7);
  const core = coreOf(owned);
  assert.equal(computeCellPotential(owned, core, { secondLayer: false }).get(k(7, 3)), 1);
  assert.ok(computeCellPotential(owned, core).get(k(7, 3)) > 1, "la 2e couche s'ajoute"); 

  // un trou en bordure : la case manquante est entourée de 4 possédées
  const holed = ownedBlock(base, 7);
  holed.delete(k(6, 3));
  const core2 = coreOf(holed);
  const pot = computeCellPotential(holed, core2, { secondLayer: false });
  assert.ok((pot.get(k(6, 3)) || 0) > 1, `trou : ${pot.get(k(6, 3))}`);
});

// -------------------------------------------------------------------------------------
// Construction de boucle
// -------------------------------------------------------------------------------------

// Scénario réaliste : yardinho compact autour du départ, cases neuves tout autour.
function buildScenario({ ownedRadiusKm = 1.2, searchRadiusKm = 3.5 } = {}) {
  const owned = new Set();
  for (const cell of newCellsInRadius(START, ownedRadiusKm, new Set(), ZOOM)) owned.add(cell.key);

  const core = buildYardinhoCore(owned, START);
  const bounds = areaBounds(START, searchRadiusKm, ZOOM);
  const depth = computeFrontierDepth(owned, core, { inArea: makeInAreaTest(bounds) });
  const potential = computeCellPotential(owned, core);

  const cells = newCellsInRadius(START, searchRadiusKm, owned, ZOOM);
  const cellWeights = new Map();
  for (const cell of cells) {
    cell.depth = depth.get(cell.key);
    cell.weight = 0.25 + 0.15 * connectivityWeight(cell.depth) + (potential.get(cell.key) || 0);
    cellWeights.set(cell.key, cell.weight);
  }
  return { owned, core, cells, cellWeights };
}

test("la pondération privilégie la frontière du yardinho sur les cases lointaines", () => {
  const { cells } = buildScenario();
  const near = cells.filter((c) => c.distKm > 1.2 && c.distKm < 1.5);
  const far = cells.filter((c) => c.distKm > 3.0);
  const avg = (arr) => arr.reduce((s, c) => s + c.weight, 0) / arr.length;

  assert.ok(near.length && far.length, "le scénario doit produire les deux catégories");
  assert.ok(avg(near) > avg(far) * 1.5, `frontière ${avg(near).toFixed(2)} vs loin ${avg(far).toFixed(2)}`);
});

test("buildLoop remplit le budget de distance au lieu de s'arrêter à mi-parcours", () => {
  const { cells, cellWeights } = buildScenario();
  const budgetMeters = 10000;
  const detourFactor = 1.35;

  const loop = buildLoop({
    start: START,
    anchors: cells.filter((_, i) => i % 7 === 0).slice(0, 160),
    cellWeights,
    budgetMeters,
    detourFactor,
    maxNodes: 24
  });

  assert.ok(loop.nodes.length >= 4, `boucle trop pauvre : ${loop.nodes.length} waypoints`);
  assert.ok(loop.estimatedMeters <= budgetMeters + 1, "le budget ne doit jamais être dépassé");
  assert.ok(
    loop.estimatedMeters > budgetMeters * 0.6,
    `budget sous-utilisé : ${Math.round(loop.estimatedMeters)} m sur ${budgetMeters} m — c'est le bug qui faisait perdre le départ local`
  );
  assert.ok(loop.estimatedValue > 0);
});

test("buildLoop rend plus de valeur quand on lui donne plus de budget", () => {
  const { cells, cellWeights } = buildScenario();
  const anchors = cells.filter((_, i) => i % 7 === 0).slice(0, 160);
  const common = { start: START, anchors, cellWeights, detourFactor: 1.35, maxNodes: 30 };

  const small = buildLoop({ ...common, budgetMeters: 5000 });
  const large = buildLoop({ ...common, budgetMeters: 14000 });

  assert.ok(
    large.estimatedValue > small.estimatedValue,
    `14 km (${large.estimatedValue.toFixed(1)}) doit battre 5 km (${small.estimatedValue.toFixed(1)})`
  );
  assert.ok(large.estimatedMeters > small.estimatedMeters);
});

test("la boucle revient bien au point de départ et reste locale", () => {
  const { cells, cellWeights } = buildScenario();
  const loop = buildLoop({
    start: START,
    anchors: cells.filter((_, i) => i % 7 === 0).slice(0, 160),
    cellWeights,
    budgetMeters: 10000,
    detourFactor: 1.35,
    maxNodes: 24
  });

  // tourStraightMeters ferme le tour sur le départ : la longueur d'une boucle à 1 nœud est
  // exactement l'aller-retour vers ce nœud.
  const single = tourStraightMeters(START, [loop.nodes[0]]);
  assert.ok(Math.abs(single - 2 * distanceMeters(START, loop.nodes[0])) < 1);

  // Aucun waypoint ne doit sortir de la moitié du budget en distance au départ (sinon on ne
  // pourrait pas revenir).
  for (const node of loop.nodes) {
    assert.ok(distanceMeters(START, node) < 5000, "waypoint hors de portée du retour");
  }
});

// -------------------------------------------------------------------------------------
// Nettoyage des aller-retours sur la géométrie routée
// -------------------------------------------------------------------------------------

const M_PER_DEG_LAT = 111_320;
const mPerDegLon = (lat) => M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
const offset = ({ lat, lon }, east, north) => ({
  lat: lat + north / M_PER_DEG_LAT,
  lon: lon + east / mPerDegLon(lat)
});

// Polyligne densifiée tous les 25 m, comme le ferait un moteur de routage.
function densify(points, step = 25) {
  const coords = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const steps = Math.max(1, Math.ceil(distanceMeters(a, b) / step));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      coords.push([a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t]);
    }
  }
  const last = points[points.length - 1];
  coords.push([last.lon, last.lat]);
  return coords;
}

// Carré de 500 m de côté, fermé sur le départ.
function squareLoop() {
  return densify([
    START,
    offset(START, 500, 0),
    offset(START, 500, 500),
    offset(START, 0, 500),
    START
  ]);
}

// Poids maximal sur TOUTES les cases traversées : hypothèse la plus favorable aux
// aller-retours, un morceau n'est donc coupé que s'il n'apporte vraiment rien.
function weightsFor(coords) {
  const weights = new Map();
  for (const key of routeKeysForZoom(coords, 17)) weights.set(key, 1);
  return weights;
}

test("pruneDeadEndSpurs coupe un aller-retour dans un secteur déjà parcouru", () => {
  const loop = squareLoop();
  const k = 20; // ~500 m parcourus, en plein milieu du premier côté

  // Demi-tour : on revient sur 8 points (~200 m) puis on repart, exactement ce que produit
  // Valhalla quand un waypoint tombe dans une impasse déjà desservie par la boucle.
  const spurred = loop
    .slice(0, k + 1)
    .concat(loop.slice(k - 8, k).reverse(), loop.slice(k - 7, k + 1), loop.slice(k + 1));

  const result = pruneDeadEndSpurs(spurred, { cellWeights: weightsFor(spurred) });

  assert.equal(result.spurs.length, 1, "l'aller-retour doit être détecté");
  assert.ok(result.removedMeters > 300, `seulement ${Math.round(result.removedMeters)} m retirés`);
  assert.deepEqual(result.coordinates, loop, "on doit retomber exactement sur la boucle d'origine");
  assert.deepEqual(
    [...routeKeysForZoom(result.coordinates, 17)].sort(),
    [...routeKeysForZoom(spurred, 17)].sort(),
    "aucune case ne doit être perdue"
  );
});

test("pruneDeadEndSpurs garde l'antenne qui rapporte une case et rogne le surplus", () => {
  const loop = squareLoop();
  const k = 10;
  const from = { lon: loop[k][0], lat: loop[k][1] };

  // Antenne de 300 m plein sud : personne d'autre ne passe par là. Elle attrape une case
  // neuve, mais ~175 m suffisent pour l'attraper — les 125 m restants sont du rab.
  const out = densify([from, offset(from, 0, -300)]);
  const spurred = loop.slice(0, k + 1).concat(out.slice(1), out.slice(0, -1).reverse(), loop.slice(k + 1));

  const result = pruneDeadEndSpurs(spurred, { cellWeights: weightsFor(spurred) });

  // La garantie qui compte : on ne perd jamais une case, on ne perd que des mètres.
  assert.deepEqual(
    [...routeKeysForZoom(result.coordinates, 17)].sort(),
    [...routeKeysForZoom(spurred, 17)].sort(),
    "l'antenne rapporte une case : elle doit rester desservie"
  );
  assert.ok(
    trackLengthMeters(result.coordinates) < trackLengthMeters(spurred),
    "le surplus d'antenne, lui, doit sauter"
  );
  assert.ok(
    trackLengthMeters(result.coordinates) > trackLengthMeters(loop) + 100,
    "l'antenne ne doit pas être supprimée en entier"
  );
});

test("pruneDeadEndSpurs laisse une boucle propre intacte et la garde fermée", () => {
  const loop = squareLoop();
  const result = pruneDeadEndSpurs(loop, { cellWeights: weightsFor(loop) });

  assert.equal(result.spurs.length, 0);
  assert.deepEqual(result.coordinates, loop);

  // Garde-fou explicite : la boucle entière est elle-même un « aller-retour » au sens de la
  // détection (départ = arrivée). Elle ne doit jamais être candidate à la coupe.
  const empty = pruneDeadEndSpurs(loop, { cellWeights: new Map() });
  assert.ok(trackLengthMeters(empty.coordinates) > 0, "la boucle ne doit pas être supprimée en entier");
  assert.deepEqual(empty.coordinates[0], empty.coordinates[empty.coordinates.length - 1]);
});

test("trimNodes raccourcit la boucle en sacrifiant les nœuds les moins rentables", () => {
  const { cells, cellWeights } = buildScenario();
  const loop = buildLoop({
    start: START,
    anchors: cells.filter((_, i) => i % 7 === 0).slice(0, 160),
    cellWeights,
    budgetMeters: 12000,
    detourFactor: 1.35,
    maxNodes: 24
  });

  const dropCount = 3;
  const trimmed = trimNodes({ start: START, nodes: loop.nodes, cellWeights, dropCount });

  assert.equal(trimmed.length, loop.nodes.length - dropCount);
  assert.ok(tourStraightMeters(START, trimmed) < tourStraightMeters(START, loop.nodes));
});

test("potentiel : une poche orange clair séparée du yardinho par un trou d'une case vaut cher à raccorder", async () => {
  const { buildYardinhoCore, computeCellPotential } = await import("../src/lib/yardinho.js");
  const owned = new Set();
  const block = (x0, x1, y0, y1) => {
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) owned.add(`${x}-${y}`);
  };
  block(0, 9, 0, 9); // yardinho : intérieur 8×8 = 64
  block(11, 17, 0, 9); // poche : intérieur 5×8 = 40, séparée par la colonne x=10
  const core = new Set([...buildYardinhoCore(owned, { lon: 0, lat: 0 })]);
  // l'ancre est arbitraire : on construit le cœur directement à partir d'une case du bloc A
  const coreA = new Set();
  for (let x = 1; x <= 8; x++) for (let y = 1; y <= 8; y++) coreA.add(`${x}-${y}`);
  const pot = computeCellPotential(owned, coreA);
  // la case centrale du trou, avec ses deux voisines, rapporte 3 + (1+...) cases : poche absorbée
  assert.ok((pot.get("10-4") || 0) >= 10, `potentiel du trou = ${pot.get("10-4")}`);
  // une case collée au bord mais sans lien avec la poche vaut beaucoup moins
  assert.ok((pot.get("5--1") || 0) < (pot.get("10-4") || 0));
  void core;
});
