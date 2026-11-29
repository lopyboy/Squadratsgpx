import express from "express";
import cors from "cors";
import { config } from "./config.js";
import { geocodeRouter } from "./routes/geocode.js";
import { squadratsVerifyRouter } from "./routes/squadratsVerify.js";
import { routeRouter } from "./routes/route.js";
import { planRouter } from "./routes/plan.js";
import { uberRouter } from "./routes/uber.js";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const app = express();
app.use(cors());
app.use(express.json());

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.use("/api/geocode", geocodeRouter);
app.use("/api/squadrats/verify", squadratsVerifyRouter);
app.use("/api/route", routeRouter);
app.use("/api/plan", planRouter);
app.use("/api/uber", uberRouter);

// Un seul serveur : si le frontend a été construit (frontend/dist), on le sert ici, donc une
// seule commande et une seule adresse (et accessible depuis le téléphone sur le même Wi-Fi).
const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../frontend/dist");
const hasFrontend = fs.existsSync(path.join(distDir, "index.html"));
if (hasFrontend) app.use(express.static(distDir));

app.use((err, _req, res, _next) => {
  console.error("[squadgpx] Erreur non gérée :", err);
  res.status(500).json({ ok: false, reason: "INTERNAL_ERROR", message: err.message });
});

app.listen(config.port, () => {
  console.log(`[squadgpx] backend en écoute sur http://localhost:${config.port}`);
  if (hasFrontend) {
    console.log(`[squadgpx] ouvre : http://localhost:${config.port}`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list || []) {
        if (n.family === "IPv4" && !n.internal) console.log(`[squadgpx] depuis ton téléphone (même Wi-Fi) : http://${n.address}:${config.port}`);
      }
    }
  } else {
    console.log("[squadgpx] frontend non construit : lance le frontend séparément (cd frontend && npm run dev).");
  }
});
