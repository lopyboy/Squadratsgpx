import { initMap, showOption } from "./map.js";
import { geocodeAddress, verifyUid, requestPlan, requestUber } from "./api.js";
import { getUid, setUid, getPrefs, setPref } from "./state.js";

const $ = (id) => document.getElementById(id);
const prefs = getPrefs();

let mode = prefs.mode === "uber" ? "uber" : "yardinho";
let startPoint = prefs.start;
let lastGeocoded = prefs.address || "";
let shown = []; // propositions affichées (cartes)

// ------------------------------------------------------------------ formats

const fmtKm = (km) => `${km.toFixed(1).replace(".", ",")} km`;
function fmtDur(min) {
  const m = Math.round(min);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : `${m} min`;
}
function parsePace(text) {
  const t = String(text).trim().replace(",", ".");
  if (t.includes(":")) {
    const [m, s] = t.split(":").map(Number);
    return Number.isFinite(m) && Number.isFinite(s) ? m + s / 60 : NaN;
  }
  return Number(t);
}

// ------------------------------------------------------------------ messages

function setProgress(text) {
  const el = $("progress");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}
function showError(message, details = []) {
  const el = $("errorBox");
  el.textContent = message;
  const uniq = [...new Set(details.filter(Boolean))].slice(0, 4);
  if (uniq.length) {
    const ul = document.createElement("ul");
    for (const d of uniq) {
      const li = document.createElement("li");
      li.textContent = d;
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }
  el.classList.remove("hidden");
}
const clearError = () => $("errorBox").classList.add("hidden");

// ------------------------------------------------------------------ compte

function initSettings() {
  $("uidInput").value = getUid();
  $("settingsBtn").addEventListener("click", () => $("settingsPanel").classList.toggle("hidden"));
  $("verifyUidBtn").addEventListener("click", async () => {
    const status = $("uidStatus");
    const uid = $("uidInput").value.trim();
    status.className = "status";
    if (!uid) {
      status.textContent = "Colle d'abord ton uid.";
      status.classList.add("err");
      return;
    }
    status.textContent = "Vérification…";
    try {
      const r = await verifyUid(uid);
      if (r.ok) {
        setUid(uid);
        status.textContent = "✓ uid valide, enregistré";
        status.classList.add("ok");
        setTimeout(() => $("settingsPanel").classList.add("hidden"), 900);
      } else {
        status.textContent = `✗ ${r.error || "uid invalide"}`;
        status.classList.add("err");
      }
    } catch (err) {
      status.textContent = `✗ ${err.message}`;
      status.classList.add("err");
    }
  });
  if (!getUid()) $("settingsPanel").classList.remove("hidden");
}

// ------------------------------------------------------------------ formulaire

const MODE_TEXT = {
  yardinho:
    "Pour agrandir ton yardinho (⚡ on cherche le trajet le plus rentable par km) : zone connexe de squadratinhos dont les 4 voisins (N/E/S/O) sont aussi à toi. On te propose plusieurs trajets jusqu'à ta distance max et on te dit lesquels sont les plus rentables par km.",
  uber:
    "Pour agrandir ton plus grand carré de squadratinhos (N×N → N+1). On cherche les trajets les plus courts qui complètent un carré plus grand."
};

function applyMode() {
  for (const b of document.querySelectorAll(".tabs button")) {
    b.setAttribute("aria-selected", String(b.dataset.mode === mode));
  }
  $("modeHint").textContent = MODE_TEXT[mode];
  $("yardinhoOnly").classList.toggle("hidden", mode !== "yardinho");
  $("uberOnly").classList.toggle("hidden", mode !== "uber");
  $("driveField").classList.toggle("hidden", mode !== "yardinho");
  $("kmLabel").textContent = mode === "yardinho" && $("exactKm").checked ? "Distance (km)" : "Distance maximale (km)";
}

function syncChips() {
  const v = Number($("kmInput").value);
  for (const c of document.querySelectorAll(".chip")) c.classList.toggle("on", Number(c.dataset.km) === v);
}

function initForm() {
  $("addressInput").value = prefs.address || "";
  $("kmInput").value = prefs.km;
  $("exactKm").checked = !!prefs.exact;
  $("noBack").checked = !!prefs.noBack;
  $("paceInput").value = prefs.pace;
  $("driveInput").value = prefs.drive;
  $("uberInput").value = prefs.uber;
  if (startPoint && !prefs.address) {
    $("locationStatus").textContent = "✓ Position enregistrée";
    $("locationStatus").className = "status ok";
  }

  for (const tab of document.querySelectorAll(".tabs button")) {
    tab.addEventListener("click", () => {
      mode = tab.dataset.mode;
      setPref("mode", mode);
      applyMode();
    });
  }
  for (const chip of document.querySelectorAll(".chip")) {
    chip.addEventListener("click", () => {
      $("kmInput").value = chip.dataset.km;
      syncChips();
    });
  }
  $("kmInput").addEventListener("input", syncChips);
  $("exactKm").addEventListener("change", applyMode);

  $("useLocationBtn").addEventListener("click", () => {
    const status = $("locationStatus");
    status.className = "status";
    if (!navigator.geolocation) {
      status.textContent = "La position n'est pas disponible ici : tape une adresse.";
      status.classList.add("err");
      return;
    }
    status.textContent = "Localisation…";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        startPoint = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        lastGeocoded = "";
        setPref("start", startPoint);
        setPref("address", "");
        $("addressInput").value = "";
        status.textContent = `✓ Position détectée (${startPoint.lat.toFixed(4)}, ${startPoint.lon.toFixed(4)})`;
        status.classList.add("ok");
      },
      () => {
        status.textContent =
          "Position refusée ou indisponible (sur téléphone, elle ne marche qu'en connexion sécurisée) : tape une adresse.";
        status.classList.add("err");
      },
      { enableHighAccuracy: true, timeout: 15000 }
    );
  });

  $("form").addEventListener("submit", onSubmit);
  applyMode();
  syncChips();
}

