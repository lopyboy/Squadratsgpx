// =====================================================================================
// geo.js — Maths géométriques pures utilisées par le planner : distance haversine (portée
// de reference-extension/inject.js), énumération des cases squadratinho non possédées dans
// un disque, et échantillonnage d'une polyligne en clés de grille.
//
// Aucun appel réseau ici : tout est déterministe et testable.
// =====================================================================================

import { lonLatToTileXY, tileXToLon, tileYToLat, metersPerTile, keyToCentroid, lonLatToKey } from "./squadratsGrid.js";

export function haversineMeters([lon1, lat1], [lon2, lat2]) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function distanceMeters(a, b) {
  return haversineMeters([a.lon, a.lat], [b.lon, b.lat]);
}

// Génère toutes les cases z17 dont le centroïde tombe dans le disque de rayon radiusKm
// autour de center, en excluant celles déjà présentes dans ownedSet.
// Renvoie aussi (x, y) : le planner en a besoin pour regrouper les cases en ancres.
export function newCellsInRadius(center, radiusKm, ownedSet, zoom = 17) {
  const base = lonLatToTileXY(center.lon, center.lat, zoom);
  const span = metersPerTile(zoom, center.lat);
  const tileRadius = Math.max(1, Math.ceil((radiusKm * 1000) / span));

  const cells = [];
  for (let dx = -tileRadius; dx <= tileRadius; dx++) {
    for (let dy = -tileRadius; dy <= tileRadius; dy++) {
      const x = base.x + dx;
      const y = base.y + dy;
      const key = `${x}-${y}`;
      if (ownedSet.has(key)) continue;

      const centroid = keyToCentroid(key, zoom);
      const distKm = haversineMeters([center.lon, center.lat], [centroid.lon, centroid.lat]) / 1000;
      if (distKm > radiusKm) continue;

      cells.push({ key, x, y, lon: centroid.lon, lat: centroid.lat, distKm });
    }
  }
  return cells;
}

// Bornes en coordonnées de tuiles du disque de recherche : sert de test d'appartenance
// O(1) pour borner le BFS de frontière (cf. yardinho.computeFrontierDepth).
export function areaBounds(center, radiusKm, zoom = 17) {
  const base = lonLatToTileXY(center.lon, center.lat, zoom);
  const span = metersPerTile(zoom, center.lat);
  const r = Math.max(1, Math.ceil((radiusKm * 1000) / span));
  return { minX: base.x - r, maxX: base.x + r, minY: base.y - r, maxY: base.y + r };
}

export function makeInAreaTest({ minX, maxX, minY, maxY }) {
  return (key) => {
    const dash = key.indexOf("-");
    const x = Number(key.slice(0, dash));
    if (x < minX || x > maxX) return false;
    const y = Number(key.slice(dash + 1));
    return y >= minY && y <= maxY;
  };
}

// Ajoute dans `out` toutes les clés de grille traversées par le segment droit a→b.
// Utilisé par l'estimation hors-ligne du loopBuilder (pas de routage réseau à ce stade).
export function collectSegmentKeys(a, b, out, { zoom = 17, stepMeters = 60 } = {}) {
  const dist = distanceMeters(a, b);
  const steps = Math.max(1, Math.ceil(dist / stepMeters));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    out.add(lonLatToKey(a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t, zoom));
  }
  return out;
}

// Ré-échantillonne une polyligne [[lon,lat], ...] et renvoie le Set de clés de grille
// couvertes au zoom donné (port de routeKeysForZoom de inject.js). C'est ce qui donne le
// décompte FINAL de cases gagnées, à partir de la géométrie réellement routée.
export function routeKeysForZoom(coordinates, zoom, lonLatToKeyFn = lonLatToKey) {
  const stepMeters = zoom >= 17 ? 40 : 300;
  const keys = new Set();

  for (let i = 0; i < coordinates.length; i++) {
    const [lon, lat] = coordinates[i];
    keys.add(lonLatToKeyFn(lon, lat, zoom));
    if (i === 0) continue;

    const [lon1, lat1] = coordinates[i - 1];
    const [lon2, lat2] = coordinates[i];
    const dist = haversineMeters([lon1, lat1], [lon2, lat2]);
    const steps = Math.ceil(dist / stepMeters);
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      keys.add(lonLatToKeyFn(lon1 + (lon2 - lon1) * t, lat1 + (lat2 - lat1) * t, zoom));
    }
  }
  return keys;
}

export { tileXToLon, tileYToLat };
