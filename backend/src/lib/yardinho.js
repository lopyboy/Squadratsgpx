// =====================================================================================
// yardinho.js — Définition et calcul du yardinho (grille squadratinho z17).
//
// DÉFINITION (celle de Squadrats)
// -------------------------------
// Le yardinho est le plus grand ensemble CONNEXE de squadratinhos dont CHAQUE case touche
// ses quatre voisins (nord, est, sud, ouest) possédés. Autrement dit :
//   - une case est « intérieure » si elle est possédée ET que ses 4 voisines le sont aussi ;
//   - le yardinho est la plus grande composante 4-connexe de cases intérieures.
// Conséquence : une rangée d'une case de large ne rapporte rien à elle seule ; ce qui compte
// c'est d'épaissir/compléter la zone pour que les cases du bord deviennent intérieures.
//
// Ce module donne au planner de quoi (a) retrouver le yardinho de l'utilisateur, (b) mesurer
// *exactement* de combien une boucle l'agrandit, et (c) estimer, case neuve par case, son
// « potentiel » (combien de cases du bord elle aide à rendre intérieures).
//
// Toutes les fonctions travaillent sur des Set de clés "x-y" (mêmes clés que
// squadratsGrid.js / rasterizeFeatureIntoSet), au zoom 17.
// =====================================================================================

import { lonLatToTileXY } from "./squadratsGrid.js";

export const CELL_ZOOM = 17;

// Sous ce nombre de cases, la "composante connexe" trouvée n'est pas un vrai yardinho
// (compte neuf, ou utilisateur en déplacement loin de sa zone habituelle) : dans ce cas le
// planner désactive la pondération de connexité et retombe sur "maximiser le nombre brut".
export const MIN_MEANINGFUL_CORE_SIZE = 12;

export function splitKey(key) {
  const dash = key.indexOf("-");
  return [Number(key.slice(0, dash)), Number(key.slice(dash + 1))];
}

export function neighborKeys(key) {
  const dash = key.indexOf("-");
  const x = Number(key.slice(0, dash));
  const y = Number(key.slice(dash + 1));
  return [`${x + 1}-${y}`, `${x - 1}-${y}`, `${x}-${y + 1}`, `${x}-${y - 1}`];
}

// Cases intérieures (possédées + 4 voisines possédées), mémorisées par Set : le calcul est
// O(N) et le planner l'appelle des dizaines de fois sur la même grille.
const interiorCache = new WeakMap();

export function interiorSet(ownedSet) {
  let cached = interiorCache.get(ownedSet);
  if (cached && cached.size === ownedSet.size) return cached.set;
  const set = new Set();
  for (const key of ownedSet) {
    if (neighborKeys(key).every((n) => ownedSet.has(n))) set.add(key);
  }
  interiorCache.set(ownedSet, { size: ownedSet.size, set });
  return set;
}

// Case intérieure la plus proche d'un point, en distance de grille.
function nearestKey(keys, anchor) {
  const { x: ax, y: ay } = lonLatToTileXY(anchor.lon, anchor.lat, CELL_ZOOM);
  let best = null;
  let bestD = Infinity;
  for (const key of keys) {
    const dash = key.indexOf("-");
    const dx = Number(key.slice(0, dash)) - ax;
    const dy = Number(key.slice(dash + 1)) - ay;
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = key;
    }
  }
  return best;
}

// -------------------------------------------------------------------------------------
// Yardinho « de l'utilisateur » : la composante connexe de cases intérieures qui contient
// la case intérieure la plus proche de son départ. Ancré sur la position de l'utilisateur
// (et non sur la couche `yardinho` de l'API) : c'est la zone que la course peut prolonger.
//
// ownedSet est borné par le rayon de téléchargement, donc la composante est tronquée aux
// bords de la zone : sans effet sur le scoring (on compare des deltas locaux).
// -------------------------------------------------------------------------------------
export function buildYardinhoCore(ownedSet, anchor) {
  const interior = interiorSet(ownedSet);
  if (!interior.size) return new Set();
  const seed = nearestKey(interior, anchor);
  if (!seed) return new Set();

  const core = new Set([seed]);
  const stack = [seed];
  while (stack.length) {
    const key = stack.pop();
    for (const n of neighborKeys(key)) {
      if (core.has(n) || !interior.has(n)) continue;
      core.add(n);
      stack.push(n);
    }
  }
  return core;
}