// Résout le point de départ : adresse tapée (géocodée si elle a changé) ou position enregistrée.
async function resolveStart() {
  const address = $("addressInput").value.trim();
  if (address && address !== lastGeocoded) {
    const g = await geocodeAddress(address);
    startPoint = { lat: g.lat, lon: g.lon };
    lastGeocoded = address;
    setPref("start", startPoint);
    setPref("address", address);
    $("locationStatus").textContent = `✓ ${g.displayName ? g.displayName.split(",").slice(0, 3).join(",") : "Adresse trouvée"}`;
    $("locationStatus").className = "status ok";
  }
  return startPoint;
}

// ------------------------------------------------------------------ calcul

async function onSubmit(e) {
  e.preventDefault();
  clearError();

  const uid = getUid();
  if (!uid) {
    $("settingsPanel").classList.remove("hidden");
    showError("Commence par enregistrer ton uid Squadrats (en haut).");
    return;
  }
  const km = Number($("kmInput").value.replace(",", "."));
  if (!Number.isFinite(km) || km < 1 || km > 60) {
    showError("Distance invalide : entre 1 et 60 km.");
    return;
  }
  const pace = parsePace($("paceInput").value);
  if (!Number.isFinite(pace) || pace <= 0) {
    showError("Allure invalide (exemple : 5:30).");
    return;
  }
  const drive = Math.max(0, Number($("driveInput").value) || 0);
  const exact = $("exactKm").checked;
  const uberRaw = $("uberInput").value.trim();
  const uberSize = uberRaw ? Math.floor(Number(uberRaw)) : null;

  setPref("km", km);
  setPref("exact", exact);
  const noBack = $("noBack").checked;
  setPref("noBack", noBack);
  setPref("pace", $("paceInput").value);
  setPref("drive", drive);
  setPref("uber", uberRaw);

  const btn = $("goBtn");
  btn.disabled = true;
  $("results").classList.add("hidden");
  try {
    setProgress("Recherche de ton point de départ…");
    const start = await resolveStart();
    if (!start) {
      showError("Indique une adresse ou utilise « Ma position ».");
      return;
    }
    if (mode === "uber") await runUber({ uid, start, km, pace, uberSize, noBack });
    else await runYardinho({ uid, start, km, pace, drive, exact, noBack });
  } catch (err) {
    showError(err.message);
  } finally {
    setProgress("");
    btn.disabled = false;
  }
}

