// =====================================================================================
// planner.js — Orchestration du plan de course.
//
// OBJECTIF D'OPTIMISATION (réécrit)
// ---------------------------------
// L'ancienne version maximisait le nombre brut de nouvelles cases par minute. Résultat :
// elle envoyait faire 32 min de voiture pour aller ramasser un paquet de cases au milieu
// de nulle part, cases qui n'agrandissaient même pas le yardinho puisqu'elles n'étaient
// reliées à rien. Ce que le jeu récompense vraiment, c'est la CROISSANCE DU YARDINHO :
// la zone connexe de squadratinhos possédés.
//
// Le score d'un plan est donc désormais :
//
//     score = croissance_yardinho + 0.25 x (cases_neuves_non_connectées)
//
// où croissance_yardinho compte à la fois les cases neuves qui rejoignent le yardinho ET
// les îlots de cases déjà possédées que la boucle vient raccrocher au passage. Les cases
// isolées gardent une valeur résiduelle (elles restent des squadratinhos) mais ne peuvent
// plus justifier à elles seules un long trajet.
//
// POLITIQUE VOITURE (double garde-fou, cf. arbitrage produit)
// ----------------------------------------------------------
//   1. plafond dur `maxDriveMinutes` sur le trajet aller, réglé par l'utilisateur ;
//   2. biais local : un départ en voiture n'est retenu que s'il fait au moins
//      DRIVE_GAIN_THRESHOLD fois mieux que le départ depuis la position de l'utilisateur.
//      Le départage final se fait ensuite à l'efficacité (score / minutes totales), ce qui
//      re-pénalise le temps de voiture.
//
// PIPELINE
// --------
//   1. validation uid + budget temps
//   2. rayon de recherche = portée voiture + portée course (et non plus une constante)
//   3. grille possédée (z14 + z17) via l'API Squadrats
//   4. yardinho = composante connexe autour de l'utilisateur ; profondeur de frontière
//      pour chaque case neuve -> poids d'attractivité
//   5. candidats de départ : la position de l'utilisateur + les clusters de frontière
//      atteignables sous le plafond voiture (et non plus les zones vides les plus denses)
//   6. PASSE A — hors réseau : une boucle estimée pour chaque candidat, classement
//   7. PASSE B — réseau : trajet voiture réel + boucle routée, avec recalibrage du facteur
//      de détour pour REMPLIR le budget de course (l'ancienne version en laissait 60 %)
//   8. sélection avec biais local, puis réponse (GeoJSON + GPX + budget temps + debug)
// =====================================================================================

import { fetchTimestamp, keyToCentroid, keyToSquareRing, lonLatToKey, lonLatToTileXY } from "../lib/squadratsGrid.js";
import {
  newCellsInRadius,
  areaBounds,
  makeInAreaTest,
  routeKeysForZoom,
  distanceMeters
} from "../lib/geo.js";
import {
  buildYardinhoCore,
  computeFrontierDepth,
  computeYardinhoGrowth,
  computeCellPotential,
  connectivityWeight,
  MIN_MEANINGFUL_CORE_SIZE
} from "../lib/yardinho.js";
import { fetchGridForArea } from "./squadratsClient.js";
import { route as routeValhalla, routeChunked } from "./routingClient.js";
import { buildLoop, trimNodes, tourStraightMeters } from "./loopBuilder.js";
import { pruneDeadEndSpurs, trackLengthMeters } from "../lib/trackCleanup.js";
import { buildGpx } from "../lib/gpx.js";
import { analyzeRetrace, isClean } from "../lib/retrace.js";

// --- Budget & déplacement ------------------------------------------------------------
const AVG_CITY_DRIVE_KMH = 32;
const ROAD_WINDING_FACTOR = 1.35; // vol d'oiseau -> km de route réels (estimation pré-routage)
const MIN_MEANINGFUL_RUN_MINUTES = 12; // sous ce seuil, sortir la voiture n'a aucun sens
const MAX_GRID_RADIUS_KM = 14; // borne le nombre de tuiles z12 téléchargées

// --- Sélection des candidats de départ -----------------------------------------------
const MIN_DRIVE_CANDIDATE_DISTANCE_KM = 1.2; // en deçà, c'est déjà couvert par le départ local
const MIN_CANDIDATE_SPACING_M = 2000;
const K_DRIVE_CANDIDATES = 4;
const N_ROUTED_CANDIDATES = 3; // combien de candidats méritent de vrais appels de routage
const CANDIDATE_BLOCK_CELLS = 4; // ~800 m : taille du bloc d'agrégation pour trouver les clusters

// --- Construction de boucle -----------------------------------------------------------
const RUN_SELECTION_RADIUS_FACTOR = 0.32; // rayon de sélection des cases ~ budget course x ce facteur
const DEFAULT_FOOT_DETOUR_FACTOR = 1.35;
const MAX_ANCHORS = 160;
const BACKTRACK_REPAIR_ROUNDS = 3; // tentatives de reconstruction pour supprimer les aller-retours
const BACKTRACK_BAN_RADIUS_M = 150; // autour d'un waypoint fautif, on retire les ancres candidates
const MAX_ROUTE_ITERATIONS = 3;
const BUDGET_MIN_FILL = 0.86; // en dessous, on refait une passe pour utiliser tout le temps dispo
const BUDGET_MAX_OVERRUN = 1.06;
// Mode « distance cible » : l'utilisateur donne des km, on vise plus juste.
const KM_MODE_MIN_FILL = 0.93;
const KM_MODE_MAX_OVERRUN = 1.03;
const KM_MODE_ACCEPT_FILL = 0.85; // une boucle sous ce ratio n'est retenue qu'en dernier recours
const MIN_TARGET_KM = 1;
const MAX_TARGET_KM = 60;
const NODES_PER_KM = 2.2;
const MIN_NODES = 6;
const MAX_NODES = 36;

// --- Scoring ---------------------------------------------------------------------------
const ISOLATED_SQUARE_VALUE = 0.25; // une case neuve non reliée au yardinho vaut 1/4 de case reliée
// --- Mode « meilleur rendement » (yardinho gagné par km) ----------------------------------
const BEST_RATIO_FRACTIONS = [0.25, 0.35, 0.5, 0.65, 0.8, 1];
const BEST_RATIO_MIN_KM = 2;
const RATIO_TRIM_ROUNDS = 3;
const RATIO_TRIM_MIN_SAVED_M = 150;
const RATIO_TRIM_MIN_IMPROVEMENT = 1.02; // +2 % de rendement au moins pour justifier un reroutage

function ratioBudgets(maxKm) {
  const out = new Set();
  for (const f of BEST_RATIO_FRACTIONS) out.add(Math.round(Math.max(Math.min(BEST_RATIO_MIN_KM, maxKm), maxKm * f) * 10) / 10);
  return [...out].sort((a, b) => a - b);
}
const DRIVE_GAIN_THRESHOLD = 1.4; // un départ en voiture doit faire +40 % pour être envisagé

// --- Aperçu carte -----------------------------------------------------------------------
const PREVIEW_MARGIN_KM = 0.6; // marge autour de la boucle pour l'affichage des cases possédées

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Budget de course pour un trajet voiture donné.
//  - mode temps  : tout ce qui reste du temps total une fois la voiture et la marge retirées ;
//  - mode km     : la distance demandée, quoi qu'il arrive (la voiture ne la réduit pas).
function runBudgetFor(driveMinutes, ctx, chosenKm = null) {
  if (ctx.bestRatio && chosenKm) {
    return { runMinutes: chosenKm * ctx.paceMinPerKm, budgetKm: chosenKm };
  }
  if (ctx.targetKm) {
    return { runMinutes: ctx.targetKm * ctx.paceMinPerKm, budgetKm: ctx.targetKm };
  }
  const runMinutes = ctx.totalMinutes - 2 * driveMinutes - ctx.marginMinutes;
  return { runMinutes, budgetKm: runMinutes / ctx.paceMinPerKm };
}

