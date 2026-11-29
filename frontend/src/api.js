const BASE_URL = import.meta.env.VITE_API_BASE_URL || "";

async function postJson(path, body) {
  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    throw new Error("Le serveur SquadGPX ne répond pas. Vérifie que la fenêtre noire (terminal) est toujours ouverte.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok && !("ok" in json)) {
    if (res.status === 500 || res.status === 502 || res.status === 504) {
      throw new Error("Le serveur SquadGPX ne répond pas (erreur " + res.status + "). Est-il bien lancé ?");
    }
    throw new Error(json.error || json.message || `Erreur HTTP ${res.status}`);
  }
  return json;
}

export const geocodeAddress = (address) => postJson("/api/geocode", { address });
export const verifyUid = (uid) => postJson("/api/squadrats/verify", { uid });
export const requestPlan = (body) => postJson("/api/plan", body);
export const requestUber = (body) => postJson("/api/uber", body);
