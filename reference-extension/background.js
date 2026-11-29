// =====================================================================================
// background.js — Service Worker (Manifest V3, module ES)
//
// Architecture validée à partir du code source réel de l'extension officielle
// "Squadrats Route Planning" (fournie par l'utilisateur) :
//   - grille Squadrats = grille Slippy Map standard : squadrats au zoom 14,
//     squadratinhos au zoom 17, yard/yardinho = mêmes zooms (sous-ensembles connexes)
//   - tuiles vectorielles servies par tiles2.squadrats.com au zoom 12 (grille de
//     "livraison" réseau, indépendante du zoom réel des squadrats)
//   - une tuile = 1 fichier .pbf (protobuf/MVT) contenant 9 couches nommées, chacune
//     avec UNE feature Polygon (potentiellement multi-anneaux) représentant toutes les
//     cases visitées par le joueur dans cette tuile, + une propriété "size" = stat globale
//   - identifiant de compte = cookie "uid" (pas de token/bearer nécessaire), utilisé
//     directement dans l'URL : https://tiles2.squadrats.com/{uid}/trophies/{timestamp}/{z}/{x}/{y}.pbf
// =====================================================================================

import { decodeMvt, decodeGeometry, pointInRings } from "./mvt-lite.js";

// ---------------------------------------------------------------------------
// 1) CONFIGURATION
// ---------------------------------------------------------------------------

// 🔧 Hôtes réels observés (voir config.js de l'extension officielle : tiles1/tiles2 sont
// deux CDN équivalents, on utilise tiles2 en primaire avec repli sur tiles1).
const TILE_HOSTS = ["https://tiles2.squadrats.com", "https://tiles1.squadrats.com"];

const TILE_ZOOM = 12; // zoom des tuiles vectorielles (grille de livraison réseau)

// zoom réel de la grille Squadrats pour chaque couche (confirmé par squadratsPolylines.js)
const LAYER_ZOOMS = {
  squadrats: 14,
  yard: 14,
  squadratinhos: 17,
  yardinho: 17
};
const TARGET_LAYERS = Object.keys(LAYER_ZOOMS);

const KEYS = {
  player1Uid: "player1Uid",
  player2Uid: "player2Uid",
  player1Name: "player1Name",
  player2Name: "player2Name",
  colorIntersection: "colorIntersection",
  colorOnlyA: "colorOnlyA",
  colorOnlyB: "colorOnlyB",
  detectedOwnUid: "detectedOwnUid",
  center: "mapCenter",
  radiusKm: "radiusKm",
  lastPayload: "lastPayload"
};

// Assombrit une couleur hex (#rrggbb) pour dériver automatiquement la couleur de bordure
// à partir de la seule couleur de remplissage choisie par l'utilisateur.
function darkenHex(hex, amount = 0.5) {
  const m = (hex || "#888888").replace("#", "");
  const r = Math.round(parseInt(m.substring(0, 2), 16) * amount);
  const g = Math.round(parseInt(m.substring(2, 4), 16) * amount);
  const b = Math.round(parseInt(m.substring(4, 6), 16) * amount);
  const hx = (n) => n.toString(16).padStart(2, "0");
  return `#${hx(r)}${hx(g)}${hx(b)}`;
}

// ---------------------------------------------------------------------------
// 2) MATHS SLIPPY MAP (formules standard OSM, indépendantes de tout code tiers)
// ---------------------------------------------------------------------------

function lonLatToTileXY(lon, lat, zoom) {
  const n = Math.pow(2, zoom);
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return { x, y };
}

function tileXToLon(x, zoom) {
  return (x / Math.pow(2, zoom)) * 360 - 180;
}

function tileYToLat(y, zoom) {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, zoom);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function metersPerTile(zoom, lat) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}

