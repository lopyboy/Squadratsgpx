const $ = (id) => document.getElementById(id);
const LAYER_NAMES = ["squadrats", "squadratinhos", "yard", "yardinho"];

const DEFAULT_COLORS = {
  colorIntersection: "#22c55e",
  colorOnlyA: "#3b82f6",
  colorOnlyB: "#ef4444"
};

function formatCenter(center) {
  return `${center.lat}, ${center.lon}`;
}

function parseCenter(text, fallback) {
  const parts = text.split(",").map((p) => parseFloat(p.trim()));
  if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) {
    return { lat: parts[0], lon: parts[1] };
  }
  return fallback;
}

// Met à jour la légende (texte + couleur des pastilles) et les libellés des sélecteurs de
// couleur à partir de ce qui est actuellement saisi dans les champs — appelé au chargement
// et à chaque frappe, pour un aperçu immédiat sans avoir à cliquer sur "rafraîchir".
function refreshLegendPreview() {
  const name1 = $("name1").value.trim() || "Joueur 1";
  const name2 = $("name2").value.trim() || "Joueur 2";

  $("legend-intersection").textContent = "Commun";
  $("legend-onlyA").textContent = name1;
  $("legend-onlyB").textContent = name2;
  $("colorLabel1").textContent = name1;
  $("colorLabel2").textContent = name2;

  $("swatch-intersection").style.background = $("colorIntersection").value;
  $("swatch-onlyA").style.background = $("colorOnlyA").value;
  $("swatch-onlyB").style.background = $("colorOnlyB").value;
}

async function loadStoredValues() {
  const stored = await chrome.storage.local.get([
    "player1Uid", "player2Uid", "player1Name", "player2Name",
    "colorIntersection", "colorOnlyA", "colorOnlyB",
    "detectedOwnUid", "mapCenter", "radiusKm"
  ]);

  $("uid1").value = stored.player1Uid || "";
  $("uid2").value = stored.player2Uid || "";
  $("name1").value = stored.player1Name || "";
  $("name2").value = stored.player2Name || "";

  $("colorIntersection").value = stored.colorIntersection || DEFAULT_COLORS.colorIntersection;
  $("colorOnlyA").value = stored.colorOnlyA || DEFAULT_COLORS.colorOnlyA;
  $("colorOnlyB").value = stored.colorOnlyB || DEFAULT_COLORS.colorOnlyB;

  const center = stored.mapCenter || { lat: 48.8566, lon: 2.3522 };
  $("center").value = formatCenter(center);
  $("radius").value = stored.radiusKm || 10;

  refreshLegendPreview();

  const hint = $("autoDetectedHint");
  hint.textContent = stored.detectedOwnUid
    ? `(auto-détecté : ${stored.detectedOwnUid.slice(0, 8)}…)`
    : "(détection en cours…)";

  // Lecture live du cookie squadrats.com — plus fiable que la valeur en cache
  const liveUid = await chrome.runtime.sendMessage({ type: "GET_OWN_UID" });
  if (liveUid) {
    hint.textContent = `(auto-détecté : ${liveUid.slice(0, 8)}…)`;
  } else if (!stored.detectedOwnUid) {
    hint.textContent = "(non trouvé — connectez-vous sur squadrats.com, ou saisissez-le manuellement)";
  }
}

function updateCounts(payload) {
  const names = payload.names || { a: "Joueur 1", b: "Joueur 2" };
  for (const layerName of LAYER_NAMES) {
    const c = payload.counts[layerName];
    $(`count-${layerName}`).textContent = `${c.intersection} communs · ${c.onlyA} ${names.a} · ${c.onlyB} ${names.b}`;
  }
  $("lastSync").textContent = `Dernière synchro : ${new Date(payload.generatedAt).toLocaleTimeString()}`;

  const dot = $("statusDot");
  dot.classList.remove("warn");
  dot.classList.add("ok");
  if (!payload.hasUid2) {
    dot.classList.remove("ok");
    dot.classList.add("warn");
  }
}

async function loadLastPayload() {
  const payload = await chrome.runtime.sendMessage({ type: "GET_LAST_PAYLOAD" });
  if (payload) updateCounts(payload);
}

