import { Router } from "express";
import { planTrip } from "../services/planner.js";
import { config } from "../config.js";

export const planRouter = Router();

function parsePace(paceMinPerKm) {
  // Accepte soit un nombre (5.5), soit une chaîne "mm:ss" (5:30)
  if (typeof paceMinPerKm === "number") return paceMinPerKm;
  if (typeof paceMinPerKm === "string" && paceMinPerKm.includes(":")) {
    const [min, sec] = paceMinPerKm.split(":").map(Number);
    if (Number.isFinite(min) && Number.isFinite(sec)) return min + sec / 60;
  }
  const n = Number(paceMinPerKm);
  return Number.isFinite(n) ? n : NaN;
}

planRouter.post("/", async (req, res) => {
  const { uid, start, paceMinPerKm, totalMinutes, targetKm, marginMinutes, maxDriveMinutes, noBacktrack, bestRatio } = req.body || {};

  if (!uid || typeof uid !== "string") {
    return res.status(400).json({ ok: false, reason: "INVALID_UID", message: "uid Squadrats manquant" });
  }
  if (!start || !Number.isFinite(start.lat) || !Number.isFinite(start.lon)) {
    return res.status(400).json({ ok: false, reason: "BAD_REQUEST", message: "champ 'start' {lat,lon} requis" });
  }
  const pace = parsePace(paceMinPerKm);
  if (!Number.isFinite(pace) || pace <= 0) {
    return res.status(400).json({ ok: false, reason: "BAD_REQUEST", message: "allure invalide (attendu ex. 5.5 ou \"5:30\")" });
  }
  // Deux modes : « distance cible » (targetKm, prioritaire) ou « temps total » (totalMinutes).
  const hasKm = targetKm !== undefined && targetKm !== null && targetKm !== "";
  const km = hasKm ? Number(targetKm) : null;
  if (hasKm && (!Number.isFinite(km) || km <= 0)) {
    return res.status(400).json({ ok: false, reason: "BAD_REQUEST", message: "distance cible invalide (en km, ex. 12)" });
  }
  const total = Number(totalMinutes);
  if (!hasKm && (!Number.isFinite(total) || total <= 0)) {
    return res.status(400).json({ ok: false, reason: "BAD_REQUEST", message: "distance (km) ou temps total requis" });
  }
  const margin = Number.isFinite(Number(marginMinutes)) ? Number(marginMinutes) : config.defaultMarginMinutes;

  // Plafond de trajet voiture (aller) : 0 = « je pars à pied d'ici, point ».
  const rawDriveCap = Number(maxDriveMinutes);
  const driveCap = Number.isFinite(rawDriveCap) && rawDriveCap >= 0 ? rawDriveCap : config.defaultMaxDriveMinutes;

  try {
    const result = await planTrip({
      uid,
      start,
      paceMinPerKm: pace,
      totalMinutes: hasKm ? null : total,
      targetKm: km,
      noBacktrack: noBacktrack === true,
      bestRatio: bestRatio === true && hasKm,
      marginMinutes: margin,
      maxDriveMinutes: driveCap
    });
    res.json(result);
  } catch (err) {
    console.error("[squadgpx] Échec /api/plan :", err);
    res.status(500).json({ ok: false, reason: "INTERNAL_ERROR", message: `Erreur interne : ${err.message}` });
  }
});
