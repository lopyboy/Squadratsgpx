// =====================================================================================
// uberPlanner.js — Plus petit trajet pour agrandir son ubersquadratinho (carré N×N -> (N+1)²).
//
// 1. grille possédée autour du départ ;
// 2. plus grand carré déjà possédé N (ou la taille saisie par l'utilisateur si plus grande,
//    son vrai uber pouvant être hors de la zone téléchargée) ;
// 3. fenêtres (N+1)×(N+1) classées par nombre de cases manquantes ;
// 4. pour les meilleures : tournée sur les cases manquantes, routage piéton, puis VÉRIFICATION
//    sur le tracé réel (une case sans route dedans peut rester non couverte : on le dit) ;
// 5. résultat trié : trajets qui complètent le carré d'abord, puis par distance croissante.
// =====================================================================================

import { fetchTimestamp, lonLatToKey, lonLatToTileXY, keyToSquareRing, metersPerTile } from "../lib/squadratsGrid.js";
import { areaBounds, routeKeysForZoom, distanceMeters } from "../lib/geo.js";
import { largestSquare, findUberWindows, missingInWindow, cellCentroid } from "../lib/uber.js";
import { orderTour, thinWaypoints, tourLength, keyOfPoint } from "../lib/tour.js";
import { fetchGridForArea } from "./squadratsClient.js";
import { routeChunked } from "./routingClient.js";
import { buildGpx } from "../lib/gpx.js";
import { analyzeRetrace, isClean } from "../lib/retrace.js";

const WINDOWS_CONSIDERED = 14; // fenêtres comparées hors réseau
const MAX_INCOMPLETE_OPTIONS = 2;
const ROUTED_CANDIDATES = 8; // fenêtres routées au maximum (on s'arrête dès qu'on a assez de trajets complets)
const WANTED_OPTIONS = 3;
const EST_DETOUR = 1.3; // vol d'oiseau -> distance à pied, estimation avant routage
const MAX_GRID_RADIUS_KM = 14;
const PREVIEW_MARGIN_KM = 0.5;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function uncoveredOf(missingKeys, coords) {
  const covered = routeKeysForZoom(coords, 17, lonLatToKey);
  return missingKeys.filter((k) => !covered.has(k));
}

// Insère une case non couverte comme waypoint à l'endroit le moins coûteux de la tournée.
function insertCheapest(start, wps, point) {
  const chain = [start, ...wps, start];
  let best = { i: 0, cost: Infinity };
  for (let i = 0; i < chain.length - 1; i++) {
    const cost =
      distanceMeters(chain[i], point) + distanceMeters(point, chain[i + 1]) - distanceMeters(chain[i], chain[i + 1]);
    if (cost < best.cost) best = { i, cost };
  }
  const out = wps.slice();
  out.splice(best.i, 0, point);
  return out;
}

async function routeWindow(start, missingKeys, pace, { reverse = false } = {}) {
  const cells = missingKeys.map((k) => ({ key: k, ...cellCentroid(k) }));
  const ordered = orderTour(start, cells);
  if (reverse) ordered.reverse(); // même tournée dans l'autre sens : le routage peut alors éviter de repasser par la même rue
  let wps = thinWaypoints(start, ordered, keyOfPoint);

  let routed = await routeChunked("pedestrian", [start, ...wps, start]);
  let uncovered = uncoveredOf(missingKeys, routed.geometry.coordinates);

  // Passe de réparation : les cases que le tracé a ratées deviennent des waypoints explicites.
  if (uncovered.length) {
    let wps2 = wps;
    for (const k of uncovered) wps2 = insertCheapest(start, wps2, { key: k, ...cellCentroid(k) });
    try {
      const routed2 = await routeChunked("pedestrian", [start, ...wps2, start]);
      const uncovered2 = uncoveredOf(missingKeys, routed2.geometry.coordinates);
      if (uncovered2.length < uncovered.length ||
          (uncovered2.length === uncovered.length && routed2.distanceKm < routed.distanceKm)) {
        routed = routed2;
        uncovered = uncovered2;
        wps = wps2;
      }
    } catch {
      // routage indisponible pour la réparation : on garde le premier tracé
    }
  }
  return { routed, uncovered, waypointCount: wps.length };
}