// =====================================================================================
// Sélection des candidats
// =====================================================================================

// Regroupe les cases neuves en blocs de ~800 m, score chaque bloc par le poids cumulé de sa
// fenêtre 3x3 (~2.4 km, la taille d'un « secteur de course »), et retient les k meilleurs
// blocs mutuellement espacés.
//
// Différence essentielle avec l'ancienne `pickDensityCandidates` : le poids d'une case vient
// de sa proximité à la frontière du yardinho, pas de la densité de cases vierges. Une grande
// tache blanche loin de tout (champs, forêt, autre ville) a un poids faible et n'attire plus
// l'algorithme.
function pickDriveCandidates(cells, { minDistKm, maxDistKm, k }) {
  const blocks = new Map();
  for (const cell of cells) {
    if (cell.distKm < minDistKm || cell.distKm > maxDistKm) continue;
    const bx = Math.floor(cell.x / CANDIDATE_BLOCK_CELLS);
    const by = Math.floor(cell.y / CANDIDATE_BLOCK_CELLS);
    const bk = `${bx}:${by}`;
    let block = blocks.get(bk);
    if (!block) {
      block = { bx, by, weight: 0, best: cell };
      blocks.set(bk, block);
    }
    block.weight += cell.weight;
    if (cell.weight > block.best.weight) block.best = cell;
  }

  const scored = [];
  for (const block of blocks.values()) {
    let score = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nb = blocks.get(`${block.bx + dx}:${block.by + dy}`);
        if (nb) score += nb.weight;
      }
    }
    scored.push({ cell: block.best, score });
  }
  scored.sort((a, b) => b.score - a.score);

  const picked = [];
  for (const { cell, score } of scored) {
    if (picked.length >= k) break;
    if (picked.some((p) => distanceMeters(p, cell) < MIN_CANDIDATE_SPACING_M)) continue;
    picked.push({ lon: cell.lon, lat: cell.lat, isStart: false, clusterScore: score });
  }
  return picked;
}

// Sous-échantillonne les cases en « ancres » utilisables comme waypoints : une case par bloc
// (la mieux pondérée), avec une taille de bloc croissante jusqu'à tenir sous MAX_ANCHORS.
function buildAnchors(cells, maxAnchors = MAX_ANCHORS) {
  let last = [];
  for (const group of [2, 3, 4, 5, 6, 8, 10]) {
    const map = new Map();
    for (const cell of cells) {
      const gk = `${Math.floor(cell.x / group)}:${Math.floor(cell.y / group)}`;
      const cur = map.get(gk);
      if (!cur || cell.weight > cur.weight || (cell.weight === cur.weight && cell.distKm < cur.distKm)) {
        map.set(gk, cell);
      }
    }
    last = [...map.values()];
    if (last.length <= maxAnchors) return last;
  }
  return last
    .sort((a, b) => b.weight - a.weight || a.distKm - b.distKm)
    .slice(0, maxAnchors);
}

// =====================================================================================
// Nettoyage + scoring exact d'un tracé routé
// =====================================================================================

// Retire les aller-retours stériles de la géométrie routée et met à jour la distance en
// conséquence. Le kilométrage vient de Valhalla (mesure de référence), on lui applique donc
// le ratio de longueur mesuré sur la géométrie plutôt que de le recalculer de zéro.
function cleanRoutedLoop(routed, ctx) {
  const pruned = pruneDeadEndSpurs(routed.geometry.coordinates, {
    cellWeights: ctx.cellWeights,
    // Option « aucun aller-retour » : on coupe toute antenne, même si elle rapportait une case.
    ...(ctx.noBacktrack ? { minValuePerMeter: Infinity } : {})
  });
  if (!pruned.spurs.length) return { routed, spurs: [] };

  const before = trackLengthMeters(routed.geometry.coordinates);
  const scale = before > 0 ? trackLengthMeters(pruned.coordinates) / before : 1;

  return {
    routed: {
      distanceKm: routed.distanceKm * scale,
      durationMinutes: routed.durationMinutes * scale,
      geometry: { type: "LineString", coordinates: pruned.coordinates }
    },
    spurs: pruned.spurs
  };
}

// Score d'un ensemble de cases gagnées : croissance exacte du yardinho + 1/4 de point par case
// gagnée qui n'y contribue pas.
function scoreGained(gained17, ctx) {
  const growth = ctx.useConnectivity
    ? computeYardinhoGrowth(ctx.owned17, ctx.core, gained17)
    : { growth: 0, newConnected: 0, absorbedOwned: 0, connectedKeys: new Set() };
  const isolatedCount = gained17.size - growth.connectedKeys.size;
  return { growth, isolatedCount, score: growth.growth + ISOLATED_SQUARE_VALUE * isolatedCount };
}

function scoreRoutedLoop(coordinates, ctx) {
  const gained17 = new Set();
  for (const key of routeKeysForZoom(coordinates, 17, lonLatToKey)) {
    if (!ctx.owned17.has(key)) gained17.add(key);
  }
  const gained14 = new Set();
  for (const key of routeKeysForZoom(coordinates, 14, lonLatToKey)) {
    if (!ctx.owned14.has(key)) gained14.add(key);
  }

  const { growth, isolatedCount, score } = scoreGained(gained17, ctx);
  return { gained17, gained14, growth, isolatedCount, score };
}

// =====================================================================================
// PASSE A — estimation hors réseau
// =====================================================================================

function estimateCandidate(candidate, ctx) {
  const straightKm = candidate.isStart ? 0 : distanceMeters(ctx.start, candidate) / 1000;
  const driveMinutes = candidate.isStart
    ? 0
    : ((straightKm * ROAD_WINDING_FACTOR) / AVG_CITY_DRIVE_KMH) * 60;

  const budgets = ctx.bestRatio ? ratioBudgets(ctx.targetKm) : [runBudgetFor(driveMinutes, ctx).budgetKm];
  let best = null;
  const rows = [];
  let sweep = [];
  for (const budgetKm of budgets) {
    const runMinutes = budgetKm * ctx.paceMinPerKm;
    if (!ctx.targetKm && runMinutes < MIN_MEANINGFUL_RUN_MINUTES) {
      return { candidate, driveMinutes, rejected: "temps de course résiduel trop faible (estimation)" };
    }
    const cells = cellsAround(candidate, budgetKm, ctx);
    if (!cells.length) continue;
    const loop = buildLoop({
      start: candidate,
      anchors: buildAnchors(cells),
      cellWeights: ctx.cellWeights,
      budgetMeters: budgetKm * 1000,
      detourFactor: DEFAULT_FOOT_DETOUR_FACTOR,
      maxNodes: nodeBudget(budgetKm)
    });
    if (!loop.nodes.length) continue;

    // Score estimé sur la version « lignes droites » : suffisant pour classer les candidats,
    // le vrai score sera recalculé sur la géométrie routée en passe B.
    const gained = new Set();
    for (const key of loop.coveredKeys) if (!ctx.owned17.has(key)) gained.add(key);
    const { growth, score: estScore } = scoreGained(gained, ctx);
    const estRunKm = Math.max(loop.estimatedMeters / 1000, 0.1);
    const estRunMinutes = estRunKm * ctx.paceMinPerKm;
    const estTotal = 2 * driveMinutes + estRunMinutes;
    const row = {
      candidate,
      driveMinutes,
      runMinutes,
      budgetKm,
      estScore,
      estGrowth: growth.growth,
      estNewCount: gained.size,
      estEfficiency: estTotal > 0 ? estScore / estTotal : 0
    };
    rows.push(row);
    sweep.push({ budgetKm, estScore, perKm: estScore / estRunKm });
    if (!best || row.estEfficiency > best.estEfficiency) best = row;
  }
  if (!best) {
    return { candidate, driveMinutes, rejected: "aucune boucle constructible dans le budget" };
  }
  if (ctx.bestRatio) {
    best.sweep = sweep;
    // variantes à router réellement : le meilleur ratio estimé, le 2e, et la distance max
    // (l'estimation en ligne droite se trompe : on tranche sur le ratio du vrai tracé).
    const byEff = [...rows].sort((a, b) => b.estEfficiency - a.estEfficiency);
    best.variants = [...new Set([byEff[0], byEff[1], rows[rows.length - 1]].filter(Boolean))];
  }
  return best;
}