function plannedDistances(max) {
  const half = (v) => Math.round(v * 2) / 2;
  const list = [0.4, 0.7, 1].map((f) => half(max * f)).filter((d) => d >= 2 && d <= max);
  if (!list.includes(max) && max >= 1) list.push(max);
  return [...new Set(list)].sort((a, b) => a - b);
}

function failureDetails(plan) {
  return (plan.debug?.candidates || []).map((c) => c.error).filter((e) => e && !/écarté|plafond|biais/i.test(e));
}

async function runYardinho({ uid, start, km, pace, drive, exact, noBack }) {
  // 1) l'algorithme « meilleur rendement » (distance libre jusqu'au max), 2) quelques distances
  // fixes de comparaison. Avec « distance exacte » : un seul trajet à cette distance.
  const jobs = exact
    ? [{ km, bestRatio: false }]
    : [{ km, bestRatio: true }, ...plannedDistances(km).map((d) => ({ km: d, bestRatio: false }))];
  const options = [];
  const failures = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    setProgress(
      job.bestRatio
        ? `Recherche du trajet le plus rentable (jusqu'à ${fmtKm(job.km)})… Compte 30 à 60 secondes.`
        : `Trajet de comparaison ${i} sur ${jobs.length - 1} (${fmtKm(job.km)})… Compte 20 à 40 secondes.`
    );
    // inutile de recalculer une distance quasi identique à celle du meilleur rendement
    if (!job.bestRatio && options.some((o) => o.ratioBest && Math.abs(o.distanceKm - job.km) / job.km < 0.06)) continue;
    let plan;
    try {
      plan = await requestPlan({
        uid, start, paceMinPerKm: pace, targetKm: job.km, maxDriveMinutes: drive, marginMinutes: 0,
        noBacktrack: noBack, bestRatio: job.bestRatio
      });
    } catch (err) {
      if (!options.length) throw err;
      failures.push({ message: err.message });
      break;
    }
    if (plan.ok) {
      const o = fromYardinhoPlan(plan);
      if (job.bestRatio) {
        o.ratioBest = true;
        o.badges.unshift({ text: "⚡ Meilleur rendement trouvé", cls: "" });
      }
      options.push(o);
      renderYardinho(options, false);
    } else {
      failures.push(plan);
      if (["INVALID_UID", "NO_DATA", "BAD_REQUEST"].includes(plan.reason)) break; // inutile d'insister
    }
  }

  if (!options.length) {
    const f = failures[0] || {};
    showError(f.message || "Aucun trajet trouvé.", failures.flatMap(failureDetails));
    return;
  }
  renderYardinho(options, true);
  if (failures.length) {
    showError(`${failures.length} proposition(s) n'ont pas pu être calculées.`, failures.flatMap(failureDetails));
  }
}

function fromYardinhoPlan(plan) {
  const y = plan.yardinho || {};
  const connected = !!y.connectivityUsed;
  const distanceKm = plan.runRoute.distanceKm;
  const gain = connected ? y.growth : plan.newSquaresCount;
  return {
    kind: "yardinho",
    distanceKm,
    minutes: plan.timeBudget.runMinutesActual,
    gain,
    connected,
    perKm: gain / Math.max(distanceKm, 0.1),
    newSquares: plan.newSquaresCount,
    isolated: y.isolatedNew || 0,
    absorbed: y.absorbedOwned || 0,
    drive: plan.driveRoute ? plan.timeBudget.driveToMinutes : 0,
    runStart: plan.runStart,
    runRoute: plan.runRoute,
    driveRoute: plan.driveRoute,
    squaresPreview: plan.squaresPreview,
    gpx: plan.gpx,
    badges: plan.noBacktrack ? [{ text: "↺ Sans aller-retour", cls: "blue" }] : []
  };
}

