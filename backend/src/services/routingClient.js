// =====================================================================================
// routingClient.js — Client isolé pour un moteur de routage compatible Valhalla.
// Isolé dans son propre module pour pouvoir basculer facilement du serveur de démo public
// vers une instance OSRM/Valhalla auto-hébergée (cf. VALHALLA_URL dans .env).
// =====================================================================================

import { config } from "../config.js";
import { createQueue } from "../middleware/rateLimiter.js";

// Le serveur de démo public n'a pas de SLA : on espace les appels et on retente une fois.
const queue = createQueue({ minIntervalMs: 350 });

const PROFILE_COSTING = { auto: "auto", pedestrian: "pedestrian" };

// Valhalla plafonne le nombre de `locations` par requête /route (10 sur l'instance de démo publique). Les boucles longues ont besoin de plus de
// waypoints que ça pour rester fidèles au tracé voulu, d'où le découpage en tronçons
// (cf. routeChunked plus bas).
// Le serveur de démo public (valhalla1.openstreetmap.de) refuse plus de 10 points
// (« Exceeded max locations: 10 »). Réglable via VALHALLA_MAX_LOCATIONS pour une instance
// auto-hébergée qui accepte davantage.
const MAX_LOCATIONS_PER_REQUEST = Math.max(2, Number(process.env.VALHALLA_MAX_LOCATIONS) || 10);

// Options de coût piéton : on veut un tracé de coureur, pas de promeneur. `use_ferry: 0`
// évite les itinéraires absurdes passant par un bac, et walking_speed sert uniquement à la
// durée renvoyée par Valhalla — le planner, lui, recalcule tout à l'allure de l'utilisateur.
const PEDESTRIAN_COSTING_OPTIONS = {
  walking_speed: 8,
  use_ferry: 0,
  max_hiking_difficulty: 1
};

async function callValhalla(body) {
  const res = await fetch(`${config.valhallaUrl}/route`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Valhalla HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// Décodeur de polyline encodée Valhalla (precision 1e6)
function decodePolyline(str, precision = 6) {
  let index = 0, lat = 0, lon = 0;
  const coordinates = [];
  const factor = Math.pow(10, precision);

  while (index < str.length) {
    let shift = 0, result = 0, byte;
    do {
      byte = str.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dlat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0; result = 0;
    do {
      byte = str.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dlon = result & 1 ? ~(result >> 1) : result >> 1;
    lon += dlon;

    coordinates.push([lon / factor, lat / factor]);
  }
  return coordinates;
}

// points: [{lat, lon}, ...] (2 à MAX_LOCATIONS_PER_REQUEST). profile: "auto" | "pedestrian".
export async function route(profile, points) {
  if (points.length < 2) throw new Error("route() requiert au moins 2 points");
  const costing = PROFILE_COSTING[profile];
  if (!costing) throw new Error(`Profil de routage inconnu : ${profile}`);

  const body = {
    locations: points.map((p) => ({ lat: p.lat, lon: p.lon })),
    costing,
    units: "kilometers",
    ...(costing === "pedestrian"
      ? { costing_options: { pedestrian: PEDESTRIAN_COSTING_OPTIONS } }
      : {})
  };

  const attempt = async () => callValhalla(body);

  let json;
  try {
    json = await queue(attempt);
  } catch (err) {
    // Un seul retry léger : le serveur de démo public rate-limite parfois de façon transitoire.
    await new Promise((r) => setTimeout(r, 500));
    json = await queue(attempt);
  }

  const legs = json?.trip?.legs;
  if (!legs?.length) throw new Error("Réponse de routage vide ou mal formée");

  // Un trajet à N points (N-1 legs) renvoie un shape encodé PAR leg : il faut les concaténer
  // pour reconstituer le tracé complet (sinon on ne récupère que le tout premier segment, cf.
  // bug observé : résumé à 8 km mais GPX à 300 m).
  let geometryCoords = [];
  // legBreaks[i] = index, dans la géométrie, du i-ème point demandé (0 = départ). Permet au
  // planner de savoir quelle portion du tracé sert quel waypoint.
  const legBreaks = [0];
  for (const leg of legs) {
    const legCoords = decodePolyline(leg.shape, 6);
    geometryCoords = geometryCoords.length
      ? geometryCoords.concat(legCoords.slice(1)) // évite de dupliquer le point de jonction
      : legCoords;
    legBreaks.push(geometryCoords.length - 1);
  }
  const summary = json.trip.summary;

  return {
    distanceKm: summary.length,
    durationMinutes: summary.time / 60,
    legBreaks,
    geometry: { type: "LineString", coordinates: geometryCoords }
  };
}

// Même contrat que route(), mais accepte un nombre arbitraire de points : la liste est
// découpée en tronçons de MAX_LOCATIONS_PER_REQUEST avec un point de recouvrement, puis
// les résultats sont recollés. Indispensable pour les boucles longues (une boucle de 15 km
// a besoin de ~35 waypoints pour suivre la frontière du yardinho sans partir en ligne droite).
export async function routeChunked(profile, points) {
  if (points.length <= MAX_LOCATIONS_PER_REQUEST) return route(profile, points);

  const chunks = [];
  let index = 0;
  while (index < points.length - 1) {
    const end = Math.min(index + MAX_LOCATIONS_PER_REQUEST, points.length);
    chunks.push(points.slice(index, end));
    index = end - 1; // recouvrement d'un point pour ne pas créer de trou entre tronçons
  }

  const legs = [];
  for (const chunk of chunks) legs.push(await route(profile, chunk));

  let coordinates = [];
  let distanceKm = 0;
  let durationMinutes = 0;
  let legBreaks = null;
  for (const leg of legs) {
    distanceKm += leg.distanceKm;
    durationMinutes += leg.durationMinutes;
    const coords = leg.geometry.coordinates;
    const before = coordinates.length;
    coordinates = coordinates.length ? coordinates.concat(coords.slice(1)) : coords;
    if (leg.legBreaks) {
      // le 1er point d'un tronçon est le dernier du précédent : index global = before - 1 + local
      legBreaks = legBreaks
        ? legBreaks.concat(leg.legBreaks.slice(1).map((b) => before - 1 + b))
        : leg.legBreaks.slice();
    }
  }

  return {
    distanceKm,
    durationMinutes,
    ...(legBreaks ? { legBreaks } : {}),
    geometry: { type: "LineString", coordinates }
  };
}

export { MAX_LOCATIONS_PER_REQUEST };
