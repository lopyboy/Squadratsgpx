// =====================================================================================
// uber.js — Ubersquadratinho : le plus grand CARRÉ de squadratinhos (z17) tous possédés.
// (À ne pas confondre avec le yardinho, qui est la plus grande zone CONNEXE, de forme libre.)
//
// Pour passer de N×N à (N+1)×(N+1), il faut trouver un carré (N+1)×(N+1) dont il manque le
// moins de cases possible, puis aller courir sur ces cases manquantes. Tout est calculé par
// somme de préfixes 2D : O(largeur × hauteur), instantané même sur 300×300 cases.
// =====================================================================================

import { keyToCentroid } from "./squadratsGrid.js";

function gridDims({ minX, maxX, minY, maxY }) {
  return { w: maxX - minX + 1, h: maxY - minY + 1 };
}

// Tableau 0/1 des cases possédées dans les bornes (indexé ligne par ligne).
function ownedMatrix(owned, bounds) {
  const { w, h } = gridDims(bounds);
  const m = new Uint8Array(w * h);
  for (const key of owned) {
    const dash = key.indexOf("-");
    const x = Number(key.slice(0, dash));
    const y = Number(key.slice(dash + 1));
    if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
    m[(y - bounds.minY) * w + (x - bounds.minX)] = 1;
  }
  return { m, w, h };
}

// Plus grand carré entièrement possédé dans les bornes. Renvoie { size, x, y } (coin haut-gauche
// en coordonnées de tuile z17), ou { size: 0 } si aucune case possédée.
export function largestSquare(owned, bounds) {
  const { m, w, h } = ownedMatrix(owned, bounds);
  let prev = new Int32Array(w + 1);
  let cur = new Int32Array(w + 1);
  let best = { size: 0, x: 0, y: 0 };
  for (let j = 0; j < h; j++) {
    cur[0] = 0;
    for (let i = 0; i < w; i++) {
      if (m[j * w + i]) {
        const v = 1 + Math.min(prev[i], prev[i + 1], cur[i]);
        cur[i + 1] = v;
        if (v > best.size) best = { size: v, x: bounds.minX + i - v + 1, y: bounds.minY + j - v + 1 };
      } else {
        cur[i + 1] = 0;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return best;
}

// Cases manquantes d'une fenêtre carrée m×m dont le coin haut-gauche est (x, y).
export function missingInWindow(owned, x, y, m) {
  const out = [];
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const key = `${x + i}-${y + j}`;
      if (!owned.has(key)) out.push(key);
    }
  }
  return out;
}

// Fenêtres m×m (entièrement dans les bornes) classées par nombre de cases manquantes puis
// proximité du point de départ. Garde `limit` fenêtres qui ne se recouvrent pas trop : deux
// fenêtres décalées d'une case demandent presque les mêmes cases, inutile de proposer les deux.
export function findUberWindows(owned, bounds, m, { start, maxMissing, limit = 12 }) {
  const { m: mat, w, h } = ownedMatrix(owned, bounds);
  if (m > w || m > h) return [];

  // somme de préfixes 2D
  const W = w + 1;
  const pre = new Int32Array(W * (h + 1));
  for (let j = 0; j < h; j++) {
    let row = 0;
    for (let i = 0; i < w; i++) {
      row += mat[j * w + i];
      pre[(j + 1) * W + (i + 1)] = pre[j * W + (i + 1)] + row;
    }
  }

  const startX = start ? start.tileX : null;
  const startY = start ? start.tileY : null;
  const all = [];
  for (let j = 0; j + m <= h; j++) {
    for (let i = 0; i + m <= w; i++) {
      const owned_ =
        pre[(j + m) * W + (i + m)] - pre[j * W + (i + m)] - pre[(j + m) * W + i] + pre[j * W + i];
      const missing = m * m - owned_;
      if (missing > maxMissing) continue;
      const x = bounds.minX + i;
      const y = bounds.minY + j;
      const d = startX == null ? 0 : Math.hypot(x + m / 2 - startX, y + m / 2 - startY);
      all.push({ x, y, size: m, missing, dist: d });
    }
  }
  all.sort((a, b) => a.missing - b.missing || a.dist - b.dist);

  const picked = [];
  for (const cand of all) {
    if (picked.length >= limit) break;
    const tooClose = picked.some(
      (p) => Math.abs(p.x - cand.x) < m / 2 && Math.abs(p.y - cand.y) < m / 2
    );
    if (!tooClose) picked.push(cand);
  }
  return picked;
}

export function cellCentroid(key) {
  return keyToCentroid(key, 17);
}