function cellsAround(point, budgetKm, ctx) {
  // Une boucle ne peut pas s'éloigner de plus de ~1/2 périmètre du départ, et en pratique
  // bien moins (il faut revenir). Ce facteur borne la zone de sélection des cases.
  const radiusKm = Math.max(0.8, budgetKm * RUN_SELECTION_RADIUS_FACTOR);
  const out = [];
  for (const cell of ctx.newCells) {
    if (distanceMeters(point, cell) / 1000 <= radiusKm) out.push(cell);
  }
  return out;
}

function nodeBudget(budgetKm) {
  return clamp(Math.round(budgetKm * NODES_PER_KM), MIN_NODES, MAX_NODES);
}

// =====================================================================================
// PASSE B — routage réel + recalibrage du facteur de détour
// =====================================================================================

// Quand le nettoyage retire un morceau du tracé (indices [from, to] de la géométrie courante),
// les repères de waypoints (legBreaks) doivent suivre le même décalage.
function remapBreaks(breaks, spurs) {
  if (!breaks) return null;
  let out = breaks.slice();
  for (const sp of spurs) {
    const cut = sp.to - sp.from;
    out = out.map((b) => (b <= sp.from ? b : b > sp.to ? b - cut : sp.from));
  }
  return out;
}

const REDUNDANT_NODE_MIN_SAVED_M = 60; // sous ce gain de distance, inutile de rerouter
const REDUNDANT_NODE_MAX_LOSS = 0.01; // « ne rapporte rien d'unique »
const REDUNDANT_ROUNDS = 2;

// Optimisation finale : retire les waypoints qui ne rapportent AUCUNE case que le reste du
// tracé ne couvre pas déjà (typiquement un détour pour une case qu'on traverse de toute façon
// plus loin). Pour chaque waypoint on isole les cases couvertes uniquement par ses deux
// tronçons, on mesure ce que leur perte coûterait en score, et la distance qu'on économiserait.
// Le nouveau tracé n'est gardé que s'il est plus court et ne perd rien.
async function dropRedundantNodes(attempt, runStart, ctx) {
  let cur = attempt;
  let dropped = 0;
  for (let round = 0; round < REDUNDANT_ROUNDS; round++) {
    const { nodes, legBreaks } = cur;
    if (!legBreaks || legBreaks.length !== nodes.length + 2 || nodes.length < 2) break;
    const coords = cur.routed.geometry.coordinates;

    const legKeys = [];
    const cover = new Map();
    for (let k = 0; k <= nodes.length; k++) {
      const keys = routeKeysForZoom(coords.slice(legBreaks[k], legBreaks[k + 1] + 1), 17, lonLatToKey);
      legKeys.push(keys);
      for (const key of keys) cover.set(key, (cover.get(key) || 0) + 1);
    }

    const gained = cur.scored.gained17;
    const candidates = [];
    for (let j = 0; j < nodes.length; j++) {
      const a = legKeys[j];
      const b = legKeys[j + 1];
      const unique = new Set();
      for (const key of new Set([...a, ...b])) {
        if (!gained.has(key)) continue;
        const own = (a.has(key) ? 1 : 0) + (b.has(key) ? 1 : 0);
        if (cover.get(key) === own) unique.add(key);
      }
      let loss = 0;
      if (unique.size) {
        const rest = new Set([...gained].filter((k) => !unique.has(k)));
        loss = cur.scored.score - scoreGained(rest, ctx).score;
      }
      const prev = j === 0 ? runStart : nodes[j - 1];
      const next = j === nodes.length - 1 ? runStart : nodes[j + 1];
      const legMeters = trackLengthMeters(coords.slice(legBreaks[j], legBreaks[j + 2] + 1));
      const saved = legMeters - DEFAULT_FOOT_DETOUR_FACTOR * distanceMeters(prev, next);
      if (loss <= REDUNDANT_NODE_MAX_LOSS && saved >= REDUNDANT_NODE_MIN_SAVED_M) {
        candidates.push({ j, saved });
      }
    }
    if (!candidates.length) break;

    // on ne retire pas deux waypoints voisins d'un coup : leurs tronçons se recouvrent
    candidates.sort((x, y) => y.saved - x.saved);
    const picked = [];
    for (const c of candidates) if (picked.every((p) => Math.abs(p.j - c.j) >= 2)) picked.push(c);
    const drop = new Set(picked.map((p) => p.j));
    const newNodes = nodes.filter((_, i) => !drop.has(i));

    let routed;
    try {
      routed = await routeChunked("pedestrian", [runStart, ...newNodes, runStart]);
    } catch {
      break;
    }
    const cleaned = cleanRoutedLoop(routed, ctx);
    const scored = scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx);
    // garde-fou : on n'accepte que si c'est plus court ET que le score ne baisse pas
    if (cleaned.routed.distanceKm >= cur.routed.distanceKm || scored.score < cur.scored.score - REDUNDANT_NODE_MAX_LOSS) {
      break;
    }
    cur = {
      routed: cleaned.routed,
      scored,
      nodes: newNodes,
      spurs: cleaned.spurs,
      legBreaks: remapBreaks(routed.legBreaks, cleaned.spurs),
      retrace: analyzeRetrace(cleaned.routed.geometry.coordinates)
    };
    dropped += picked.length;
  }
  return { attempt: cur, dropped };
}

// Mode « meilleur rendement » : retire les waypoints dont le rendement marginal (score perdu
// par km économisé) est pire que le rendement moyen de la boucle. Retirer un maillon faible
// raccourcit la boucle plus qu'il ne réduit le score : le ratio score/km monte.
async function trimForRatio(attempt, runStart, ctx) {
  let cur = attempt;
  let dropped = 0;
  for (let round = 0; round < RATIO_TRIM_ROUNDS; round++) {
    const { nodes, legBreaks } = cur;
    if (!legBreaks || legBreaks.length !== nodes.length + 2 || nodes.length < 2) break;
    const coords = cur.routed.geometry.coordinates;
    const legKeys = [];
    const cover = new Map();
    for (let k = 0; k <= nodes.length; k++) {
      const keys = routeKeysForZoom(coords.slice(legBreaks[k], legBreaks[k + 1] + 1), 17, lonLatToKey);
      legKeys.push(keys);
      for (const key of keys) cover.set(key, (cover.get(key) || 0) + 1);
    }
    const D = cur.routed.distanceKm * 1000;
    const S = cur.scored.score;
    const ratio = S / D;
    let pick = null;
    for (let j = 0; j < nodes.length; j++) {
      const a = legKeys[j];
      const b = legKeys[j + 1];
      const unique = new Set();
      for (const key of new Set([...a, ...b])) {
        if (!cur.scored.gained17.has(key)) continue;
        const own = (a.has(key) ? 1 : 0) + (b.has(key) ? 1 : 0);
        if (cover.get(key) === own) unique.add(key);
      }
      const rest = new Set([...cur.scored.gained17].filter((k) => !unique.has(k)));
      const loss = unique.size ? S - scoreGained(rest, ctx).score : 0;
      const prev = j === 0 ? runStart : nodes[j - 1];
      const next = j === nodes.length - 1 ? runStart : nodes[j + 1];
      const legMeters = trackLengthMeters(coords.slice(legBreaks[j], legBreaks[j + 2] + 1));
      const saved = legMeters - DEFAULT_FOOT_DETOUR_FACTOR * distanceMeters(prev, next);
      if (saved < RATIO_TRIM_MIN_SAVED_M || D - saved < 800) continue;
      const newRatio = (S - loss) / (D - saved);
      if (newRatio > ratio * RATIO_TRIM_MIN_IMPROVEMENT && (!pick || newRatio > pick.newRatio)) pick = { j, newRatio };
    }
    if (!pick) break;
    const newNodes = nodes.filter((_, i) => i !== pick.j);
    let routed;
    try {
      routed = await routeChunked("pedestrian", [runStart, ...newNodes, runStart]);
    } catch {
      break;
    }
    const cleaned = cleanRoutedLoop(routed, ctx);
    const scored = scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx);
    const retrace = analyzeRetrace(cleaned.routed.geometry.coordinates);
    const real = scored.score / Math.max(cleaned.routed.distanceKm * 1000, 1);
    if (real <= ratio || (ctx.noBacktrack && !isClean(retrace))) break;
    cur = {
      routed: cleaned.routed,
      scored,
      nodes: newNodes,
      spurs: cleaned.spurs,
      legBreaks: remapBreaks(routed.legBreaks, cleaned.spurs),
      retrace
    };
    dropped++;
  }
  return { attempt: cur, dropped };
}

