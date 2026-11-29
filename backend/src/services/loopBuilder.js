// =====================================================================================
// loopBuilder.js — Construction d'une boucle qui maximise la valeur des cases traversées
// sous contrainte de distance. Variante « orienteering problem » : NP-difficile, on
// applique donc une heuristique en trois temps, entièrement HORS RÉSEAU (aucun appel de
// routage ici — le planner ne dépense un appel Valhalla qu'une fois la boucle stabilisée).
//
//   1. INSERTION GLOUTONNE PAR RATIO  — à chaque tour, on cherche (ancre, position
//      d'insertion) qui maximise « valeur gagnée / mètres ajoutés ». C'est ce qui remplace
//      l'ancien plus-proche-voisin : celui-ci s'arrêtait dès que les cases proches étaient
//      épuisées et laissait 60 % du budget inutilisé, ce qui faisait perdre le départ local
//      face à un départ lointain.
//   2. 2-OPT + OR-OPT  — raccourcit le tour à valeur constante, ce qui LIBÈRE du budget.
//   3. ON REBOUCLE  — le budget libéré est réinvesti par une nouvelle passe d'insertion.
//
// La valeur d'une case vient de `cellWeights` (Map clé z17 -> poids), fourni par le planner :
// une case collée à la frontière du yardinho vaut ~1, une case orpheline très loin ~0.18.
// Les cases traversées « gratuitement » entre deux ancres comptent aussi : c'est pour ça
// qu'on évalue la couverture par échantillonnage du tracé et non par simple liste d'ancres.
// =====================================================================================

import { distanceMeters, collectSegmentKeys } from "../lib/geo.js";

// Au-delà de ce nombre de nœuds on ne teste plus toutes les positions d'insertion mais
// seulement les arêtes les plus proches : le coût passe de O(n) à O(1) par ancre sans
// perte de qualité notable (une ancre a rarement intérêt à s'insérer à l'autre bout).
const MAX_FULL_SCAN_NODES = 12;
const NEAREST_EDGES = 6;

// Plancher sur le dénominateur du ratio : sans lui, une ancre quasi sur le tracé actuel
// (delta ~0 m) obtient un ratio infini et monopolise toutes les insertions.
const MIN_DELTA_METERS = 40;

// Rentabilité minimale d'une insertion : en dessous, on préfère rendre une boucle plus
// courte que le budget. Sans ce plancher, la phase de remplissage acceptait n'importe quel
// gain > 0 et allait chercher une case résiduelle à 500 m de détour — c'est ce qui produisait
// les aller-retours dans des secteurs déjà parcourus. Exprimé en mètres RÉELS (détour
// compris), et calé juste au-dessus du seuil de coupe de trackCleanup : inutile d'insérer un
// nœud que le nettoyage post-routage retirerait aussitôt.
const MIN_VALUE_PER_METER = 0.002;
const MIN_NODES_BEFORE_FLOOR = 3;

const OPT_ROUNDS = 2;

// -------------------------------------------------------------------------------------
// Helpers purs
// -------------------------------------------------------------------------------------

export function tourStraightMeters(start, nodes) {
  if (!nodes.length) return 0;
  let total = 0;
  let prev = start;
  for (const node of nodes) {
    total += distanceMeters(prev, node);
    prev = node;
  }
  return total + distanceMeters(prev, start);
}

// Clés z17 traversées par la version « lignes droites » du tour. Approximation volontaire :
// elle sert à guider l'heuristique, le décompte final se fait sur la géométrie routée.
export function tourCoveredKeys(start, nodes) {
  const covered = new Set();
  if (!nodes.length) {
    collectSegmentKeys(start, start, covered);
    return covered;
  }
  let prev = start;
  for (const node of nodes) {
    collectSegmentKeys(prev, node, covered);
    prev = node;
  }
  collectSegmentKeys(prev, start, covered);
  return covered;
}

