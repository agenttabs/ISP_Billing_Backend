const { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } = require("node:crypto");
const mongoose = require("mongoose");

const STATE_ID = "active-sms-gateway";
const CLAIM_MS = 60_000;
const SEND_RESULT_MS = 120_000;
const RESULT_STATUSES = ["SENT", "FAILED", "UNKNOWN"];
const DAY_MS = 24 * 60 * 60 * 1000;
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_RETENTION_DAYS = 3650;
const validRetentionDays = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_RETENTION_DAYS;

const settings = () => mongoose.connection.db.collection("SmsGatewayState");
const jobs = () => mongoose.connection.db.collection("SmsGatewayJobs");
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

const readState = () => settings().findOne({ _id: STATE_ID });

function tokenEncryptionKey() {
  const secret = process.env.SMS_GATEWAY_TOKEN_SECRET || process.env.JWT_SECRET_KEY;
  if (!secret) {
    throw new Error("Configure SMS_GATEWAY_TOKEN_SECRET or JWT_SECRET_KEY to save a viewable device token.");
  }
  return Buffer.from(hkdfSync("sha256", secret, "", "isp-billing/android-device-token/v1", 32));
}

function encryptToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64")).join(".");
}

exports.getDeviceToken = async () => {
  const state = await readState();
  if (!state?.deviceTokenHash) return { configured: false, token: null };
  if (!state.deviceTokenEncrypted) return { configured: true, token: null };

  const key = tokenEncryptionKey();
  try {
    const [iv, tag, ciphertext] = state.deviceTokenEncrypted.split(".").map((part) => Buffer.from(part, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const token = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return { configured: true, token: hashToken(token) === state.deviceTokenHash ? token : null };
  } catch {
    return { configured: true, token: null };
  }
};

exports.saveExistingDeviceToken = async (value) => {
  const token = typeof value === "string" ? value.trim() : "";
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const result = await settings().updateOne(
    { _id: STATE_ID, deviceTokenHash: hashToken(token) },
    { $set: { deviceTokenEncrypted: encryptToken(token) } }
  );
  return result.matchedCount === 1;
};

exports.getProvider = async () => (await readState())?.provider || "ZITASMS";

exports.getRetentionDays = async () => {
  const value = (await readState())?.retentionDays;
  return validRetentionDays(value) ? value : 0;
};

exports.setRetentionDays = async (retentionDays) => {
  if (!validRetentionDays(retentionDays)) return false;
  await settings().updateOne(
    { _id: STATE_ID },
    { $set: { retentionDays }, $setOnInsert: { provider: "ZITASMS" } },
    { upsert: true }
  );
  return true;
};

exports.deleteExpiredHistory = async () => {
  const days = await exports.getRetentionDays();
  if (days === 0) return 0;

  const cutoff = new Date(Date.now() - days * DAY_MS);
  const result = await jobs().deleteMany({
    status: { $in: RESULT_STATUSES },
    $or: [
      { reportedAt: { $lt: cutoff } },
      { reportedAt: null, createdAt: { $lt: cutoff } }
    ]
  });
  return result.deletedCount;
};

exports.startSmsHistoryCleanup = () => {
  const clean = () => exports.deleteExpiredHistory().catch((error) => {
    console.error("Android SMS history cleanup failed:", error.message);
  });
  void clean();
  setInterval(clean, 60 * 60 * 1000).unref();
};

exports.getProviderSettings = async () => {
  const state = await readState();
  return { provider: state?.provider || "ZITASMS", androidConfigured: Boolean(state?.deviceTokenHash) };
};

exports.setProvider = async (provider) => {
  const result = await settings().updateOne(
    provider === "ANDROID" ? { _id: STATE_ID, deviceTokenHash: { $exists: true } } : { _id: STATE_ID },
    { $set: { provider } },
    { upsert: provider === "ZITASMS" }
  );
  return result.matchedCount > 0 || result.upsertedCount > 0;
};

exports.issueDeviceToken = async () => {
  const token = randomBytes(32).toString("hex");
  await settings().updateOne(
    { _id: STATE_ID },
    {
      $set: { deviceTokenHash: hashToken(token), deviceTokenEncrypted: encryptToken(token) },
      $setOnInsert: { provider: "ZITASMS" }
    },
    { upsert: true }
  );
  return token;
};

exports.authenticateDevice = async (req, res, next) => {
  const match = /^Bearer ([0-9a-f]{64})$/i.exec(req.get("Authorization") || "");
  if (!match) return res.status(401).json({ error: "Gateway device token required." });

  try {
    const state = await readState();
    const expected = state?.deviceTokenHash;
    if (!expected || !timingSafeEqual(Buffer.from(hashToken(match[1]), "hex"), Buffer.from(expected, "hex"))) {
      return res.status(401).json({ error: "Invalid gateway device token." });
    }

    if (!state.deviceTokenEncrypted && (process.env.SMS_GATEWAY_TOKEN_SECRET || process.env.JWT_SECRET_KEY)) {
      try {
        await settings().updateOne(
          { _id: STATE_ID, deviceTokenHash: expected, deviceTokenEncrypted: { $exists: false } },
          { $set: { deviceTokenEncrypted: encryptToken(match[1]) } }
        );
      } catch {
        console.error("Could not save the Android pairing token for admin viewing.");
      }
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

exports.enqueue = async ({ recipient, message }) => {
  const number = String(recipient || "").replace(/[\s()\-]/g, "").replace(/^\+?63(9\d{9})$/, "0$1");
  const text = String(message || "").trim();
  if (!/^\+?[0-9]{7,15}$/.test(number) || !text || text.length > 1600) {
    return { sent: false, reason: "Enter a valid phone number and a message of up to 1,600 characters." };
  }
  if (!(await readState())?.deviceTokenHash) {
    return { sent: false, reason: "Pair an Android gateway phone before queueing an SMS." };
  }

  const result = await jobs().insertOne({
    recipient: number,
    message: text,
    status: "QUEUED",
    createdAt: new Date()
  });
  const jobId = String(result.insertedId);
  return {
    sent: true,
    queued: true,
    jobId,
    recipient: number,
    message: text,
    parsedResponse: { status: "queued", jobId }
  };
};

exports.claim = async () => {
  const now = new Date();
  const claim = randomBytes(24).toString("hex");
  const job = await jobs().findOneAndUpdate(
    { $or: [{ status: "QUEUED" }, { status: "CLAIMED", claimExpiresAt: { $lte: now } }] },
    { $set: { status: "CLAIMED", claim, claimExpiresAt: new Date(now.getTime() + CLAIM_MS) } },
    { sort: { _id: 1 }, returnDocument: "after", includeResultMetadata: false }
  );
  return job && { id: String(job._id), claim, number: job.recipient, message: job.message };
};

const getJobId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)
  ? new mongoose.Types.ObjectId(value)
  : null;
const isClaim = (value) => typeof value === "string" && /^[0-9a-f]{48}$/.test(value);

exports.start = async (id, claim) => {
  const _id = getJobId(id);
  if (!_id || !isClaim(claim)) return false;

  const now = new Date();
  const result = await jobs().updateOne(
    { _id, claim, status: "CLAIMED", claimExpiresAt: { $gt: now } },
    { $set: { status: "SENDING", startedAt: now }, $unset: { claimExpiresAt: "" } }
  );
  return result.matchedCount > 0;
};

exports.report = async (id, claim, status) => {
  const _id = getJobId(id);
  if (!_id || !isClaim(claim) || !RESULT_STATUSES.includes(status)) return false;

  const collection = jobs();
  const result = await collection.updateOne(
    { _id, claim, status: { $in: ["SENDING", "UNKNOWN"].filter((previous) => previous !== status) } },
    { $set: { status, reportedAt: new Date() } }
  );
  if (result.matchedCount > 0) return true;

  // A repeated acknowledgement should not change when Billing first recorded it.
  return Boolean(await collection.findOne({ _id, claim, status }, { projection: { _id: 1 } }));
};

exports.resendJob = async (id, requestId) => {
  const originalId = getJobId(id);
  const copyId = getJobId(requestId);
  if (!originalId || !copyId || String(originalId) === String(copyId)) {
    return { code: 400, error: "Invalid SMS resend request." };
  }

  const collection = jobs();
  const copyFilter = { _id: copyId, resendOf: originalId };
  if (await collection.findOne(copyFilter, { projection: { _id: 1 } })) {
    return { id: String(copyId) };
  }

  const original = await collection.findOne({ _id: originalId }, {
    projection: { recipient: 1, message: 1, status: 1 }
  });
  if (!original) return { code: 404, error: "SMS record not found." };
  if (!RESULT_STATUSES.includes(original.status)) {
    return { code: 409, error: "Wait for the current send to finish before resending." };
  }
  if (!(await readState())?.deviceTokenHash) {
    return { code: 409, error: "Pair an Android gateway phone before resending." };
  }

  try {
    await collection.insertOne({
      _id: copyId,
      resendOf: originalId,
      recipient: original.recipient,
      message: original.message,
      status: "QUEUED",
      createdAt: new Date()
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    if (!await collection.findOne(copyFilter, { projection: { _id: 1 } })) {
      return { code: 409, error: "The resend could not be queued with this request ID." };
    }
  }
  return { id: String(copyId) };
};

const manilaDay = (date) => {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const utcDay = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(utcDay.getTime()) || utcDay.toISOString().slice(0, 10) !== date ||
      utcDay.getUTCFullYear() < 1) return null;
  return new Date(utcDay.getTime() - MANILA_OFFSET_MS);
};

exports.listJobs = async ({ before, from, to, page, search, status }) => {
  const pageSize = 30;
  const cursor = before === undefined ? null : getJobId(before);
  if (before !== undefined && !cursor) return null;

  const numbered = page !== undefined;
  if (numbered && (cursor || typeof page !== "string" || !/^[1-9]\d*$/.test(page) ||
      !Number.isSafeInteger(Number(page)))) return null;
  if (search !== undefined && (typeof search !== "string" || search.length > 1600)) return null;
  if (status !== undefined && status !== "SENT") return null;

  const start = from === undefined ? null : manilaDay(from);
  const end = to === undefined ? null : manilaDay(to);
  if ((from !== undefined && !start) || (to !== undefined && !end) || (start && end && start > end)) {
    return null;
  }

  const filter = cursor ? { _id: { $lt: cursor } } : {};
  if (start || end) {
    filter.createdAt = {
      ...(start ? { $gte: start } : {}),
      ...(end ? { $lt: new Date(end.getTime() + DAY_MS) } : {})
    };
  }
  const term = search?.trim();
  if (term) {
    const match = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    filter.$or = [{ recipient: match }, { message: match }];
  }
  if (status) filter.status = status;

  const collection = jobs();
  const totalPages = numbered ? Math.ceil(await collection.countDocuments(filter) / pageSize) : 0;
  const currentPage = numbered ? Math.min(Number(page), Math.max(1, totalPages)) : 1;
  const records = await collection.find(filter, {
    projection: { recipient: 1, message: 1, status: 1, createdAt: 1, startedAt: 1, claimExpiresAt: 1, reportedAt: 1 }
  }).sort({ _id: -1 }).skip((currentPage - 1) * pageSize).limit(numbered ? pageSize : pageSize + 1).toArray();

  const now = Date.now();
  const rows = records.slice(0, pageSize).map((job) => {
    let status = job.status;
    if (status === "SENDING" && now - new Date(job.startedAt).getTime() > SEND_RESULT_MS) {
      status = "UNKNOWN";
    } else if (status === "CLAIMED" && new Date(job.claimExpiresAt).getTime() <= now) {
      status = "QUEUED";
    }

    return {
      id: String(job._id),
      recipient: job.recipient,
      message: job.message,
      status,
      createdAt: job.createdAt,
      sentAt: status === "SENT" ? job.reportedAt || null : null,
      canResend: RESULT_STATUSES.includes(job.status)
    };
  });

  if (numbered) return { rows, page: currentPage, totalPages };
  return { rows, nextCursor: records.length > pageSize ? rows[rows.length - 1].id : null };
};