// -------------------------------------------------------------------------------------
// Cases « presque gratuites » : une case neuve qui améliore le score et passe à quelques
// dizaines de mètres du tracé est ajoutée via un point de passage, si le détour reste minime.
// -------------------------------------------------------------------------------------
const NEARBY_MAX_OFFSET_M = 120;
const NEARBY_MAX_EXTRA_KM_PER_CELL = 0.15;
const NEARBY_MIN_GAIN = 0.2;
const NEARBY_MAX_GROUPS = 3;
const NEARBY_MAX_GROUP_SIZE = 3;
const NEARBY_MAX_FOUND = 120;
const NEARBY_ROUNDS = 3;
const NEIGHBOR_OFFSETS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

// Cases neuves à moins de ~120 m du tracé, regroupées par paquets de 1 à 3 cases voisines.
// Une case seule peut ne rien rapporter (il en faut 2 ou 3 de la même colonne pour rendre une
// case du yardinho « intérieure ») : on évalue donc aussi des paquets, construits
// gloutonnement, et on retient le meilleur gain total.
function nearbyCandidates(cur, ctx) {
  const coords = cur.routed.geometry.coordinates;
  const found = new Map(); // key -> index du point de tracé le plus proche trouvé
  const latPerM = 1 / 110570;
  const steps = [-NEARBY_MAX_OFFSET_M, -NEARBY_MAX_OFFSET_M / 2, 0, NEARBY_MAX_OFFSET_M / 2, NEARBY_MAX_OFFSET_M];
  let acc = 0;
  let nextSample = 0;
  for (let i = 0; i < coords.length; i++) {
    if (i > 0) acc += distanceMeters({ lon: coords[i - 1][0], lat: coords[i - 1][1] }, { lon: coords[i][0], lat: coords[i][1] });
    if (acc < nextSample) continue;
    nextSample = acc + 40;
    const [lon, lat] = coords[i];
    const lonPerM = latPerM / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    for (const dy of steps) {
      for (const dx of steps) {
        const key = lonLatToKey(lon + dx * lonPerM, lat + dy * latPerM, 17);
        if (ctx.owned17.has(key) || cur.scored.gained17.has(key) || found.has(key)) continue;
        found.set(key, i);
      }
    }
  }
  const keys = [...found.keys()].slice(0, NEARBY_MAX_FOUND);
  const gainOf = (set) => {
    const g = new Set(cur.scored.gained17);
    for (const k of set) g.add(k);
    return scoreGained(g, ctx).score - cur.scored.score;
  };
  const neighborsOf = (key) => {
    const [x, y] = key.split("-").map(Number);
    return NEIGHBOR_OFFSETS.map(([dx, dy]) => `${x + dx}-${y + dy}`).filter((k) => found.has(k));
  };

  const out = [];
  const seen = new Set();
  for (const key of keys) {
    let group = [key];
    let gain = gainOf(group);
    while (group.length < NEARBY_MAX_GROUP_SIZE) {
      let bestN = null;
      let bestGain = gain;
      for (const nb of new Set(group.flatMap(neighborsOf))) {
        if (group.includes(nb)) continue;
        const g = gainOf([...group, nb]);
        if (g > bestGain + 0.05) {
          bestGain = g;
          bestN = nb;
        }
      }
      if (!bestN) break;
      group = [...group, bestN];
      gain = bestGain;
    }
    if (gain < NEARBY_MIN_GAIN) continue;
    const sig = [...group].sort().join("|");
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({ keys: group, gain, perCell: gain / group.length, idxs: group.map((k) => found.get(k)) });
  }
  return out.sort((a, b) => b.gain - a.gain);
}

async function addNearbyCells(attempt, runStart, ctx, maxKm) {
  let cur = attempt;
  let added = 0;
  for (let round = 0; round < NEARBY_ROUNDS; round++) {
    const { nodes, legBreaks } = cur;
    if (!legBreaks || legBreaks.length !== nodes.length + 2) break;
    const groups = nearbyCandidates(cur, ctx);
    if (!groups.length) break;

    const legOf = (idx) => {
      let k = 0;
      while (k < legBreaks.length - 2 && legBreaks[k + 1] <= idx) k++;
      return k;
    };
    // groupes disjoints, un seul par tronçon du tracé
    const picks = [];
    const usedKeys = new Set();
    const usedLegs = new Set();
    for (const g of groups) {
      if (picks.length >= NEARBY_MAX_GROUPS) break;
      const leg = legOf(g.idxs[0]);
      if (usedLegs.has(leg) || g.keys.some((k) => usedKeys.has(k))) continue;
      picks.push({ ...g, leg });
      usedLegs.add(leg);
      g.keys.forEach((k) => usedKeys.add(k));
    }

    const tryGroups = async (subset) => {
      const newNodes = [...nodes];
      // de la fin vers le début pour ne pas décaler les positions d'insertion
      for (const g of [...subset].sort((a, b) => b.leg - a.leg)) {
        const prev = g.leg === 0 ? runStart : nodes[g.leg - 1];
        const ordered = g.keys
          .map((k) => ({ key: k, ...keyToCentroid(k, 17) }))
          .sort((a, b) => distanceMeters(prev, a) - distanceMeters(prev, b));
        newNodes.splice(g.leg, 0, ...ordered);
      }
      let routed;
      try {
        routed = await routeChunked("pedestrian", [runStart, ...newNodes, runStart]);
      } catch {
        return null;
      }
      const cleaned = cleanRoutedLoop(routed, ctx);
      const scored = scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx);
      const nCells = subset.reduce((n, g) => n + g.keys.length, 0);
      const extraKm = cleaned.routed.distanceKm - cur.routed.distanceKm;
      const retrace = analyzeRetrace(cleaned.routed.geometry.coordinates);
      const ok =
        scored.score >= cur.scored.score + NEARBY_MIN_GAIN &&
        extraKm <= NEARBY_MAX_EXTRA_KM_PER_CELL * nCells &&
        cleaned.routed.distanceKm <= Math.max(maxKm, cur.routed.distanceKm) &&
        (!ctx.noBacktrack || isClean(retrace)) &&
        (!ctx.bestRatio ||
          scored.score / Math.max(cleaned.routed.distanceKm, 0.1) >= cur.scored.score / Math.max(cur.routed.distanceKm, 0.1));
      if (!ok) return null;
      return {
        attempt: {
          routed: cleaned.routed,
          scored,
          nodes: newNodes,
          spurs: cleaned.spurs,
          legBreaks: remapBreaks(routed.legBreaks, cleaned.spurs),
          retrace
        },
        count: nCells
      };
    };

    // tout d'un coup, sinon les meilleurs groupes un par un (3 appels de routage au plus)
    let accepted = await tryGroups(picks);
    if (!accepted && picks.length > 1) accepted = await tryGroups(picks.slice(0, 1));
    if (!accepted && picks.length > 2) accepted = await tryGroups(picks.slice(1, 2));
    if (!accepted) break;
    cur = accepted.attempt;
    added += accepted.count;
  }
  return { attempt: cur, added };
}

