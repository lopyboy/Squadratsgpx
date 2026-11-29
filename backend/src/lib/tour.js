// tour.js — Ordonnancement d'une tournée fermée (départ → tous les points → départ).
// Plus-proche-voisin puis 2-opt, sur distances à vol d'oiseau. Les tailles en jeu (quelques
// dizaines de points) rendent l'optimum exact inutile.

import { distanceMeters } from "./geo.js";
import { collectSegmentKeys } from "./geo.js";
import { lonLatToKey } from "./squadratsGrid.js";

export function tourLength(start, pts) {
  if (!pts.length) return 0;
  let total = distanceMeters(start, pts[0]);
  for (let i = 0; i < pts.length - 1; i++) total += distanceMeters(pts[i], pts[i + 1]);
  return total + distanceMeters(pts[pts.length - 1], start);
}

export function orderTour(start, points) {
  if (points.length < 2) return points.slice();
  // plus proche voisin
  const left = points.slice();
  const order = [];
  let cur = start;
  while (left.length) {
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = distanceMeters(cur, left[i]);
      if (d < bd) { bd = d; bi = i; }
    }
    cur = left.splice(bi, 1)[0];
    order.push(cur);
  }
  // 2-opt (tournée fermée, le départ reste fixe aux deux extrémités)
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 60) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const a = i === 0 ? start : order[i - 1];
        const b = order[i];
        const c = order[j];
        const d = j === order.length - 1 ? start : order[j + 1];
        const delta =
          distanceMeters(a, c) + distanceMeters(b, d) - distanceMeters(a, b) - distanceMeters(c, d);
        if (delta < -1) {
          const rev = order.slice(i, j + 1).reverse();
          order.splice(i, j - i + 1, ...rev);
          improved = true;
        }
      }
    }
  }
  return order;
}

// Réduit le nombre de waypoints : une case est inutile comme waypoint si le segment droit
// entre le dernier waypoint gardé et un waypoint plus loin la traverse déjà. Moins de points =
// moins d'appels au service de routage (qui plafonne à 10 points par requête).
export function thinWaypoints(start, ordered, keyOf) {
  const kept = [];
  let from = start;
  let idx = 0;
  while (idx < ordered.length) {
    let chosen = idx;
    for (let k = ordered.length - 1; k > idx; k--) {
      const seg = collectSegmentKeys(from, ordered[k], new Set(), { zoom: 17, stepMeters: 25 });
      let ok = true;
      for (let t = idx; t < k; t++) {
        if (!seg.has(keyOf(ordered[t]))) { ok = false; break; }
      }
      if (ok) { chosen = k; break; }
    }
    kept.push(ordered[chosen]);
    from = ordered[chosen];
    idx = chosen + 1;
  }
  return kept;
}

export const keyOfPoint = (p) => lonLatToKey(p.lon, p.lat, 17);