function renderYardinho(options, final) {
  const list = options.slice().sort((a, b) => a.distanceKm - b.distanceKm);
  if (final && list.length > 1) {
    const bestRate = list.reduce((a, b) => (b.perKm > a.perKm ? b : a));
    const bestGain = list.reduce((a, b) => (b.gain > a.gain ? b : a));
    bestRate.badges.push({ text: "⭐ Le plus rentable par km", cls: "" });
    if (bestGain !== bestRate) bestGain.badges.push({ text: "🏆 Le plus gros gain", cls: "blue" });
    else bestRate.badges.push({ text: "🏆 Aussi le plus gros gain", cls: "blue" });
  }
  shown = list;
  const unit = list[0]?.connected ? "yardinho" : "nouvelles cases";
  $("resultsTitle").textContent = "Tes trajets pour agrandir ton yardinho";
  drawCards(list, (o) => `+${o.gain} ${unit}`, (o) => {
    const note = [];
    if (o.connected) {
      note.push(`${o.newSquares} nouvelles cases, dont ${o.newSquares - o.isolated} rattachées à ton yardinho`);
      if (o.absorbed) note.push(`${o.absorbed} case(s) déjà à toi raccrochées au passage`);
    } else {
      note.push("Pas de grand yardinho détecté autour du départ : on compte toutes les nouvelles cases.");
    }
    if (o.drive) note.push(`Départ en voiture : ${fmtDur(o.drive)} aller (point de départ de la course indiqué sur la carte)`);
    return note.join(". ") + ".";
  }, (o) => [
    ["Distance", fmtKm(o.distanceKm)],
    ["Durée", fmtDur(o.minutes)],
    ["Rendement", `${o.perKm.toFixed(1).replace(".", ",")} / km`],
    ["Nouvelles cases", String(o.newSquares)]
  ], "yardinho", final ? list.indexOf(list.reduce((a, b) => (b.perKm > a.perKm ? b : a))) : list.length - 1);
}

async function runUber({ uid, start, km, pace, uberSize, noBack }) {
  setProgress("Recherche du carré le plus proche de se compléter… Compte 20 à 60 secondes.");
  const plan = await requestUber({ uid, start, maxKm: km, currentUber: uberSize, paceMinPerKm: pace, noBacktrack: noBack });
  if (!plan.ok) {
    showError(plan.message || "Aucun trajet trouvé.");
    return;
  }

  const options = plan.options.map((o, i) => ({
    kind: "uber",
    ...o,
    minutes: o.runMinutes,
    badges: [
      ...(o.complete && i === 0 ? [{ text: "⚡ Le plus court", cls: "" }] : []),
      o.complete
        ? { text: `✓ Carré ${o.toSize}×${o.toSize} complété`, cls: "blue" }
        : { text: `⚠ Carré non complet : ${o.uncoveredCount} case(s) inaccessible(s)`, cls: "warn" },
      ...(noBack ? [{ text: "↺ Sans aller-retour", cls: "blue" }] : []),
      ...(o.overMax ? [{ text: "Plus long que ta distance max", cls: "warn" }] : [])
    ]
  }));
  shown = options;
  $("resultsTitle").textContent = `Ubersquadratinho ${plan.currentUber}×${plan.currentUber} → ${plan.targetSize}×${plan.targetSize}`;
  drawCards(options, (o) => `${o.fromSize}×${o.fromSize} → ${o.toSize}×${o.toSize}`, (o) =>
    o.complete
      ? `${o.missingCount} ${o.missingCount > 1 ? "cases à gagner" : "case à gagner"} pour compléter le carré, toutes traversées par le tracé.`
      : `${o.missingCount} cases à gagner, mais ${o.uncoveredCount} (en rouge sur la carte) n'ont pas de route accessible : ce trajet n'agrandira pas ton uber tant que ces cases ne sont pas faites.`,
  (o) => [
    ["Distance", fmtKm(o.distanceKm)],
    ["Durée", fmtDur(o.minutes)],
    ["Cases à gagner", String(o.missingCount)],
    ["Au total nouvelles", String(o.newSquaresCount)]
  ], "uber", 0);
}