// Exposé pour les tests unitaires de l'optimisation finale.
export const __test = { trimForRatio, addNearbyCells, dropRedundantNodes, scoreRoutedLoop, cleanRoutedLoop };

async function routeCandidate(estimate, ctx) {
  const entry = {
    lon: estimate.candidate.lon,
    lat: estimate.candidate.lat,
    isStart: !!estimate.candidate.isStart,
    driveMinutes: null,
    runMinutesAvailable: null,
    runDistanceBudgetKm: null,
    newSquaresCount: null,
    yardinhoGrowth: null,
    score: null,
    efficiency: null,
    overBudget: false,
    prunedSpurs: 0,
    prunedMeters: 0,
    prunedNodes: 0,
    addedNearby: 0,
    unreachableAnchors: 0,
    error: null
  };

  // --- trajet voiture réel ---
  let driveRoute = null;
  let driveMinutes = 0;
  let runStart = { lon: estimate.candidate.lon, lat: estimate.candidate.lat };

  if (!estimate.candidate.isStart) {
    try {
      driveRoute = await routeValhalla("auto", [ctx.start, estimate.candidate]);
    } catch (err) {
      entry.error = `routage voiture indisponible : ${err.message}`;
      return { entry };
    }
    driveMinutes = driveRoute.durationMinutes;
    if (driveMinutes > ctx.driveCapMinutes) {
      entry.driveMinutes = driveMinutes;
      entry.error = `trajet voiture réel (${Math.round(driveMinutes)} min) au-dessus du plafond de ${Math.round(ctx.driveCapMinutes)} min`;
      return { entry };
    }
    // Le point de départ effectif est l'extrémité du trajet voiture : Valhalla l'a accroché
    // au réseau routier, c'est donc un endroit où l'on peut réellement se garer, contrairement
    // au centroïde de case qui pouvait tomber en plein champ.
    const coords = driveRoute.geometry.coordinates;
    const last = coords[coords.length - 1];
    runStart = { lon: last[0], lat: last[1] };
  }
  entry.driveMinutes = driveMinutes;

  const { runMinutes: runMinutesAvailable, budgetKm } = runBudgetFor(driveMinutes, ctx, estimate.budgetKm);
  entry.runMinutesAvailable = runMinutesAvailable;
  if (!ctx.targetKm && runMinutesAvailable < MIN_MEANINGFUL_RUN_MINUTES) {
    entry.error = "temps de course résiduel trop faible après l'aller-retour voiture";
    return { entry };
  }

  entry.runDistanceBudgetKm = budgetKm;

  const cells = cellsAround(runStart, budgetKm, ctx);
  if (!cells.length) {
    entry.error = "aucune case neuve à portée de course depuis ce départ";
    return { entry };
  }
  const allAnchors = buildAnchors(cells);
  // Ancres « injoignables » : le tracé n'a pas traversé leur case (lac, zone privée, pas de
  // route). On les bannit pour les reconstructions suivantes au lieu de refaire le même détour.
  const unreachable = new Set();
  let anchors = allAnchors;
  const maxNodes = nodeBudget(budgetKm);

  // --- boucle : on route, on mesure l'écart réel/vol d'oiseau, on reconstruit ---
  //
  // C'est le mécanisme qui fait que la boucle REMPLIT le budget. L'ancienne version partait
  // d'un facteur de détour fixe (1.5) et ne savait que retirer des points quand ça dépassait,
  // jamais en rajouter quand ça sous-consommait : elle rendait des boucles de 7 km là où
  // l'utilisateur avait 15 km de budget.
  let detourFactor = DEFAULT_FOOT_DETOUR_FACTOR;
  const attempts = [];
  let prunedSpurs = 0;
  let prunedMeters = 0;

  for (let iter = 0; iter < ctx.maxRouteIterations; iter++) {
    const loop = buildLoop({
      start: runStart,
      anchors,
      cellWeights: ctx.cellWeights,
      budgetMeters: budgetKm * 1000,
      detourFactor,
      maxNodes
    });
    if (!loop.nodes.length) break;

    let routed;
    try {
      routed = await routeChunked("pedestrian", [runStart, ...loop.nodes, runStart]);
    } catch (err) {
      entry.error = `routage piéton indisponible : ${err.message}`;
      return { entry };
    }

    // Nettoyage AVANT scoring : le plan livré est la trace nettoyée, c'est donc elle qui
    // doit être mesurée et notée.
    const cleaned = cleanRoutedLoop(routed, ctx);
    const scored = scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx);
    attempts.push({
      routed: cleaned.routed,
      scored,
      nodes: loop.nodes,
      spurs: cleaned.spurs,
      legBreaks: remapBreaks(routed.legBreaks, cleaned.spurs),
      retrace: analyzeRetrace(cleaned.routed.geometry.coordinates)
    });
    prunedSpurs += cleaned.spurs.length;

    let newlyUnreachable = 0;
    for (const node of loop.nodes) {
      if (node.key && !scored.gained17.has(node.key) && !unreachable.has(node.key)) {
        unreachable.add(node.key);
        newlyUnreachable++;
      }
    }
    if (newlyUnreachable) anchors = allAnchors.filter((a) => !unreachable.has(a.key));
    prunedMeters += (routed.distanceKm - cleaned.routed.distanceKm) * 1000;

    // Le remplissage se juge sur la distance AVANT nettoyage : si le réseau a bien rempli le
    // budget, relancer une passe ne ferait que réinjecter les aller-retours qu'on vient de
    // retirer. Une boucle un peu plus courte que le budget est le résultat voulu.
    const fill = routed.distanceKm / budgetKm;
    // Bien rempli ET aucune cible injoignable : fini. Sinon on reconstruit sans les cases
    // qu'on n'a pas pu atteindre (tant qu'il reste des itérations).
    const fillMin = ctx.bestRatio && budgetKm < ctx.targetKm * 0.99 ? KM_MODE_ACCEPT_FILL : ctx.fillMin;
    if (fill >= fillMin && fill <= ctx.fillMax && !newlyUnreachable) break;
    if (!anchors.length) break;

    // Recalibrage : le facteur observé est le meilleur prédicteur pour la reconstruction
    // suivante. Borné pour éviter qu'un aller-retour pathologique ne fasse diverger.
    // On se base sur la distance AVANT nettoyage : c'est elle qui mesure le détour réel du
    // réseau. Utiliser la distance nettoyée ferait croire au builder qu'il a de la marge et
    // le relancerait à en rajouter, donc à recréer des aller-retours.
    const observed = (routed.distanceKm * 1000) / Math.max(tourStraightMeters(runStart, loop.nodes), 1);
    const next = clamp(observed, 1.02, 2.6);
    if (Math.abs(next - detourFactor) < 0.02 && !newlyUnreachable) break; // convergé, inutile de dépenser un appel de plus
    detourFactor = next;
  }

  if (!attempts.length) {
    entry.error = "aucune boucle constructible dans le budget de distance";
    return { entry };
  }

  // --- Option « aucun aller-retour » : reconstruction sans les waypoints qui forcent un demi-tour ---
  if (ctx.noBacktrack && attempts.length) {
    let banned = [];
    for (let round = 0; round < BACKTRACK_REPAIR_ROUNDS; round++) {
      const base = attempts
        .filter((a) => !isClean(a.retrace))
        .reduce((acc, a) => (!acc || a.scored.score > acc.scored.score ? a : acc), null);
      if (!base || attempts.some((a) => isClean(a.retrace) && a.routed.distanceKm <= budgetKm * ctx.fillMax)) break;

      // waypoints proches d'un passage répété : ce sont eux qui causent l'aller-retour
      const culprits = base.nodes.filter((n) =>
        base.retrace.points.some((p) => distanceMeters(n, { lon: p[0], lat: p[1] }) < 70)
      );
      if (!culprits.length) break;
      banned = banned.concat(culprits);
      const freeAnchors = anchors.filter((a) => !banned.some((b) => distanceMeters(a, b) < BACKTRACK_BAN_RADIUS_M));
      if (!freeAnchors.length) break;

      const loop = buildLoop({
        start: runStart,
        anchors: freeAnchors,
        cellWeights: ctx.cellWeights,
        budgetMeters: budgetKm * 1000,
        detourFactor,
        maxNodes
      });
      if (!loop.nodes.length) break;
      try {
        const routed = await routeChunked("pedestrian", [runStart, ...loop.nodes, runStart]);
        const cleaned = cleanRoutedLoop(routed, ctx);
        prunedSpurs += cleaned.spurs.length;
        prunedMeters += (routed.distanceKm - cleaned.routed.distanceKm) * 1000;
        attempts.push({
          routed: cleaned.routed,
          scored: scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx),
          nodes: loop.nodes,
          spurs: cleaned.spurs,
          retrace: analyzeRetrace(cleaned.routed.geometry.coordinates)
        });
      } catch {
        break;
      }
    }
  }

  // Dernier recours : si aucun essai ne rentre, on allège la boucle de ses nœuds les moins
  // rentables (valeur perdue / mètres économisés) et on route une dernière fois. Mieux vaut
  // dépenser un appel de plus que de rendre un plan qui ne tient pas dans le temps annoncé.
  if (!attempts.some((a) => a.routed.distanceKm <= budgetKm * ctx.fillMax)) {
    const shortest = attempts.reduce(
      (acc, a) => (!acc || a.routed.distanceKm < acc.routed.distanceKm ? a : acc),
      null
    );
    const overshoot = shortest.routed.distanceKm / (budgetKm * ctx.fillMax);
    const dropCount = Math.max(1, Math.ceil(shortest.nodes.length * (1 - 1 / overshoot)));
    const trimmed = trimNodes({
      start: runStart,
      nodes: shortest.nodes,
      cellWeights: ctx.cellWeights,
      dropCount
    });
    if (trimmed.length) {
      try {
        const routed = await routeChunked("pedestrian", [runStart, ...trimmed, runStart]);
        const cleaned = cleanRoutedLoop(routed, ctx);
        prunedSpurs += cleaned.spurs.length;
        prunedMeters += (routed.distanceKm - cleaned.routed.distanceKm) * 1000;
        attempts.push({
          routed: cleaned.routed,
          scored: scoreRoutedLoop(cleaned.routed.geometry.coordinates, ctx),
          nodes: trimmed,
          spurs: cleaned.spurs
        });
      } catch {
        // Routage indisponible pour cet ultime essai : on garde les tentatives précédentes.
      }
    }
  }

  if (ctx.noBacktrack) {
    for (let i = attempts.length - 1; i >= 0; i--) {
      if (!attempts[i].retrace) attempts[i].retrace = analyzeRetrace(attempts[i].routed.geometry.coordinates);
      if (!isClean(attempts[i].retrace)) attempts.splice(i, 1);
    }
    if (!attempts.length) {
      entry.error = "aucune boucle sans aller-retour trouvée depuis ce départ";
      return { entry };
    }
  }

  const inBudget = attempts.filter((a) => a.routed.distanceKm <= budgetKm * ctx.fillMax);
  // Mode km : on écarte les boucles nettement plus courtes que demandé tant qu'une autre existe.
  const wellFilled = ctx.targetKm
    ? inBudget.filter((a) => a.routed.distanceKm >= budgetKm * KM_MODE_ACCEPT_FILL)
    : inBudget;
  const pool = wellFilled.length ? wellFilled : inBudget.length ? inBudget : attempts;
  const valueOf = (a) => (ctx.bestRatio ? a.scored.score / Math.max(a.routed.distanceKm, 0.1) : a.scored.score);
  let best = pool.reduce((acc, a) => {
    if (!acc) return a;
    if (inBudget.length) return valueOf(a) > valueOf(acc) ? a : acc;
    return a.routed.distanceKm < acc.routed.distanceKm ? a : acc; // repli : le moins hors budget
  }, null);

  // Optimisation finale : plus aucun détour pour des cases déjà couvertes ailleurs.
  const optimized = await dropRedundantNodes(best, runStart, ctx);
  best = optimized.attempt;
  entry.prunedNodes = optimized.dropped;
  if (ctx.bestRatio) {
    const trimmed = await trimForRatio(best, runStart, ctx);
    best = trimmed.attempt;
    entry.ratioTrimmed = trimmed.dropped;
  }
  const extended = await addNearbyCells(
    best, runStart, ctx,
    ctx.bestRatio ? ctx.targetKm * ctx.fillMax : ctx.targetKm ? budgetKm * ctx.fillMax : budgetKm
  );
  best = extended.attempt;
  entry.addedNearby = extended.added;
  entry.unreachableAnchors = unreachable.size;

  const runMinutesActual = best.routed.distanceKm * ctx.paceMinPerKm;
  const totalMinutesUsed = 2 * driveMinutes + runMinutesActual;
  const efficiency = totalMinutesUsed > 0 ? best.scored.score / totalMinutesUsed : 0;

  entry.newSquaresCount = best.scored.gained17.size;
  entry.yardinhoGrowth = best.scored.growth.growth;
  entry.score = best.scored.score;
  entry.efficiency = efficiency;
  entry.overBudget = inBudget.length === 0;
  entry.prunedSpurs = prunedSpurs;
  entry.prunedMeters = Math.round(prunedMeters);

  return {
    entry,
    result: {
      isStart: !!estimate.candidate.isStart,
      debugEntry: entry, // permet d'annoter le candidat s'il est ensuite écarté par le biais local
      runStart,
      driveRoute,
      driveMinutes,
      runMinutesAvailable,
      runMinutesActual,
      runRoute: best.routed,
      retracedMeters: best.retrace ? Math.round(best.retrace.retracedMeters) : 0,
      scored: best.scored,
      score: best.scored.score,
      efficiency,
      overBudget: inBudget.length === 0
    }
  };
}