function ownedPreview(owned17, coords) {
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const latM = PREVIEW_MARGIN_KM / 111;
  const lonM = latM / Math.max(0.2, Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180));
  const nw = lonLatToTileXY(minLon - lonM, maxLat + latM, 17);
  const se = lonLatToTileXY(maxLon + lonM, minLat - latM, 17);
  const features = [];
  for (const key of owned17) {
    const dash = key.indexOf("-");
    const x = Number(key.slice(0, dash));
    if (x < nw.x || x > se.x) continue;
    const y = Number(key.slice(dash + 1));
    if (y < nw.y || y > se.y) continue;
    features.push({
      type: "Feature",
      properties: { category: "owned" },
      geometry: { type: "Polygon", coordinates: [keyToSquareRing(key, 17)] }
    });
  }
  return { type: "FeatureCollection", features };
}

export async function planUber({ uid, start, maxKm = 15, currentUber = null, paceMinPerKm = 5.5, noBacktrack = false }) {
  try {
    await fetchTimestamp(uid);
  } catch (err) {
    return { ok: false, reason: "INVALID_UID", message: `uid Squadrats invalide ou inaccessible : ${err.message}` };
  }
  if (!Number.isFinite(maxKm) || maxKm < 1 || maxKm > 60) {
    return { ok: false, reason: "BAD_REQUEST", message: "Distance max hors limites : entre 1 et 60 km." };
  }

  const radiusKm = clamp(maxKm * 0.5 + 1.5, 3, MAX_GRID_RADIUS_KM);
  let grid;
  try {
    grid = await fetchGridForArea(uid, start, radiusKm);
  } catch (err) {
    return { ok: false, reason: "NO_DATA", message: `Échec de récupération des données Squadrats : ${err.message}` };
  }
  const owned17 = grid.squadratinhos;
  if (!owned17.size) {
    return { ok: false, reason: "NO_DATA", message: "Aucune donnée Squadrats trouvée dans cette zone pour cet uid." };
  }

  const bounds = areaBounds(start, radiusKm, 17);
  const biggest = largestSquare(owned17, bounds);
  if (biggest.size < 2) {
    return {
      ok: false,
      reason: "NO_UBER",
      message: "Aucun carré de squadratinhos d'au moins 2×2 autour de ce point de départ : le mode ubersquadratinho n'a pas de base ici."
    };
  }

  const baseSize = Math.max(biggest.size, Number.isFinite(currentUber) ? Math.floor(currentUber) : 0);
  const target = baseSize + 1;

  const cellM = metersPerTile(17, start.lat);
  const maxMissing = Math.max(target, Math.ceil(((maxKm * 1000) / cellM) * 1.4));
  const startTile = lonLatToTileXY(start.lon, start.lat, 17);
  const windows = findUberWindows(owned17, bounds, target, {
    start: { tileX: startTile.x, tileY: startTile.y },
    maxMissing,
    limit: WINDOWS_CONSIDERED
  });

  const base = {
    mode: "uber",
    areaRadiusKm: radiusKm,
    areaLargestSquare: biggest.size,
    currentUber: baseSize,
    targetSize: target,
    userProvidedUber: Number.isFinite(currentUber) && currentUber > biggest.size
  };

  if (!windows.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      ...base,
      message: `Aucun carré ${target}×${target} n'est à moins de ~${maxMissing} cases manquantes dans ta zone. Augmente la distance max${base.userProvidedUber ? ", ou vérifie la taille saisie pour ton uber (ton plus grand carré dans cette zone est " + biggest.size + "×" + biggest.size + ")" : ""}.`
    };
  }

  // Classement hors réseau par longueur de tournée estimée.
  const ranked = windows
    .map((w) => {
      const missingKeys = missingInWindow(owned17, w.x, w.y, w.size);
      const pts = orderTour(start, missingKeys.map((k) => ({ key: k, ...cellCentroid(k) })));
      return { w, missingKeys, est: (tourLength(start, pts) * EST_DETOUR) / 1000 };
    })
    .sort((a, b) => a.est - b.est);

  // Inutile de router (et de dépenser des appels) des carrés dont la tournée dépasse
  // largement la distance demandée.
  const reachable = ranked.filter((r) => r.est <= maxKm * 1.3).slice(0, ROUTED_CANDIDATES);
  if (!reachable.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      ...base,
      message: `Le carré ${target}×${target} le plus proche de se compléter demande environ ${Math.ceil(ranked[0].est)} km de course. Augmente la distance max pour le viser.`
    };
  }

  const options = [];
  const errors = [];
  let rejected = 0; // trajets écartés car une case du carré reste non couverte
  let rejectedBacktrack = 0; // trajets écartés car ils repassent par les mêmes rues (option)
  for (const cand of reachable) {
    if (options.filter((o) => o.complete).length >= WANTED_OPTIONS) break;
    let result;
    try {
      result = await routeWindow(start, cand.missingKeys, paceMinPerKm);
    } catch (err) {
      errors.push(err.message);
      continue;
    }
    let { routed, uncovered, waypointCount } = result;
    // Cases visées mais non couvertes (lac, route inaccessible…) : le trajet est quand même
    // proposé, signalé « incomplet » avec ses cases en rouge sur la carte. Il passe après les
    // trajets complets et le nombre d'incomplets affichés est limité.
    if (uncovered.length) {
      rejected++;
      if (options.filter((o) => !o.complete).length >= MAX_INCOMPLETE_OPTIONS) continue;
    }

    let retracedMeters = 0;
    if (noBacktrack) {
      let analysis = analyzeRetrace(routed.geometry.coordinates);
      if (!isClean(analysis)) {
        // seconde chance : la tournée dans l'autre sens
        try {
          const alt = await routeWindow(start, cand.missingKeys, paceMinPerKm, { reverse: true });
          const altAnalysis = analyzeRetrace(alt.routed.geometry.coordinates);
          if (alt.uncovered.length === 0 && isClean(altAnalysis)) {
            routed = alt.routed;
            waypointCount = alt.waypointCount;
            analysis = altAnalysis;
          }
        } catch {
          // on garde le premier tracé, qui sera écarté ci-dessous
        }
      }
      if (!isClean(analysis)) {
        rejectedBacktrack++;
        continue;
      }
      retracedMeters = Math.round(analysis.retracedMeters);
    }
    const uncoveredSet = new Set(uncovered);
    const covered17 = routeKeysForZoom(routed.geometry.coordinates, 17, lonLatToKey);
    let newCount = 0;
    for (const k of covered17) if (!owned17.has(k)) newCount++;

    const squares = cand.missingKeys.map((k) => ({
      type: "Feature",
      properties: { category: uncoveredSet.has(k) ? "uber-uncovered" : "uber-missing" },
      geometry: { type: "Polygon", coordinates: [keyToSquareRing(k, 17)] }
    }));
    const nw = keyToSquareRing(`${cand.w.x}-${cand.w.y}`, 17)[0];
    const se = keyToSquareRing(`${cand.w.x + cand.w.size - 1}-${cand.w.y + cand.w.size - 1}`, 17)[2];

    options.push({
      complete: uncovered.length === 0,
      overMax: routed.distanceKm > maxKm * 1.1,
      distanceKm: routed.distanceKm,
      runMinutes: routed.distanceKm * paceMinPerKm,
      missingCount: cand.missingKeys.length,
      uncoveredCount: uncovered.length,
      newSquaresCount: newCount,
      retracedMeters,
      waypointCount,
      fromSize: baseSize,
      toSize: target,
      runStart: { lat: start.lat, lon: start.lon, label: "Position de départ" },
      runRoute: { geometry: routed.geometry, distanceKm: routed.distanceKm, durationMinutes: routed.durationMinutes },
      windowRing: [[nw[0], nw[1]], [se[0], nw[1]], [se[0], se[1]], [nw[0], se[1]], [nw[0], nw[1]]],
      squaresPreview: {
        owned: ownedPreview(owned17, routed.geometry.coordinates),
        new: { type: "FeatureCollection", features: squares }
      },
      gpx: buildGpx(routed.geometry.coordinates, { name: `Uber ${baseSize}→${target} SquadGPX` })
    });
  }

  if (!options.length) {
    return {
      ok: false,
      reason: "NO_LOOP_FOUND",
      ...base,
      rejectedIncomplete: rejected,
      rejectedBacktrack,
      message: rejectedBacktrack && !rejected
        ? `Aucun trajet sans aller-retour ne complète un carré ${target}×${target} avec ta distance max : les ${rejectedBacktrack} meilleur(s) candidat(s) obligent à repasser par les mêmes rues. Décoche l'option, ou essaie une autre distance ou un autre départ.`
        : rejected
        ? `Aucun trajet ne complète un carré ${target}×${target} : les ${rejected} meilleur(s) candidat(s) ont au moins une case sans route accessible, donc ils sont écartés. Essaie une autre distance max ou un autre point de départ.`
        : `Aucun trajet n'a pu être calculé${errors.length ? " : " + errors[0] : ""}. Réessaie dans un instant.`
    };
  }

  options.sort((a, b) => Number(b.complete) - Number(a.complete) || a.distanceKm - b.distanceKm);
  const completeCount = options.filter((o) => o.complete).length;
  // Si au moins un trajet tient dans la distance max, on n'affiche pas ceux qui la dépassent.
  const kept = options.some((o) => !o.overMax) ? options.filter((o) => !o.overMax) : options;
  return { ok: true, ...base, noBacktrack: !!noBacktrack, rejectedIncomplete: rejected, completeCount, rejectedBacktrack, options: kept };
}