// -------------------------------------------------------------------------------------
// Potentiel d'une case NON possédée : combien elle aide à compléter des cases du bord du
// yardinho. Une case du bord (possédée, non intérieure, collée au yardinho) à laquelle il
// manque m voisines devient intérieure quand on capture ses m voisines : chaque voisine
// manquante reçoit donc 1/m. Une case « trou » (4 voisines possédées) vaut en plus +1, car
// elle devient elle-même intérieure.
// -------------------------------------------------------------------------------------
//
// Deuxième couche (par défaut) : une case collée à une case du premier cercle vaut aussi un
// peu, car une fois ce cercle capturé elle aide à rendre intérieures les cases qu'on vient de
// gagner. Sans elle, l'heuristique ne voit jamais l'intérêt d'épaissir la bande sur 2 cases.
// -------------------------------------------------------------------------------------
// Composantes connexes des cases intérieures (le yardinho d'un côté, et de l'autre toutes les
// « poches » de cases à toi qui n'y sont pas rattachées : les orange clair de la carte).
// Mémorisées par Set possédé.
// -------------------------------------------------------------------------------------
const componentCache = new WeakMap();

function interiorComponents(ownedSet) {
  const cached = componentCache.get(ownedSet);
  if (cached && cached.size === ownedSet.size) return cached.value;
  const interior = interiorSet(ownedSet);
  const id = new Map();
  const sizes = [];
  for (const start of interior) {
    if (id.has(start)) continue;
    const n = sizes.length;
    let count = 0;
    const stack = [start];
    id.set(start, n);
    while (stack.length) {
      const key = stack.pop();
      count += 1;
      for (const nb of neighborKeys(key)) {
        if (interior.has(nb) && !id.has(nb)) {
          id.set(nb, n);
          stack.push(nb);
        }
      }
    }
    sizes.push(count);
  }
  const value = { id, sizes };
  componentCache.set(ownedSet, { size: ownedSet.size, value });
  return value;
}

// Croissance exacte et LOCALE du yardinho si on ajoute `add` (1 à 3 cases) : cases devenues
// intérieures + poches déjà intérieures qu'elles raccordent au yardinho (absorption).
function localGrowth(ownedSet, interior, comps, coreId, add) {
  const addSet = new Set(add);
  const isOwned = (k) => ownedSet.has(k) || addSet.has(k);
  const affected = new Set(addSet);
  for (const k of addSet) for (const n of neighborKeys(k)) affected.add(n);
  const created = new Set();
  for (const k of affected) {
    if (interior.has(k) || !isOwned(k)) continue;
    if (neighborKeys(k).every(isOwned)) created.add(k);
  }
  if (!created.size) return 0;

  const parent = new Map();
  const find = (a) => {
    if (!parent.has(a)) parent.set(a, a);
    let r = a;
    while (parent.get(r) !== r) r = parent.get(r);
    parent.set(a, r);
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const k of created) {
    find(`n:${k}`);
    for (const n of neighborKeys(k)) {
      if (created.has(n)) union(`n:${k}`, `n:${n}`);
      else if (interior.has(n)) union(`n:${k}`, `c:${comps.id.get(n)}`);
    }
  }
  const coreRoot = find(`c:${coreId}`);
  let growth = 0;
  const seenComps = new Set();
  for (const k of created) {
    if (find(`n:${k}`) === coreRoot) growth += 1;
    for (const n of neighborKeys(k)) {
      if (!interior.has(n)) continue;
      const c = comps.id.get(n);
      if (c !== coreId && !seenComps.has(c) && find(`c:${c}`) === coreRoot) {
        seenComps.add(c);
        growth += comps.sizes[c];
      }
    }
  }
  return growth;
}

const NEIGHBORS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