async function saveAndRefresh() {
  const player1Uid = $("uid1").value.trim();
  const player2Uid = $("uid2").value.trim();
  const player1Name = $("name1").value.trim() || "Joueur 1";
  const player2Name = $("name2").value.trim() || "Joueur 2";
  const colorIntersection = $("colorIntersection").value;
  const colorOnlyA = $("colorOnlyA").value;
  const colorOnlyB = $("colorOnlyB").value;

  const existingCenter = (await chrome.storage.local.get("mapCenter")).mapCenter || { lat: 48.8566, lon: 2.3522 };
  const mapCenter = parseCenter($("center").value, existingCenter);
  const radiusKm = Math.min(25, Math.max(2, parseInt($("radius").value, 10) || 10));

  await chrome.storage.local.set({
    player1Uid, player2Uid, player1Name, player2Name,
    colorIntersection, colorOnlyA, colorOnlyB,
    mapCenter, radiusKm
  });

  refreshLegendPreview();

  const btn = $("refreshBtn");
  btn.disabled = true;
  btn.textContent = "Synchronisation...";

  try {
    const payload = await chrome.runtime.sendMessage({ type: "REQUEST_REFRESH" });
    if (payload && !payload.error) {
      updateCounts(payload);
      if (!payload.hasUid2) {
        $("lastSync").textContent += " — aucun uid Joueur 2 renseigné";
      }
    } else if (payload?.error) {
      $("lastSync").textContent = `Erreur : ${payload.error}`;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Enregistrer & rafraîchir";
  }
}

function sendToggle(layerName, visible) {
  chrome.tabs.query({ url: ["https://gpx.studio/*", "https://connect.garmin.com/*"] }, (tabs) => {
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: "SQUADRATS_DUO_TOGGLE", layer: layerName, visible }).catch(() => {});
    }
  });
}

async function useCurrentMapView() {
  const btn = $("useViewBtn");
  const originalText = btn.textContent;
  btn.textContent = "Lecture de la carte...";
  btn.disabled = true;

  try {
    const tabs = await chrome.tabs.query({ url: ["https://gpx.studio/*"] });
    if (!tabs.length) {
      btn.textContent = "Aucun onglet gpx.studio ouvert";
      setTimeout(() => (btn.textContent = originalText), 2000);
      return;
    }
    const center = await chrome.tabs.sendMessage(tabs[0].id, { type: "SQUADRATS_DUO_GET_CENTER" });
    if (center) {
      $("center").value = `${center.lat.toFixed(5)}, ${center.lon.toFixed(5)}`;
      btn.disabled = false;
      btn.textContent = originalText;
      await saveAndRefresh();
      return;
    }
    btn.textContent = "Carte introuvable sur cet onglet";
    setTimeout(() => (btn.textContent = originalText), 2000);
  } catch (err) {
    btn.textContent = "Échec — rechargez l'onglet gpx.studio";
    setTimeout(() => (btn.textContent = originalText), 2500);
  } finally {
    btn.disabled = false;
  }
}

$("useViewBtn").addEventListener("click", useCurrentMapView);
$("refreshBtn").addEventListener("click", saveAndRefresh);
for (const layerName of LAYER_NAMES) {
  $(`toggle-${layerName}`).addEventListener("change", (e) => sendToggle(layerName, e.target.checked));
}

// Aperçu immédiat de la légende pendant la saisie (avant même de cliquer sur "rafraîchir")
for (const id of ["name1", "name2", "colorIntersection", "colorOnlyA", "colorOnlyB"]) {
  $(id).addEventListener("input", refreshLegendPreview);
}

async function tryAutoFillFromMapView() {
  try {
    const tabs = await chrome.tabs.query({ url: ["https://gpx.studio/*"] });
    if (!tabs.length) return null;
    const center = await chrome.tabs.sendMessage(tabs[0].id, { type: "SQUADRATS_DUO_GET_CENTER" });
    if (center) {
      const text = `${center.lat.toFixed(5)}, ${center.lon.toFixed(5)}`;
      $("center").value = text;
      return text;
    }
  } catch (err) {
    // pas grave : on garde la dernière zone enregistrée
  }
  return null;
}

async function init() {
  await loadStoredValues();
  await loadLastPayload();

  const centerBefore = $("center").value;
  const centerAfter = await tryAutoFillFromMapView();

  // Si la carte gpx.studio pointe sur une zone différente de la dernière synchro
  // (ex: on a ouvert le popup sur Rouen alors que la dernière comparaison portait sur Paris),
  // on relance directement la comparaison sans action manuelle.
  if (centerAfter && centerAfter !== centerBefore) {
    await saveAndRefresh();
  }
}

init();