export function weightedValue(coveredKeys, cellWeights) {
  let total = 0;
  for (const key of coveredKeys) {
    const w = cellWeights.get(key);
    if (w) total += w;
  }
  return total;
}

function insertionPositions(start, nodes, node) {
  const n = nodes.length;
  if (n <= MAX_FULL_SCAN_NODES) {
    return Array.from({ length: n + 1 }, (_, i) => i);
  }
  const scored = [];
  for (let pos = 0; pos <= n; pos++) {
    const prev = pos === 0 ? start : nodes[pos - 1];
    const next = pos === n ? start : nodes[pos];
    const mid = { lon: (prev.lon + next.lon) / 2, lat: (prev.lat + next.lat) / 2 };
    scored.push({ pos, d: distanceMeters(mid, node) });
  }
  scored.sort((a, b) => a.d - b.d);
  return scored.slice(0, NEAREST_EDGES).map((s) => s.pos);
}

// -------------------------------------------------------------------------------------
// Étape 1 : insertion gloutonne par ratio valeur/mètre
// -------------------------------------------------------------------------------------
function greedyFill(state, { anchors, cellWeights, budgetMeters, detourFactor, maxNodes }) {
  const scratch = new Set();

  while (state.nodes.length < maxNodes) {
    let best = null;

    for (let ai = 0; ai < anchors.length; ai++) {
      if (state.used.has(ai)) continue;
      const node = anchors[ai];

      for (const pos of insertionPositions(state.start, state.nodes, node)) {
        const prev = pos === 0 ? state.start : state.nodes[pos - 1];
        const next = pos === state.nodes.length ? state.start : state.nodes[pos];
        const delta =
          distanceMeters(prev, node) + distanceMeters(node, next) - distanceMeters(prev, next);
        if ((state.straightMeters + delta) * detourFactor > budgetMeters) continue;

        scratch.clear();
        collectSegmentKeys(prev, node, scratch);
        collectSegmentKeys(node, next, scratch);
        let gain = 0;
        for (const key of scratch) {
          if (state.covered.has(key)) continue;
          const w = cellWeights.get(key);
          if (w) gain += w;
        }
        if (gain <= 0) continue;

        const ratio = gain / Math.max(delta, MIN_DELTA_METERS);
        // Plancher de rentabilité, uniquement une fois la boucle formée : les tout premiers
        // nœuds paient l'aller-retour complet depuis le départ (le tour est encore dégénéré)
        // et seraient tous rejetés, alors que ce sont eux qui donnent sa forme à la boucle.
        // `delta` est à vol d'oiseau, d'où la division par detourFactor pour comparer des
        // mètres réels (même seuil que la coupe des aller-retours dans trackCleanup).
        if (state.nodes.length >= MIN_NODES_BEFORE_FLOOR && ratio / detourFactor < MIN_VALUE_PER_METER) {
          continue;
        }
        if (!best || ratio > best.ratio) best = { ai, pos, node, delta, ratio };
      }
    }

    if (!best) break;
    state.nodes.splice(best.pos, 0, best.node);
    state.used.add(best.ai);
    state.straightMeters += best.delta;
    // Recalcul complet : l'insertion supprime l'arête prev→next, dont la couverture propre
    // n'est plus acquise. Le tour est court (< 40 nœuds), le recalcul est négligeable.
    state.covered = tourCoveredKeys(state.start, state.nodes);
  }
}

// -------------------------------------------------------------------------------------
// Étape 2 : raccourcissement à valeur ~constante (2-opt puis or-opt)
// -------------------------------------------------------------------------------------
function twoOpt(start, nodes) {
  if (nodes.length < 3) return nodes;
  let best = nodes.slice();
  let bestLen = tourStraightMeters(start, best);
  let improved = true;

  while (improved) {
    improved = false;
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const candidate = best
          .slice(0, i)
          .concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        const len = tourStraightMeters(start, candidate);
        if (len < bestLen - 1) {
          best = candidate;
          bestLen = len;
          improved = true;
        }
      }
    }
  }
  return best;
}

