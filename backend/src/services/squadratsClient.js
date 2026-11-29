// squadratsClient.js — Récupère la grille Squadrats (cases possédées) d'un joueur sur une
// zone donnée, en réutilisant computeTileRange + fetchAndRasterizeTile (port de background.js).
// Cache mémoire léger par (uid, tuile z12) pour éviter de re-télécharger les mêmes tuiles
// à quelques minutes d'intervalle pendant une session de planification.

import {
  computeTileRange,
  fetchAndRasterizeTile,
  fetchTimestamp,
  TARGET_LAYERS
} from "../lib/squadratsGrid.js";

const TILE_CACHE_TTL_MS = 5 * 60 * 1000;
const tileCache = new Map(); // key: `${uid}:${x}:${y}` -> { at, layers: {layerName: Set} }

export async function verifyUid(uid) {
  if (!uid) return { ok: false, error: "uid manquant" };
  try {
    const timestamp = await fetchTimestamp(uid);
    return { ok: true, timestamp };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function fetchGridForArea(uid, center, radiusKm) {
  const tiles = computeTileRange(center, radiusKm);
  const now = Date.now();

  const uncached = tiles.filter((t) => {
    const entry = tileCache.get(`${uid}:${t.x}:${t.y}`);
    return !entry || now - entry.at > TILE_CACHE_TTL_MS;
  });

  if (uncached.length) {
    const timestamp = await fetchTimestamp(uid); // uid invalide -> lève, géré par l'appelant
    await Promise.all(
      uncached.map(async (t) => {
        const layers = await fetchAndRasterizeTile(uid, timestamp, t.x, t.y);
        tileCache.set(`${uid}:${t.x}:${t.y}`, { at: now, layers });
      })
    );
  }

  const merged = {};
  TARGET_LAYERS.forEach((l) => (merged[l] = new Set()));
  for (const t of tiles) {
    const entry = tileCache.get(`${uid}:${t.x}:${t.y}`);
    if (!entry) continue;
    for (const layer of TARGET_LAYERS) {
      for (const key of entry.layers[layer]) merged[layer].add(key);
    }
  }
  return merged;
}
