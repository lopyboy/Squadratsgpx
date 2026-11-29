import { Router } from "express";
import { verifyUid } from "../services/squadratsClient.js";

export const squadratsVerifyRouter = Router();

squadratsVerifyRouter.post("/", async (req, res) => {
  const { uid } = req.body || {};
  const result = await verifyUid(uid);
  res.json(result);
});