// Calcule la liste des tuiles z12 à interroger autour d'un centre, pour un rayon donné
function computeTileRange(center, radiusKm) {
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

// ---------------------------------------------------------------------------
// 2bis) LECTURE DU COOKIE "uid" DU NAVIGATEUR
// ---------------------------------------------------------------------------
// Le cookie "uid" est posé sur le domaine squadrats.com (pas sur gpx.studio !),
// donc `document.cookie` depuis une page gpx.studio ne peut jamais le voir.
// On utilise ici l'API d'extension chrome.cookies, qui lit les cookies de N'IMPORTE
// QUEL domaine pour lequel on a un host_permission — indépendamment de l'onglet actif.
async function getBrowserOwnUid() {
  for (const url of ["https://squadrats.com", "https://www.squadrats.com"]) {
    try {
      const cookie = await chrome.cookies.get({ url, name: "uid" });
      if (cookie?.value) return cookie.value;
    } catch (err) {
      console.warn(`[Squadrats Duo Live] Échec lecture cookie uid sur ${url}`, err);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3) RÉCUPÉRATION RÉSEAU (vraie API Squadrats)
// ---------------------------------------------------------------------------

async function fetchTimestamp(uid) {
  let lastErr;
  for (const host of TILE_HOSTS) {
    try {
      const res = await fetch(`${host}/${uid}/trophies/timestamp?planner=gpx-studio`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.text()).trim();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Impossible de contacter tiles1/tiles2.squadrats.com");
}

async function fetchTilePbf(uid, timestamp, z, x, y) {
  let lastErr;
  for (const host of TILE_HOSTS) {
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
  console.warn(`[Squadrats Duo Live] Échec tuile ${z}/${x}/${y} :`, lastErr);
  return null;
}

// ---------------------------------------------------------------------------
// 4) RASTÉRISATION : polygone MVT -> Set de clés "x-y" à la résolution réelle
//    du zoom Squadrats (14 pour squadrats/yard, 17 pour squadratinhos/yardinho)
// ---------------------------------------------------------------------------

function rasterizeFeatureIntoSet(feature, layerExtent, tileX, tileY, targetZoom, outSet) {
  if (feature.type !== 3) return; // on ne garde que les polygones (type 3 en MVT)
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
// 5) RÉCUPÉRATION COMPLÈTE POUR UN JOUEUR
// ---------------------------------------------------------------------------

async function fetchPlayerData(uid, tiles) {
  const result = {};
  TARGET_LAYERS.forEach((l) => (result[l] = new Set()));
  if (!uid) return result; // pas d'identifiant -> pas de données pour ce joueur

  let timestamp;
  try {
    timestamp = await fetchTimestamp(uid);
  } catch (err) {
    console.warn(`[Squadrats Duo Live] Échec récupération du timestamp pour uid=${uid}`, err);
    return result;
  }

  await Promise.all(
    tiles.map(async ({ x, y }) => {
      const buf = await fetchTilePbf(uid, timestamp, TILE_ZOOM, x, y);
      if (!buf) return;

      let mvtLayers;
      try {
        mvtLayers = decodeMvt(buf);
      } catch (err) {
        console.warn(`[Squadrats Duo Live] Échec décodage tuile ${TILE_ZOOM}/${x}/${y}`, err);
        return;
      }

      for (const layer of mvtLayers) {
        if (!TARGET_LAYERS.includes(layer.name)) continue;
        const targetZoom = LAYER_ZOOMS[layer.name];
        for (const feature of layer.features) {
          rasterizeFeatureIntoSet(feature, layer.extent, x, y, targetZoom, result[layer.name]);
        }
      }
    })
  );

  return result;
}

// ---------------------------------------------------------------------------
// 6) COMPARAISON + CONSTRUCTION GEOJSON
// ---------------------------------------------------------------------------

function compareSets(setA, setB) {
  const intersection = [], onlyA = [], onlyB = [];
  for (const key of setA) (setB.has(key) ? intersection : onlyA).push(key);
  for (const key of setB) if (!setA.has(key)) onlyB.push(key);
  return { intersection, onlyA, onlyB };
}

function keyToSquareRing(key, zoom) {
  const [x, y] = key.split("-").map(Number);
  const west = tileXToLon(x, zoom);
  const east = tileXToLon(x + 1, zoom);
  const north = tileYToLat(y, zoom);
  const south = tileYToLat(y + 1, zoom);
  return [
    [west, north], [east, north], [east, south], [west, south], [west, north]
  ];
}

function buildCategoryFeatureCollections(diffByLayer) {
  const collections = { intersection: [], onlyA: [], onlyB: [] };

  for (const layerName of TARGET_LAYERS) {
    const zoom = LAYER_ZOOMS[layerName];
    const diff = diffByLayer[layerName];
    for (const category of ["intersection", "onlyA", "onlyB"]) {
      for (const key of diff[category]) {
        collections[category].push({
          type: "Feature",
          properties: { layerName, category },
          geometry: { type: "Polygon", coordinates: [keyToSquareRing(key, zoom)] }
        });
      }
    }
  }

  return {
    intersection: { type: "FeatureCollection", features: collections.intersection },
    onlyA: { type: "FeatureCollection", features: collections.onlyA },
    onlyB: { type: "FeatureCollection", features: collections.onlyB }
  };
}

// ---------------------------------------------------------------------------
// 7) ORCHESTRATION
// ---------------------------------------------------------------------------

async function refreshAndCompare() {
  const stored = await chrome.storage.local.get([
    KEYS.player1Uid, KEYS.player2Uid, KEYS.player1Name, KEYS.player2Name,
    KEYS.colorIntersection, KEYS.colorOnlyA, KEYS.colorOnlyB,
    KEYS.detectedOwnUid, KEYS.center, KEYS.radiusKm
  ]);

  // Joueur 1 : uid saisi manuellement dans le popup, sinon celui du cookie squadrats.com
  // de CE navigateur (lu via chrome.cookies, fiable quel que soit l'onglet actif).
  const browserUid = await getBrowserOwnUid();
  if (browserUid) await chrome.storage.local.set({ [KEYS.detectedOwnUid]: browserUid });

  const uid1 = stored[KEYS.player1Uid] || browserUid || stored[KEYS.detectedOwnUid] || "";
  const uid2 = stored[KEYS.player2Uid] || "";

  const center = stored[KEYS.center] || { lat: 48.8566, lon: 2.3522 }; // Paris par défaut
  const radiusKm = Math.min(25, Math.max(2, stored[KEYS.radiusKm] || 10));

  const tiles = computeTileRange(center, radiusKm);

  const [dataA, dataB] = await Promise.all([
    fetchPlayerData(uid1, tiles),
    fetchPlayerData(uid2, tiles)
  ]);

  const diffByLayer = {};
  const counts = {};
  for (const layerName of TARGET_LAYERS) {
    diffByLayer[layerName] = compareSets(dataA[layerName], dataB[layerName]);
    counts[layerName] = {
      intersection: diffByLayer[layerName].intersection.length,
      onlyA: diffByLayer[layerName].onlyA.length,
      onlyB: diffByLayer[layerName].onlyB.length
    };
  }

  const payload = {
    type: "SQUADRATS_DUO_RENDER",
    generatedAt: Date.now(),
    hasUid1: Boolean(uid1),
    hasUid2: Boolean(uid2),
    categories: buildCategoryFeatureCollections(diffByLayer),
    counts,
    names: {
      a: stored[KEYS.player1Name] || "Joueur 1",
      b: stored[KEYS.player2Name] || "Joueur 2"
    },
    colors: {
      intersection: {
        fill: stored[KEYS.colorIntersection] || "#22c55e",
        line: darkenHex(stored[KEYS.colorIntersection] || "#22c55e")
      },
      onlyA: {
        fill: stored[KEYS.colorOnlyA] || "#3b82f6",
        line: darkenHex(stored[KEYS.colorOnlyA] || "#3b82f6")
      },
      onlyB: {
        fill: stored[KEYS.colorOnlyB] || "#ef4444",
        line: darkenHex(stored[KEYS.colorOnlyB] || "#ef4444")
      }
    },
    // Ensembles bruts (avant comparaison) pour squadrats/squadratinhos : permet à inject.js
    // de calculer en direct les "nouveaux carrés" obtenus par un itinéraire en cours de tracé,
    // sans avoir à refaire un aller-retour réseau à chaque modification du tracé.
    rawSets: {
      squadrats: { a: Array.from(dataA.squadrats), b: Array.from(dataB.squadrats) },
      squadratinhos: { a: Array.from(dataA.squadratinhos), b: Array.from(dataB.squadratinhos) }
    }
  };

  await chrome.storage.local.set({ [KEYS.lastPayload]: payload });
  await broadcastToTabs(payload);
  return payload;
}

async function broadcastToTabs(payload) {
  const tabs = await chrome.tabs.query({
    url: ["https://gpx.studio/*", "https://connect.garmin.com/*"]
  });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 8) MESSAGERIE + CYCLE DE VIE
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "REQUEST_REFRESH") {
    refreshAndCompare()
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message?.type === "GET_LAST_PAYLOAD") {
    chrome.storage.local.get(KEYS.lastPayload).then(({ lastPayload }) => {
      sendResponse(lastPayload || null);
    });
    return true;
  }

  if (message?.type === "OWN_UID_DETECTED") {
    chrome.storage.local.set({ [KEYS.detectedOwnUid]: message.uid });
    return false;
  }

  if (message?.type === "GET_OWN_UID") {
    getBrowserOwnUid().then((uid) => {
      if (uid) chrome.storage.local.set({ [KEYS.detectedOwnUid]: uid });
      sendResponse(uid);
    });
    return true;
  }
});

// "Live" : rafraîchissement automatique toutes les 5 minutes
chrome.alarms.create("squadratsDuoRefresh", { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "squadratsDuoRefresh") refreshAndCompare();
});

// Dès qu'un onglet gpx.studio/Garmin finit de charger : renvoyer les dernières données connues
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url) return;
  const isTarget = tab.url.startsWith("https://gpx.studio") || tab.url.startsWith("https://connect.garmin.com");
  if (!isTarget) return;

  const { lastPayload } = await chrome.storage.local.get(KEYS.lastPayload);
  if (lastPayload) {
    chrome.tabs.sendMessage(tabId, lastPayload).catch(() => {});
  } else {
    refreshAndCompare();
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(null);
  const defaults = {};
  if (!stored[KEYS.center]) defaults[KEYS.center] = { lat: 48.8566, lon: 2.3522 }; // Paris
  if (!stored[KEYS.radiusKm]) defaults[KEYS.radiusKm] = 10;
  if (!stored[KEYS.player1Name]) defaults[KEYS.player1Name] = "Joueur 1";
  if (!stored[KEYS.player2Name]) defaults[KEYS.player2Name] = "Joueur 2";
  if (!stored[KEYS.colorIntersection]) defaults[KEYS.colorIntersection] = "#22c55e";
  if (!stored[KEYS.colorOnlyA]) defaults[KEYS.colorOnlyA] = "#3b82f6";
  if (!stored[KEYS.colorOnlyB]) defaults[KEYS.colorOnlyB] = "#ef4444";
  if (Object.keys(defaults).length) await chrome.storage.local.set(defaults);
});
