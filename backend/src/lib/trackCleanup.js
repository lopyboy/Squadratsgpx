// =====================================================================================
// trackCleanup.js — Nettoyage de la géométrie routée : suppression des aller-retours
// (« spurs ») qui ne rapportent pas de case.
//
// POURQUOI CE MODULE EXISTE
// -------------------------
// Un waypoint tombe régulièrement dans une impasse (centroïde de case accroché par Valhalla
// à une rue en cul-de-sac, une allée de lotissement, une entrée de parking). Le moteur y
// va et en revient par le même chemin : la trace contient alors littéralement la même
// séquence de points à l'endroit puis à l'envers. Vu du coureur, c'est du temps de course
// pur perdu, souvent dans une case que la boucle traverse DÉJÀ ailleurs.
//
// Arbitrage produit : mieux vaut rendre une boucle plus courte que le budget demandé que de
// remplir ce budget avec des aller-retours inutiles. Le nettoyage se fait donc APRÈS le
// routage (c'est là seulement qu'on connaît la géométrie réelle) et il est conservateur :
//
//   - on ne coupe qu'entre deux passages par le MÊME point (à ~1 m près), ce qui garantit
//     que la trace reste continue et refermée une fois le morceau retiré ;
//   - on ne coupe que si la valeur PROPRE du morceau (les cases qu'il est seul à couvrir,
//     pondérées comme dans le planner) est faible au regard des mètres qu'il coûte ;
//   - on ne sacrifie jamais plus de MAX_LOST_VALUE de valeur d'un coup : ça évite de
//     confondre un aller-retour parasite avec un vrai lobe de la boucle, qui parcourt
//     beaucoup de mètres pour beaucoup de cases mais peut afficher un ratio comparable.
//
// La logique de couverture (pas d'échantillonnage, clés z17) est volontairement identique à
// geo.routeKeysForZoom : ce qui est compté ici doit correspondre exactement à ce que le
// planner comptera ensuite sur la trace nettoyée.
// =====================================================================================

import { haversineMeters } from "./geo.js";
import { lonLatToKey } from "./squadratsGrid.js";

// Rentabilité minimale d'un aller-retour, en valeur par mètre COURU.
//
// Calibrage : une case z17 mesure ~200 m sous nos latitudes, donc une antenne de L mètres
// ramène au mieux L/200 cases pour 2L mètres courus — soit 0.0025 au poids maximum, quelle
// que soit sa longueur. C'est le plafond structurel du genre. Le seuil est donc placé juste
// en dessous : on garde les antennes qui vont chercher des cases de frontière (poids ≳ 0.7)
// et on coupe tout le reste — cases lointaines à faible poids, et surtout les aller-retours
// qui ne rapportent rien du tout parce que la boucle traverse déjà ces cases ailleurs.
export const DEFAULT_MIN_SPUR_VALUE_PER_METER = 0.0018;

// En dessous, ce n'est pas un aller-retour mais du bruit de géométrie (rond-point, îlot
// central, réaccrochage du tracé) : le retirer ne ferait rien gagner.
const MIN_SPUR_METERS = 60;

// Garde-fous anti-faux-positif : un morceau qui pèse une case pleine, ou qui représente une
// grosse part de la boucle, n'est pas un « aller-retour parasite » mais un lobe du parcours.
const MAX_LOST_VALUE = 1.5;
const MAX_SPUR_FRACTION = 0.4;

const MAX_PASSES = 24;

// Tolérance de recollement : deux points à moins de ~1 m sont considérés comme le même
// passage. Valhalla renvoie ses shapes au 1e-6, un vrai demi-tour redonne des coordonnées
// strictement identiques — l'arrondi ne sert qu'à absorber les recollements de tronçons.
const SNAP_DECIMALS = 5;

const snap = ([lon, lat]) => `${lon.toFixed(SNAP_DECIMALS)},${lat.toFixed(SNAP_DECIMALS)}`;

export function trackLengthMeters(coordinates) {
  let total = 0;
  for (let i = 1; i < coordinates.length; i++) total += haversineMeters(coordinates[i - 1], coordinates[i]);
  return total;
}