// =====================================================================================
// Point d'entrée
// =====================================================================================

export async function planTrip({
  uid,
  start,
  paceMinPerKm,
  totalMinutes,
  marginMinutes = 5,
  maxDriveMinutes = 10,
  targetKm = null, // si fourni : mode « distance cible », totalMinutes est ignoré
  noBacktrack = false, // option : aucun aller-retour (pas de rues repassées)
  bestRatio = false // avec targetKm = distance MAX : cherche le meilleur rendement yardinho/km
}) {
  const kmMode = Number.isFinite(targetKm) && targetKm > 0;
  // --- 1) uid + budget temps ---
  try {
    await fetchTimestamp(uid);
  } catch (err) {
    return { ok: false, reason: "INVALID_UID", message: `uid Squadrats invalide ou inaccessible : ${err.message}` };
  }

  if (kmMode && (targetKm < MIN_TARGET_KM || targetKm > MAX_TARGET_KM)) {
    return {
      ok: false,
      reason: "BAD_REQUEST",
      message: `Distance cible hors limites : choisis entre ${MIN_TARGET_KM} et ${MAX_TARGET_KM} km.`
    };
  }
  if (kmMode) marginMinutes = 0; // la marge n'a de sens que pour un budget temps

  const runMinutesIfLocal = kmMode ? targetKm * paceMinPerKm : totalMinutes - marginMinutes;
  if (!kmMode && runMinutesIfLocal < MIN_MEANINGFUL_RUN_MINUTES) {
    return {
      ok: false,
      reason: "NO_TIME",
      message: `Temps total trop court : il resterait moins de ${MIN_MEANINGFUL_RUN_MINUTES} min de course même en partant à pied d'ici. Essaie avec au moins ${Math.ceil(MIN_MEANINGFUL_RUN_MINUTES + marginMinutes)} min.`
    };
  }

  // Plafond voiture : minimum entre le réglage utilisateur et ce que le budget permet en
  // gardant une course qui vaille le déplacement.
  const driveCapMinutes = clamp(
    Number.isFinite(maxDriveMinutes) ? maxDriveMinutes : 10,
    0,
    kmMode ? 60 : Math.max(0, (totalMinutes - marginMinutes - MIN_MEANINGFUL_RUN_MINUTES) / 2)
  );

  // --- 2) rayon de recherche = portée voiture + portée course ---
  const localRunKm = kmMode ? targetKm : runMinutesIfLocal / paceMinPerKm;
  const runReachKm = Math.max(0.8, localRunKm * RUN_SELECTION_RADIUS_FACTOR);
  const driveReachKm = ((driveCapMinutes / 60) * AVG_CITY_DRIVE_KMH) / ROAD_WINDING_FACTOR;
  const gridRadiusKm = Math.min(MAX_GRID_RADIUS_KM, Math.max(1.5, driveReachKm + runReachKm));

  // --- 3) grille possédée ---
  let grid;
  try {
    grid = await fetchGridForArea(uid, start, gridRadiusKm);
  } catch (err) {
    return { ok: false, reason: "NO_DATA", message: `Échec de récupération des données Squadrats : ${err.message}` };
  }

  const owned17 = grid.squadratinhos;
  const owned14 = grid.squadrats;
  if (owned17.size === 0 && owned14.size === 0) {
    return {
      ok: false,
      reason: "NO_DATA",
      message: "Aucune donnée Squadrats trouvée dans cette zone pour cet uid (zone jamais visitée, ou hors couverture)."
    };
  }

  // --- 4) yardinho + pondération de connexité ---
  const core = buildYardinhoCore(owned17, start);
  const useConnectivity = core.size >= MIN_MEANINGFUL_CORE_SIZE;
  const bounds = areaBounds(start, gridRadiusKm, 17);
  const frontierDepth = useConnectivity
    ? computeFrontierDepth(owned17, core, { inArea: makeInAreaTest(bounds) })
    : new Map();

  const newCells = newCellsInRadius(start, gridRadiusKm, owned17, 17);
  if (!newCells.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      message: "Toutes les cases squadratinho accessibles dans le rayon de recherche sont déjà possédées. Augmente le temps disponible ou le plafond de trajet voiture."
    };
  }

  // Poids d'une case neuve = attrait de l'approche (décroît avec la distance à la frontière)
  // + potentiel (nombre de cases du bord du yardinho qu'elle aide à rendre « intérieures »).
  const potential = useConnectivity ? computeCellPotential(owned17, core) : new Map();
  const cellWeights = new Map();
  for (const cell of newCells) {
    cell.depth = frontierDepth.get(cell.key);
    // plancher = valeur d'une case isolée ; l'approche pèse peu (la boucle traverse gratuitement
    // les cases déjà possédées) ; le potentiel porte l'essentiel de la valeur.
    cell.weight = useConnectivity
      ? ISOLATED_SQUARE_VALUE + 0.15 * connectivityWeight(cell.depth) + (potential.get(cell.key) || 0)
      : 1;
    cellWeights.set(cell.key, cell.weight);
  }

  const ctx = {
    start,
    targetKm: kmMode ? targetKm : null,
    bestRatio: kmMode && !!bestRatio,
    noBacktrack: !!noBacktrack,
    fillMin: kmMode ? KM_MODE_MIN_FILL : BUDGET_MIN_FILL,
    fillMax: kmMode ? KM_MODE_MAX_OVERRUN : BUDGET_MAX_OVERRUN,
    maxRouteIterations: kmMode ? MAX_ROUTE_ITERATIONS + 1 : MAX_ROUTE_ITERATIONS,
    totalMinutes,
    marginMinutes,
    paceMinPerKm,
    driveCapMinutes,
    owned17,
    owned14,
    core,
    useConnectivity,
    newCells,
    cellWeights
  };

  // --- 5) candidats ---
  const localCandidate = { lon: start.lon, lat: start.lat, isStart: true };
  const driveCandidates =
    driveCapMinutes > 0
      ? pickDriveCandidates(newCells, {
          minDistKm: MIN_DRIVE_CANDIDATE_DISTANCE_KM,
          maxDistKm: driveReachKm,
          k: K_DRIVE_CANDIDATES
        })
      : [];

  // --- 6) PASSE A : estimation hors réseau, classement ---
  const estimates = [localCandidate, ...driveCandidates].map((c) => estimateCandidate(c, ctx));
  const viable = estimates.filter((e) => !e.rejected);

  const debugCandidates = estimates
    .filter((e) => e.rejected)
    .map((e) => ({
      lon: e.candidate.lon,
      lat: e.candidate.lat,
      isStart: !!e.candidate.isStart,
      driveMinutes: e.driveMinutes ?? null,
      runMinutesAvailable: e.runMinutes ?? null,
      runDistanceBudgetKm: e.budgetKm ?? null,
      newSquaresCount: null,
      yardinhoGrowth: null,
      score: null,
      efficiency: null,
      overBudget: false,
      error: e.rejected
    }));

  if (!viable.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      message: "Aucun point de départ ne permet de construire une boucle intéressante dans ce budget.",
      debug: buildDebug({ gridRadiusKm, newCells, core, useConnectivity, driveCapMinutes, candidates: debugCandidates, selected: null })
    };
  }

  // On ne dépense des appels de routage que sur les meilleurs candidats estimés — le départ
  // local est toujours conservé, c'est la référence du biais local.
  viable.sort((a, b) => (b.estEfficiency ?? 0) - (a.estEfficiency ?? 0));
  const shortlist = [];
  const localEstimate = viable.find((e) => e.candidate.isStart);
  if (localEstimate) {
    if (ctx.bestRatio && localEstimate.variants) shortlist.push(...localEstimate.variants);
    else shortlist.push(localEstimate);
  }
  for (const e of viable) {
    if (shortlist.length >= N_ROUTED_CANDIDATES) break;
    if (!shortlist.includes(e)) shortlist.push(e);
  }
  for (const e of viable) {
    if (shortlist.includes(e)) continue;
    debugCandidates.push({
      lon: e.candidate.lon,
      lat: e.candidate.lat,
      isStart: !!e.candidate.isStart,
      driveMinutes: e.driveMinutes,
      runMinutesAvailable: e.runMinutes,
      runDistanceBudgetKm: e.budgetKm,
      newSquaresCount: null,
      yardinhoGrowth: e.estGrowth ?? null,
      score: e.estScore ?? null,
      efficiency: e.estEfficiency ?? null,
      overBudget: false,
      error: "écarté avant routage (estimation moins bonne que les candidats retenus)"
    });
  }

  // --- 7) PASSE B : routage réel ---
  const results = [];
  for (const estimate of shortlist) {
    const { entry, result } = await routeCandidate(estimate, ctx);
    debugCandidates.push(entry);
    if (result) results.push(result);
  }

  if (ctx.bestRatio) {
    // une seule proposition par départ : celle dont le vrai tracé rapporte le plus par km
    const byStart = new Map();
    for (const r of results) {
      const k = r.isStart ? "local" : `${r.runStart.lon},${r.runStart.lat}`;
      const prev = byStart.get(k);
      const ratio = (x) => x.score / Math.max(x.runRoute?.distanceKm ?? x.scored.distanceKm ?? 1, 0.1);
      if (!prev || ratio(r) > ratio(prev)) byStart.set(k, r);
    }
    results.splice(0, results.length, ...byStart.values());
  }

  if (!results.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      message: noBacktrack
        ? "Aucune boucle sans aller-retour n'a été trouvée à cet endroit pour cette distance (le réseau de rues force des demi-tours). Essaie une autre distance, un autre départ, ou décoche l'option."
        : "Aucune boucle n'a pu être calculée (voir le détail des candidats). Réessaie dans un instant : le serveur de routage public est parfois saturé.",
      debug: buildDebug({ gridRadiusKm, newCells, core, useConnectivity, driveCapMinutes, candidates: debugCandidates, selected: null })
    };
  }

  // --- 8) sélection : plafond voiture (déjà appliqué) + biais local ---
  const local = results.find((r) => r.isStart) || null;
  const localScore = local ? local.score : 0;

  const eligible = [];
  if (local) eligible.push(local);
  for (const r of results) {
    if (r.isStart) continue;
    // Biais local : tant que le départ depuis chez soi rapporte quelque chose, un départ en
    // voiture doit faire nettement mieux (pas juste « un peu mieux ») pour être envisagé.
    // Sans ce seuil, l'algorithme prenait la voiture pour +2 cases.
    const noLocalBaseline = !local || localScore <= 0;
    const required = localScore * DRIVE_GAIN_THRESHOLD;
    const qualifies = noLocalBaseline ? r.score > 0 : r.score >= required;

    if (qualifies) {
      eligible.push(r);
    } else if (r.debugEntry) {
      r.debugEntry.error = `écarté par le biais local : ${r.score.toFixed(1)} pts pour ${Math.round(2 * r.driveMinutes)} min de voiture, il en faudrait ${required.toFixed(1)} pour justifier le déplacement`;
    }
  }

  const best = eligible.reduce((acc, r) => (!acc || r.efficiency > acc.efficiency ? r : acc), null);

  if (!best || best.scored.gained17.size === 0) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      message: noBacktrack
        ? "Aucune boucle sans aller-retour ne gagne de nouveau squadratinho ici pour cette distance. Essaie une autre distance, un autre départ, ou décoche l'option."
        : "Aucune boucle ne gagne de nouveau squadratinho dans le temps imparti. Essaie d'augmenter le temps total ou le plafond de trajet voiture.",
      debug: buildDebug({ gridRadiusKm, newCells, core, useConnectivity, driveCapMinutes, candidates: debugCandidates, selected: null })
    };
  }

  // --- 9) réponse ---
  const runCoords = best.runRoute.geometry.coordinates;
  const gpx = buildGpx(runCoords, { name: "Boucle SquadGPX" });

  return {
    ok: true,
    mode: kmMode ? "distance" : "time",
    noBacktrack: !!noBacktrack,
    bestRatio: ctx.bestRatio,
    growthPerKm: best.scored.growth.growth / Math.max(best.runRoute.distanceKm, 0.1),
    retracedMeters: best.retracedMeters ?? 0,
    targetKm: kmMode ? targetKm : null,
    timeBudget: {
      // Mode km : le « total » est ce que le plan consomme réellement (voiture A/R + course).
      totalMinutes: kmMode ? 2 * best.driveMinutes + best.runMinutesActual : totalMinutes,
      driveToMinutes: best.driveMinutes,
      driveFromMinutes: best.driveMinutes,
      marginMinutes,
      runMinutesAvailable: best.runMinutesAvailable,
      // Durée à l'allure demandée, et non l'estimation piéton de Valhalla (qui suppose une
      // vitesse de marche et ignore l'allure de course de l'utilisateur).
      runMinutesActual: best.runMinutesActual,
      maxDriveMinutes: driveCapMinutes,
      overBudget: best.overBudget
    },
    runStart: {
      lat: best.runStart.lat,
      lon: best.runStart.lon,
      label: best.isStart ? "Position de départ (aucun trajet voiture)" : "Point de départ suggéré (conduite requise)"
    },
    driveRoute: best.driveRoute
      ? {
          geometry: best.driveRoute.geometry,
          distanceKm: best.driveRoute.distanceKm,
          durationMinutes: best.driveRoute.durationMinutes
        }
      : null,
    runRoute: {
      geometry: best.runRoute.geometry,
      distanceKm: best.runRoute.distanceKm,
      durationMinutes: best.runRoute.durationMinutes
    },
    newSquaresCount: best.scored.gained17.size,
    newSquaresZ14Count: best.scored.gained14.size,
    yardinho: {
      growth: best.scored.growth.growth,
      newConnected: best.scored.growth.newConnected,
      absorbedOwned: best.scored.growth.absorbedOwned,
      isolatedNew: best.scored.isolatedCount,
      coreSize: core.size,
      connectivityUsed: useConnectivity
    },
    squaresPreview: buildSquaresPreview(best, owned17),
    gpx,
    debug: buildDebug({
      gridRadiusKm,
      newCells,
      core,
      useConnectivity,
      driveCapMinutes,
      candidates: debugCandidates,
      selected: { lon: best.runStart.lon, lat: best.runStart.lat }
    })
  };
}

