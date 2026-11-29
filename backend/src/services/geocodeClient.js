// Client Nominatim (géocodage d'adresse), respectant la politique d'usage : 1 req/s max,
// User-Agent identifiant l'application.

import { config } from "../config.js";
import { createQueue } from "../middleware/rateLimiter.js";

const queue = createQueue({ minIntervalMs: 1000 });

export async function geocode(address) {
  const url = new URL(`${config.nominatimUrl}/search`);
  url.searchParams.set("q", address);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");

  const results = await queue(async () => {
    const res = await fetch(url, {
      headers: { "User-Agent": config.nominatimUserAgent }
    });
    if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
    return res.json();
  });

  if (!results.length) return null;
  const best = results[0];
  return {
    lat: Number(best.lat),
    lon: Number(best.lon),
    displayName: best.display_name
  };
}