// Potentiel « exact » de chaque case vierge collée à une case à toi : croissance du yardinho
// obtenue en la prenant seule, ou avec une voisine (une case seule ne rapporte parfois rien,
// il en faut deux pour combler un coin), divisée par le nombre de cases du groupe. Contrairement
// au potentiel du bord, il voit les poches orange clair : combler la case qui les sépare du
// yardinho les lui rattache d'un coup.
function computeBridgePotential(ownedSet, core) {
  const potential = new Map();
  if (!core.size) return potential;
  const interior = interiorSet(ownedSet);
  const comps = interiorComponents(ownedSet);
  const coreId = comps.id.get(core.values().next().value);
  if (coreId === undefined) return potential;

  const near = new Set();
  for (const key of ownedSet) {
    const [x, y] = splitKey(key);
    for (const [dx, dy] of NEIGHBORS8) {
      const k = `${x + dx}-${y + dy}`;
      if (!ownedSet.has(k)) near.add(k);
    }
  }
  const bump = (k, v) => {
    if (v > (potential.get(k) || 0)) potential.set(k, v);
  };
  for (const u of near) {
    const g1 = localGrowth(ownedSet, interior, comps, coreId, [u]);
    if (g1 > 0) bump(u, g1);
    const [x, y] = splitKey(u);
    for (const [dx, dy] of NEIGHBORS8) {
      const v = `${x + dx}-${y + dy}`;
      if (ownedSet.has(v) || !near.has(v) || v < u) continue;
      const g2 = localGrowth(ownedSet, interior, comps, coreId, [u, v]);
      if (g2 > g1) {
        bump(u, g2 / 2);
        bump(v, g2 / 2);
      }
      // trois cases alignées ou en coude : c'est ce qu'il faut pour franchir un trou d'une case
      // de large entre le yardinho et une poche (la case centrale devient intérieure).
      const [vx, vy] = splitKey(v);
      for (const [ex, ey] of NEIGHBORS8) {
        const w = `${vx + ex}-${vy + ey}`;
        if (w === u || ownedSet.has(w) || !near.has(w)) continue;
        const g3 = localGrowth(ownedSet, interior, comps, coreId, [u, v, w]);
        if (g3 > g2 && g3 > g1) {
          bump(u, g3 / 3);
          bump(v, g3 / 3);
          bump(w, g3 / 3);
        }
      }
    }
  }
  return potential;
}

const SECOND_LAYER_DISCOUNT = 0.5;

export function computeCellPotential(ownedSet, core, { secondLayer = true } = {}) {
  const interior = interiorSet(ownedSet);
  const potential = new Map();
  if (!core.size) return potential;

  const rim = new Set();
  for (const key of core) {
    for (const n of neighborKeys(key)) {
      if (ownedSet.has(n) && !interior.has(n)) rim.add(n);
    }
  }
  for (const r of rim) {
    const missing = neighborKeys(r).filter((n) => !ownedSet.has(n));
    if (!missing.length) continue;
    const credit = 1 / missing.length;
    for (const m of missing) potential.set(m, (potential.get(m) || 0) + credit);
  }
  for (const m of potential.keys()) {
    if (neighborKeys(m).every((n) => ownedSet.has(n))) potential.set(m, potential.get(m) + 1);
  }
  for (const [k, v] of computeBridgePotential(ownedSet, core)) {
    if (v > (potential.get(k) || 0)) potential.set(k, v);
  }
  if (secondLayer) {
    const extra = new Map();
    for (const first of potential.keys()) {
      const around = neighborKeys(first).filter((n) => !ownedSet.has(n));
      const credit = SECOND_LAYER_DISCOUNT / Math.max(1, around.length);
      for (const u of around) extra.set(u, (extra.get(u) || 0) + credit);
    }
    for (const [u, v] of extra) potential.set(u, (potential.get(u) || 0) + v);
  }
  return potential;
}