// Or-opt : déplace un nœud isolé ailleurs dans le tour. Rattrape les cas que le 2-opt ne
// voit pas (un détour ponctuel mal placé au milieu d'une portion par ailleurs bien ordonnée).
function orOpt(start, nodes) {
  if (nodes.length < 4) return nodes;
  let best = nodes.slice();
  let bestLen = tourStraightMeters(start, best);
  let improved = true;

  while (improved) {
    improved = false;
    for (let i = 0; i < best.length; i++) {
      const without = best.slice(0, i).concat(best.slice(i + 1));
      for (let pos = 0; pos <= without.length; pos++) {
        if (pos === i) continue;
        const candidate = without.slice(0, pos).concat([best[i]], without.slice(pos));
        const len = tourStraightMeters(start, candidate);
        if (len < bestLen - 1) {
          best = candidate;
          bestLen = len;
          improved = true;
        }
      }
    }
  }
  return best;
}

// -------------------------------------------------------------------------------------
// Point d'entrée
// -------------------------------------------------------------------------------------
//
// start        : { lon, lat } point de départ/arrivée de la boucle
// anchors      : [{ key, lon, lat, weight }] points d'intérêt candidats (cf. planner)
// cellWeights  : Map clé z17 -> poids (toutes les cases neuves de la zone, pas que les ancres)
// budgetMeters : distance de course maximale, DÉTOUR COMPRIS
// detourFactor : ratio distance réelle / distance à vol d'oiseau, recalibré par le planner
//                après le premier routage réel (c'est la clé pour remplir le budget)
// maxNodes     : nombre max de waypoints (contrainte du moteur de routage)
export function buildLoop({ start, anchors, cellWeights, budgetMeters, detourFactor = 1.4, maxNodes = 18 }) {
  const state = {
    start,
    nodes: [],
    used: new Set(),
    straightMeters: 0,
    covered: tourCoveredKeys(start, [])
  };

  const params = { anchors, cellWeights, budgetMeters, detourFactor, maxNodes };
  greedyFill(state, params);

  for (let round = 0; round < OPT_ROUNDS; round++) {
    if (state.nodes.length < 3) break;
    const optimized = orOpt(start, twoOpt(start, state.nodes));
    const optimizedLen = tourStraightMeters(start, optimized);
    if (optimizedLen >= state.straightMeters - 1) break; // rien de gagné, inutile de reboucler

    state.nodes = optimized;
    state.straightMeters = optimizedLen;
    state.covered = tourCoveredKeys(start, state.nodes);
    greedyFill(state, params); // réinvestit le budget libéré par l'optimisation
  }

  return {
    nodes: state.nodes,
    straightMeters: state.straightMeters,
    estimatedMeters: state.straightMeters * detourFactor,
    coveredKeys: state.covered,
    estimatedValue: weightedValue(state.covered, cellWeights)
  };
}

// Retire les `dropCount` nœuds dont la suppression coûte le moins de valeur par mètre
// économisé. Utilisé quand le routage réel révèle une boucle plus longue que le budget.
export function trimNodes({ start, nodes, cellWeights, dropCount }) {
  let out = nodes.slice();

  for (let i = 0; i < dropCount && out.length > 0; i++) {
    const baseValue = weightedValue(tourCoveredKeys(start, out), cellWeights);
    const baseLen = tourStraightMeters(start, out);

    let worst = null;
    for (let j = 0; j < out.length; j++) {
      const candidate = out.slice(0, j).concat(out.slice(j + 1));
      const lostValue = baseValue - weightedValue(tourCoveredKeys(start, candidate), cellWeights);
      const savedMeters = baseLen - tourStraightMeters(start, candidate);
      const cost = lostValue / Math.max(savedMeters, MIN_DELTA_METERS);
      if (!worst || cost < worst.cost) worst = { j, cost };
    }
    if (!worst) break;
    out = out.slice(0, worst.j).concat(out.slice(worst.j + 1));
  }

  return out;
}
