import { Router } from "express";
import { route as routeValhalla } from "../services/routingClient.js";

export const routeRouter = Router();

function validatePoints(points) {
  return Array.isArray(points) && points.length >= 2 &&
    points.every((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
}

routeRouter.post("/drive", async (req, res) => {
  const { points } = req.body || {};
  if (!validatePoints(points)) return res.status(400).json({ error: "champ 'points' invalide (>= 2 requis)" });
  try {
    res.json(await routeValhalla("auto", points));
  } catch (err) {
    res.status(502).json({ error: `Échec du routage voiture : ${err.message}` });
  }
});

routeRouter.post("/foot", async (req, res) => {
  const { points } = req.body || {};
  if (!validatePoints(points)) return res.status(400).json({ error: "champ 'points' invalide (>= 2 requis)" });
  try {
    res.json(await routeValhalla("pedestrian", points));
  } catch (err) {
    res.status(502).json({ error: `Échec du routage piéton : ${err.message}` });
  }
});