// Clés z17 apportées par CHAQUE segment pris isolément : l'entrée t couvre le segment
// t-1 → t (extrémité t comprise). L'union de tout redonne geo.routeKeysForZoom.
function keysPerSegment(coordinates, zoom, stepMeters) {
  const out = [];
  for (let i = 0; i < coordinates.length; i++) {
    const set = new Set();
    const [lon, lat] = coordinates[i];
    set.add(lonLatToKey(lon, lat, zoom));
    if (i > 0) {
      const [lon1, lat1] = coordinates[i - 1];
      const steps = Math.ceil(haversineMeters([lon1, lat1], [lon, lat]) / stepMeters);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        set.add(lonLatToKey(lon1 + (lon - lon1) * t, lat1 + (lat - lat1) * t, zoom));
      }
    }
    out.push(set);
  }
  return out;
}

// Valeur que l'on perdrait en retirant les points ]from, to] : uniquement les cases dont
// TOUTES les occurrences sont dans ce morceau. Une case que la boucle traverse ailleurs ne
// coûte rien — c'est le cas exact de l'aller-retour dans une case déjà parcourue.
function uniqueLostValue(segments, totalCount, from, to, cellWeights) {
  const local = new Map();
  for (let t = from + 1; t <= to; t++) {
    for (const key of segments[t]) local.set(key, (local.get(key) ?? 0) + 1);
  }
  let value = 0;
  for (const [key, count] of local) {
    if (count !== totalCount.get(key)) continue;
    value += cellWeights.get(key) ?? 0;
  }
  return value;
}

function findWorstSpur(coordinates, { cellWeights, zoom, stepMeters, minValuePerMeter }) {
  const n = coordinates.length;
  if (n < 4) return null;

  const segments = keysPerSegment(coordinates, zoom, stepMeters);
  const totalCount = new Map();
  for (const set of segments) {
    for (const key of set) totalCount.set(key, (totalCount.get(key) ?? 0) + 1);
  }

  const cumul = new Array(n).fill(0);
  for (let i = 1; i < n; i++) cumul[i] = cumul[i - 1] + haversineMeters(coordinates[i - 1], coordinates[i]);
  const totalLength = cumul[n - 1];

  const passages = new Map();
  for (let i = 0; i < n; i++) {
    const key = snap(coordinates[i]);
    const list = passages.get(key);
    if (list) list.push(i);
    else passages.set(key, [i]);
  }

  let worst = null;
  for (const indices of passages.values()) {
    if (indices.length < 2) continue;
    for (let a = 0; a < indices.length - 1; a++) {
      for (let b = a + 1; b < indices.length; b++) {
        const from = indices[a];
        const to = indices[b];
        if (from === 0 && to === n - 1) continue; // c'est la boucle elle-même

        const length = cumul[to] - cumul[from];
        if (length < MIN_SPUR_METERS || length > totalLength * MAX_SPUR_FRACTION) continue;

        const value = uniqueLostValue(segments, totalCount, from, to, cellWeights);
        if (value > MAX_LOST_VALUE) continue;
        const ratio = value / length;
        if (ratio >= minValuePerMeter) continue;

        // Les morceaux totalement stériles (ratio 0) passent d'abord ; à ratio égal, on
        // retire le plus long. Chaque coupe est suivie d'un recalcul complet, donc partir
        // du pire évite de découper un morceau utile en croyant bien faire.
        if (!worst || ratio < worst.ratio || (ratio === worst.ratio && length > worst.length)) {
          worst = { from, to, length, value, ratio };
        }
      }
    }
  }
  return worst;
}

// coordinates : [[lon, lat], ...] tel que renvoyé par le routage
// cellWeights  : Map clé z17 -> poids (les cases neuves ; une clé absente vaut 0)
//
// Renvoie la géométrie nettoyée + le détail des morceaux retirés (exposé dans le debug).
export function pruneDeadEndSpurs(
  coordinates,
  {
    cellWeights = new Map(),
    zoom = 17,
    stepMeters = 40,
    minValuePerMeter = DEFAULT_MIN_SPUR_VALUE_PER_METER
  } = {}
) {
  let coords = coordinates;
  const spurs = [];
  let removedMeters = 0;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const spur = findWorstSpur(coords, { cellWeights, zoom, stepMeters, minValuePerMeter });
    if (!spur) break;
    spurs.push({ from: spur.from, to: spur.to, meters: spur.length, lostValue: spur.value });
    removedMeters += spur.length;
    coords = coords.slice(0, spur.from + 1).concat(coords.slice(spur.to + 1));
  }

  return { coordinates: coords, spurs, removedMeters };
}