// ------------------------------------------------------------------ cartes de résultats

const LEGENDS = {
  yardinho: [
    ["#f59e0b", "Nouvelles cases (yardinho +)"],
    ["#a855f7", "Nouvelles cases isolées"],
    ["#64748b", "Déjà à toi"],
    ["#16a34a", "Trajet"]
  ],
  uber: [
    ["#0ea5e9", "Cases à gagner"],
    ["#64748b", "Déjà à toi"],
    ["#16a34a", "Trajet"]
  ]
};

function drawCards(opts, titleOf, noteOf, statsOf, kind, selectedIndex) {
  const ul = $("options");
  ul.textContent = "";
  opts.forEach((o, i) => {
    const li = document.createElement("li");
    li.className = "option";
    li.dataset.i = String(i);

    const h = document.createElement("h3");
    h.textContent = titleOf(o);
    li.appendChild(h);

    if (o.badges.length) {
      const b = document.createElement("div");
      b.className = "badges";
      for (const badge of o.badges) {
        const s = document.createElement("span");
        s.className = `badge ${badge.cls}`;
        s.textContent = badge.text;
        b.appendChild(s);
      }
      li.appendChild(b);
    }

    const dl = document.createElement("dl");
    dl.className = "stats";
    for (const [label, value] of statsOf(o)) {
      const d = document.createElement("div");
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      d.append(dt, dd);
      dl.appendChild(d);
    }
    li.appendChild(dl);

    const p = document.createElement("p");
    p.className = "note";
    p.textContent = noteOf(o);
    li.appendChild(p);

    const actions = document.createElement("div");
    actions.className = "actions";
    const see = document.createElement("button");
    see.type = "button";
    see.className = "btn";
    see.textContent = "🗺 Voir sur la carte";
    see.addEventListener("click", () => select(i, true));
    const gpx = document.createElement("button");
    gpx.type = "button";
    gpx.className = "btn btn-primary";
    gpx.style.width = "auto";
    gpx.style.minHeight = "48px";
    gpx.textContent = "⬇ Télécharger le GPX";
    gpx.addEventListener("click", () => downloadGpx(o, kind));
    actions.append(see, gpx);

    if (typeof navigator.canShare === "function") {
      const file = gpxFile(o, kind);
      if (navigator.canShare({ files: [file] })) {
        const share = document.createElement("button");
        share.type = "button";
        share.className = "btn";
        share.textContent = "📤 Partager";
        share.addEventListener("click", () => navigator.share({ files: [file], title: "Trajet SquadGPX" }).catch(() => {}));
        actions.appendChild(share);
      }
    }
    li.appendChild(actions);
    ul.appendChild(li);
  });

  $("legend").textContent = "";
  for (const [color, label] of LEGENDS[kind]) {
    const s = document.createElement("span");
    const i = document.createElement("i");
    i.style.background = color;
    s.append(i, label);
    $("legend").appendChild(s);
  }

  $("results").classList.remove("hidden");
  select(Math.min(Math.max(selectedIndex, 0), opts.length - 1), false);
}

function select(i, scroll) {
  for (const li of document.querySelectorAll(".option")) li.classList.toggle("sel", li.dataset.i === String(i));
  const o = shown[i];
  if (!o) return;
  showOption(o);
  if (scroll) $("map").scrollIntoView({ behavior: "smooth", block: "center" });
}

function gpxFile(o, kind) {
  const name = `squadgpx-${kind}-${Math.round(o.distanceKm)}km.gpx`;
  return new File([o.gpx], name, { type: "application/gpx+xml" });
}
function downloadGpx(o, kind) {
  const file = gpxFile(o, kind);
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ------------------------------------------------------------------ démarrage

initSettings();
initForm();
initMap("map");
