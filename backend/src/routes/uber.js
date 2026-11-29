import { Router } from "express";
import { planUber } from "../services/uberPlanner.js";

export const uberRouter = Router();

uberRouter.post("/", async (req, res) => {
  const { uid, start, maxKm, currentUber, paceMinPerKm, noBacktrack } = req.body || {};
  if (!uid || typeof uid !== "string") {
    return res.status(400).json({ ok: false, reason: "INVALID_UID", message: "uid Squadrats manquant" });
  }
  if (!start || !Number.isFinite(start.lat) || !Number.isFinite(start.lon)) {
    return res.status(400).json({ ok: false, reason: "BAD_REQUEST", message: "champ 'start' {lat,lon} requis" });
  }
  const km = maxKm === undefined || maxKm === null || maxKm === "" ? 15 : Number(maxKm);
  const uber = currentUber === undefined || currentUber === null || currentUber === "" ? null : Number(currentUber);
  const pace = Number(paceMinPerKm);
  try {
    res.json(await planUber({
      uid,
      start,
      maxKm: km,
      currentUber: Number.isFinite(uber) ? uber : null,
      paceMinPerKm: Number.isFinite(pace) && pace > 0 ? pace : 5.5,
      noBacktrack: noBacktrack === true
    }));
  } catch (err) {
    console.error("[squadgpx] Échec /api/uber :", err);
    res.status(500).json({ ok: false, reason: "INTERNAL_ERROR", message: `Erreur interne : ${err.message}` });
  }
});
