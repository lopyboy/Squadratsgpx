// =====================================================================================
// squadratsGrid.js — Port de la logique réseau/rastérisation de reference-extension/background.js,
// débarrassé de tout chrome.* (pas de storage/cookies : l'uid est passé explicitement en paramètre).
// =====================================================================================

import { decodeMvt, decodeGeometry, pointInRings } from "./mvtLite.js";
import { config } from "../config.js";

export const TILE_ZOOM = 12; // zoom des tuiles vectorielles (grille de livraison réseau)

// zoom réel de la grille Squadrats pour chaque couche (confirmé par squadratsPolylines.js)
export const LAYER_ZOOMS = {
  squadrats: 14,
  yard: 14,
  squadratinhos: 17,
  yardinho: 17
};
export const TARGET_LAYERS = Object.keys(LAYER_ZOOMS);

// ---------------------------------------------------------------------------
// Maths slippy-map (formules standard OSM, identiques à background.js)
// ---------------------------------------------------------------------------

export function lonLatToTileXY(lon, lat, zoom) {
  const n = Math.pow(2, zoom);
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return { x, y };
}

export function tileXToLon(x, zoom) {
  return (x / Math.pow(2, zoom)) * 360 - 180;
}

export function tileYToLat(y, zoom) {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, zoom);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function metersPerTile(zoom, lat) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}

export function computeTileRange(center, radiusKm) {
  const base = lonLatToTileXY(center.lon, center.lat, TILE_ZOOM);
  const span = metersPerTile(TILE_ZOOM, center.lat);
  const tileRadius = Math.max(1, Math.ceil((radiusKm * 1000) / span));
  const tiles = [];
  for (let dx = -tileRadius; dx <= tileRadius; dx++) {
    for (let dy = -tileRadius; dy <= tileRadius; dy++) {
      tiles.push({ x: base.x + dx, y: base.y + dy });
    }
  }
  return tiles;
}

export function keyToSquareRing(key, zoom) {
  const [x, y] = key.split("-").map(Number);
  const west = tileXToLon(x, zoom);
  const east = tileXToLon(x + 1, zoom);
  const north = tileYToLat(y, zoom);
  const south = tileYToLat(y + 1, zoom);
  return [
    [west, north], [east, north], [east, south], [west, south], [west, north]
  ];
}

export function keyToCentroid(key, zoom) {
  const [x, y] = key.split("-").map(Number);
  const west = tileXToLon(x, zoom);
  const east = tileXToLon(x + 1, zoom);
  const north = tileYToLat(y, zoom);
  const south = tileYToLat(y + 1, zoom);
  return { lon: (west + east) / 2, lat: (north + south) / 2 };
}

export function lonLatToKey(lon, lat, zoom) {
  const { x, y } = lonLatToTileXY(lon, lat, zoom);
  return `${x}-${y}`;
}

// ---------------------------------------------------------------------------
// Récupération réseau (vraie API Squadrats)
// ---------------------------------------------------------------------------

export async function fetchTimestamp(uid) {
  let lastErr;
  for (const host of config.squadratsTileHosts) {
    try {
      const res = await fetch(`${host}/${uid}/trophies/timestamp?planner=squadgpx`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.text()).trim();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Impossible de contacter les hôtes de tuiles Squadrats");
}

async function fetchTilePbf(uid, timestamp, z, x, y) {
  let lastErr;
  for (const host of config.squadratsTileHosts) {
    try {
      const url = `${host}/${uid}/trophies/${timestamp}/${z}/${x}/${y}.pbf`;
      const res = await fetch(url);
      if (res.status === 204 || res.status === 404) return null; // tuile vide, normal
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      return buf && buf.byteLength ? buf : null;
    } catch (err) {
      lastErr = err;
    }
  }
  console.warn(`[squadgpx] Échec tuile ${z}/${x}/${y} :`, lastErr?.message);
  return null;
}

// ---------------------------------------------------------------------------
// Rastérisation : polygone MVT -> Set de clés "x-y" à la résolution réelle du zoom Squadrats
// ---------------------------------------------------------------------------

function rasterizeFeatureIntoSet(feature, layerExtent, tileX, tileY, targetZoom, outSet) {
  if (feature.type !== 3) return; // polygones uniquement (type 3 en MVT)
  const rings = decodeGeometry(feature.geometry);
  if (!rings.length) return;

  const cellsPerTile = Math.pow(2, targetZoom - TILE_ZOOM); // 4 pour z14, 32 pour z17
  const cellSize = layerExtent / cellsPerTile;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  const iMin = Math.max(0, Math.floor(minX / cellSize) - 1);
  const iMax = Math.min(cellsPerTile - 1, Math.ceil(maxX / cellSize) + 1);
  const jMin = Math.max(0, Math.floor(minY / cellSize) - 1);
  const jMax = Math.min(cellsPerTile - 1, Math.ceil(maxY / cellSize) + 1);

  for (let i = iMin; i <= iMax; i++) {
    for (let j = jMin; j <= jMax; j++) {
      const px = (i + 0.5) * cellSize;
      const py = (j + 0.5) * cellSize;
      if (pointInRings(px, py, rings)) {
        const globalX = tileX * cellsPerTile + i;
        const globalY = tileY * cellsPerTile + j;
        outSet.add(`${globalX}-${globalY}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Récupération complète pour un joueur
// ---------------------------------------------------------------------------

// Télécharge et rastérise UNE seule tuile z12, renvoie { layerName: Set } limité à cette tuile
// (permet un cache par tuile côté squadratsClient.js).
export async function fetchAndRasterizeTile(uid, timestamp, x, y) {
  const result = {};
  TARGET_LAYERS.forEach((l) => (result[l] = new Set()));

  const buf = await fetchTilePbf(uid, timestamp, TILE_ZOOM, x, y);
  if (!buf) return result;

  let mvtLayers;
  try {
    mvtLayers = decodeMvt(buf);
  } catch (err) {
    console.warn(`[squadgpx] Échec décodage tuile ${TILE_ZOOM}/${x}/${y}`, err.message);
    return result;
  }

  for (const layer of mvtLayers) {
    if (!TARGET_LAYERS.includes(layer.name)) continue;
    const targetZoom = LAYER_ZOOMS[layer.name];
    for (const feature of layer.features) {
      rasterizeFeatureIntoSet(feature, layer.extent, x, y, targetZoom, result[layer.name]);
    }
  }
  return result;
}

export async function fetchPlayerData(uid, tiles) {
  const result = {};
  TARGET_LAYERS.forEach((l) => (result[l] = new Set()));
  if (!uid) return result;

  const timestamp = await fetchTimestamp(uid); // laisse l'appelant gérer l'échec (uid invalide)

  const perTile = await Promise.all(tiles.map(({ x, y }) => fetchAndRasterizeTile(uid, timestamp, x, y)));
  for (const tileResult of perTile) {
    for (const layer of TARGET_LAYERS) {
      for (const key of tileResult[layer]) result[layer].add(key);
    }
  }
  return result;
}
