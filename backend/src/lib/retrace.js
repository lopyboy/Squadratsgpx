// =====================================================================================
// retrace.js — Mesure des aller-retours : combien de mètres du tracé repassent par des rues
// déjà parcourues plus tôt dans la même course.
//
// On ré-échantillonne le tracé tous les ~10 m, on le range sur une grille de ~14 m, et un
// point est « repassé » si une autre partie du tracé, parcourue au moins 200 m de course plus
// tôt, est passée dans les cases voisines. Seuls comptent les passages repassés sur au moins
// 50 m d'affilée (un simple croisement de rues n'est pas un aller-retour), et on ignore les
// ~120 m au départ et à l'arrivée (on part et on rentre forcément par la même rue).
// =====================================================================================

import { haversineMeters } from "./geo.js";

const SAMPLE_M = 10;
const GRID_M = 14;
const MIN_GAP_M = 200;
const MIN_RUN_M = 50;
const SKIP_ENDS_M = 120;

function resample(coords) {
  const pts = [];
  let cum = 0;
  if (!coords.length) return pts;
  pts.push({ lon: coords[0][0], lat: coords[0][1], d: 0 });
  let carry = 0;
  for (let i = 1; i < coords.length; i++) {
    const [lon1, lat1] = coords[i - 1];
    const [lon2, lat2] = coords[i];
    const len = haversineMeters([lon1, lat1], [lon2, lat2]);
    if (len === 0) continue;
    let pos = SAMPLE_M - carry;
    while (pos <= len) {
      const t = pos / len;
      pts.push({ lon: lon1 + (lon2 - lon1) * t, lat: lat1 + (lat2 - lat1) * t, d: cum + pos });
      pos += SAMPLE_M;
    }
    carry = len - (pos - SAMPLE_M);
    cum += len;
  }
  return pts;
}

export function analyzeRetrace(coords) {
  const pts = resample(coords);
  const total = pts.length ? pts[pts.length - 1].d : 0;
  if (pts.length < 3) return { retracedMeters: 0, totalMeters: total, ratio: 0, points: [] };

  const lat0 = pts[0].lat;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110574;
  const cellOf = (p) => [Math.floor((p.lon * kx) / GRID_M), Math.floor((p.lat * ky) / GRID_M)];

  const visits = new Map();
  const flags = new Array(pts.length).fill(false);

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const [cx, cy] = cellOf(p);
    const inBody = p.d > SKIP_ENDS_M && p.d < total - SKIP_ENDS_M;
    if (inBody) {
      outer: for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = visits.get(`${cx + dx}:${cy + dy}`);
          if (!list) continue;
          for (const d of list) {
            if (p.d - d > MIN_GAP_M) { flags[i] = true; break outer; }
          }
        }
      }
    }
    const k = `${cx}:${cy}`;
    if (!visits.has(k)) visits.set(k, []);
    visits.get(k).push(p.d);
  }

  // on ne garde que les séquences d'au moins MIN_RUN_M
  let retraced = 0;
  const points = [];
  let runStart = -1;
  const flush = (end) => {
    if (runStart < 0) return;
    const len = pts[end].d - pts[runStart].d + SAMPLE_M;
    if (len >= MIN_RUN_M) {
      retraced += len;
      for (let k = runStart; k <= end; k++) points.push([pts[k].lon, pts[k].lat]);
    }
    runStart = -1;
  };
  for (let i = 0; i < pts.length; i++) {
    if (flags[i]) { if (runStart < 0) runStart = i; }
    else flush(i - 1);
  }
  flush(pts.length - 1);

  return { retracedMeters: retraced, totalMeters: total, ratio: total ? retraced / total : 0, points };
}

// Une boucle est « sans aller-retour » si elle repasse par moins de 4 % de rues (120 m mini toléré).
export function isClean(analysis) {
  return analysis.retracedMeters <= Math.max(120, 0.04 * analysis.totalMeters);
}