// -------------------------------------------------------------------------------------
// Profondeur de frontière : BFS depuis les cases à potentiel (celles qui font avancer le
// yardinho tout de suite), à travers les cases NON possédées.
//   depth = 1 -> la capturer fait avancer le yardinho
//   depth = n -> il faut traverser n cases vierges pour atteindre la frontière
// -------------------------------------------------------------------------------------
export function computeFrontierDepth(ownedSet, core, { inArea, maxDepth = 40 }) {
  const depth = new Map();
  if (!core.size) return depth;

  let frontier = [];
  for (const key of computeCellPotential(ownedSet, core, { secondLayer: false }).keys()) {
    if (!inArea(key)) continue;
    depth.set(key, 1);
    frontier.push(key);
  }

  let d = 1;
  while (frontier.length && d < maxDepth) {
    const next = [];
    for (const key of frontier) {
      for (const n of neighborKeys(key)) {
        if (ownedSet.has(n) || depth.has(n) || !inArea(n)) continue;
        depth.set(n, d + 1);
        next.push(n);
      }
    }
    frontier = next;
    d += 1;
  }
  return depth;
}

// -------------------------------------------------------------------------------------
// Croissance EXACTE du yardinho si la boucle capture `gainedKeys`.
//
// 1. cases devenues intérieures : parmi les cases gagnées et leurs voisines, celles qui sont
//    possédées avec leurs 4 voisines possédées (après gain) et ne l'étaient pas avant ;
// 2. on propage depuis celles qui touchent le yardinho, à travers (cases intérieures
//    d'avant ∪ nouvelles), hors du yardinho.
//
//   newConnected  : nouvelles cases intérieures rattachées au yardinho
//   absorbedOwned : cases intérieures déjà là mais orphelines, raccrochées au passage
//   growth        : newConnected + absorbedOwned (= taille gagnée par le yardinho)
//   connectedKeys : cases GAGNÉES qui y contribuent (intérieures ou voisines d'une case
//                   rattachée) — sert à colorier la carte et à isoler les cases « inutiles ».
//
// Coût proportionnel à la zone gagnée, pas à celle du yardinho.
// -------------------------------------------------------------------------------------
export function computeYardinhoGrowth(ownedSet, core, gainedKeys) {
  if (!core.size || !gainedKeys.size) {
    return { growth: 0, newConnected: 0, absorbedOwned: 0, connectedKeys: new Set() };
  }
  const interior = interiorSet(ownedSet);
  const isOwned = (k) => ownedSet.has(k) || gainedKeys.has(k);

  const candidates = new Set();
  for (const key of gainedKeys) {
    candidates.add(key);
    for (const n of neighborKeys(key)) candidates.add(n);
  }
  const created = new Set();
  for (const key of candidates) {
    if (interior.has(key) || !isOwned(key)) continue;
    if (neighborKeys(key).every(isOwned)) created.add(key);
  }

  const visited = new Set();
  const stack = [];
  for (const key of created) {
    if (neighborKeys(key).some((n) => core.has(n))) {
      visited.add(key);
      stack.push(key);
    }
  }

  let newConnected = 0;
  let absorbedOwned = 0;
  while (stack.length) {
    const key = stack.pop();
    if (interior.has(key)) absorbedOwned += 1;
    else newConnected += 1;
    for (const n of neighborKeys(key)) {
      if (visited.has(n) || core.has(n)) continue;
      if (!interior.has(n) && !created.has(n)) continue;
      visited.add(n);
      stack.push(n);
    }
  }

  const connectedKeys = new Set();
  for (const key of gainedKeys) {
    if (visited.has(key) || neighborKeys(key).some((n) => visited.has(n))) connectedKeys.add(key);
  }

  return { growth: newConnected + absorbedOwned, newConnected, absorbedOwned, connectedKeys };
}

// Poids d'attractivité d'une case neuve en fonction de sa profondeur de frontière.
// Décroissance douce : une case à 10 cases de la frontière vaut encore ~0.5, une case sans
// chemin de connexion connu (hors portée du BFS) tombe au plancher `isolatedWeight`.
export function connectivityWeight(depth, { decay = 0.12, isolatedWeight = 0.18 } = {}) {
  if (!Number.isFinite(depth)) return isolatedWeight;
  return Math.max(isolatedWeight, 1 / (1 + decay * (depth - 1)));
}