// =====================================================================================
// Sorties annexes
// =====================================================================================

function buildDebug({ gridRadiusKm, newCells, core, useConnectivity, driveCapMinutes, candidates, selected }) {
  return {
    carSearchRadiusKm: gridRadiusKm,
    newCellsTotal: newCells.length,
    yardinhoCoreSize: core.size,
    connectivityUsed: useConnectivity,
    maxDriveMinutes: driveCapMinutes,
    driveGainThreshold: DRIVE_GAIN_THRESHOLD,
    candidates,
    selected
  };
}

// Aperçu carte. Les cases possédées sont limitées à l'emprise de la boucle (+ marge) : sans
// ça, sur un rayon de 14 km, on renvoyait des dizaines de milliers de polygones au navigateur.
function buildSquaresPreview(best, owned17) {
  const coords = best.runRoute.geometry.coordinates;
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const latMargin = PREVIEW_MARGIN_KM / 111;
  const lonMargin = latMargin / Math.max(0.2, Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180));
  minLon -= lonMargin; maxLon += lonMargin;
  minLat -= latMargin; maxLat += latMargin;

  // Filtrage en coordonnées de tuiles : owned17 peut contenir >100 000 clés, il ne faut pas
  // construire un polygone pour chacune juste pour la rejeter ensuite.
  const nw = lonLatToTileXY(minLon, maxLat, 17);
  const se = lonLatToTileXY(maxLon, minLat, 17);

  const connected = best.scored.growth.connectedKeys;

  const toFeature = (key, category) => ({
    type: "Feature",
    properties: { category, zoom: 17 },
    geometry: { type: "Polygon", coordinates: [keyToSquareRing(key, 17)] }
  });

  const newFeatures = [...best.scored.gained17].map((key) =>
    toFeature(key, connected.has(key) ? "new-connected" : "new-isolated")
  );

  const ownedFeatures = [];
  for (const key of owned17) {
    const dash = key.indexOf("-");
    const x = Number(key.slice(0, dash));
    if (x < nw.x || x > se.x) continue;
    const y = Number(key.slice(dash + 1));
    if (y < nw.y || y > se.y) continue;
    ownedFeatures.push(toFeature(key, "owned"));
  }

  return {
    new: { type: "FeatureCollection", features: newFeatures },
    owned: { type: "FeatureCollection", features: ownedFeatures }
  };
}
