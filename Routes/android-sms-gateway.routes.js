const express = require("express");
const { protect, authorize } = require("../middleware/auth.middleware");
const gateway = require("../services/android-sms-gateway.service");

const router = express.Router();
const admin = [protect, authorize("ADMIN")];

const handle = (callback) => async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    return await callback(req, res);
  } catch (error) {
    return next(error);
  }
};

router.get("/provider", ...admin, handle(async (_req, res) => res.json(await gateway.getProviderSettings())));
router.put("/provider", ...admin, handle(async (req, res) => {
  const { provider } = req.body ?? {};
  if (provider !== "ZITASMS" && provider !== "ANDROID") {
    return res.status(400).json({ error: "Select ZitaSMS or the Android gateway." });
  }
  if (!await gateway.setProvider(provider)) {
    return res.status(409).json({ error: "Generate an Android device token first." });
  }
  return res.json(await gateway.getProviderSettings());
}));

router.get("/token", ...admin, handle(async (_req, res) => res.json(await gateway.getDeviceToken())));
router.put("/token", ...admin, handle(async (req, res) => {
  if (!await gateway.saveExistingDeviceToken(req.body?.token)) {
    return res.status(400).json({ error: "The token does not match the current Android device token." });
  }
  return res.status(204).end();
}));
router.post("/token", ...admin, handle(async (_req, res) => res.json({ token: await gateway.issueDeviceToken() })));
router.get("/jobs", ...admin, handle(async (req, res) => {
  const { before, from, to } = req.query;
  const page = await gateway.listJobs(before, from, to);
  if (!page) return res.status(400).json({ error: "Invalid SMS history date range or page." });
  return res.json(page);
}));
router.get("/retention", ...admin, handle(async (_req, res) => {
  return res.json({ retentionDays: await gateway.getRetentionDays() });
}));
router.put("/retention", ...admin, handle(async (req, res) => {
  const { retentionDays } = req.body ?? {};
  if (!await gateway.setRetentionDays(retentionDays)) {
    return res.status(400).json({ error: "Enter a whole number from 0 to 3650." });
  }
  const deleted = await gateway.deleteExpiredHistory();
  return res.json({ retentionDays, deleted });
}));
router.post("/jobs/:id/resend", ...admin, handle(async (req, res) => {
  const result = await gateway.resendJob(req.params.id, req.body?.requestId);
  if (!result.id) return res.status(result.code).json({ error: result.error });
  return res.status(202).json({ id: result.id, status: "QUEUED" });
}));
router.post("/test", ...admin, handle(async (req, res) => {
  const { number, message } = req.body ?? {};
  const result = await gateway.enqueue({ recipient: number, message });
  if (!result.queued) return res.status(400).json({ error: result.reason });
  return res.status(202).json({ id: result.jobId, status: "QUEUED" });
}));

router.get("/health", gateway.authenticateDevice, handle(async (_req, res) => {
  return res.json({ service: "android-sms-gateway", status: "ok" });
}));

router.post("/claim", gateway.authenticateDevice, handle(async (_req, res) => {
  const job = await gateway.claim();
  return job ? res.json(job) : res.status(204).end();
}));
router.post("/jobs/:id/start", gateway.authenticateDevice, handle(async (req, res) => {
  if (!await gateway.start(req.params.id, req.body?.claim)) {
    return res.status(409).json({ error: "SMS claim is no longer available." });
  }
  return res.status(204).end();
}));
router.post("/jobs/:id/result", gateway.authenticateDevice, handle(async (req, res) => {
  if (!await gateway.report(req.params.id, req.body?.claim, req.body?.status)) {
    return res.status(409).json({ error: "This SMS result does not match an active send." });
  }
  return res.status(204).end();
}));

module.exports = router;
