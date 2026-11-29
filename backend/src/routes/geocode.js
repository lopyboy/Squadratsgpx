import { Router } from "express";
import { geocode } from "../services/geocodeClient.js";

export const geocodeRouter = Router();

geocodeRouter.post("/", async (req, res) => {
  const { address } = req.body || {};
  if (!address || typeof address !== "string") {
    return res.status(400).json({ error: "champ 'address' requis" });
  }
  try {
    const result = await geocode(address);
    if (!result) return res.status(404).json({ error: "Adresse introuvable" });
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: `Échec du géocodage : ${err.message}` });
  }
});
