const mongoose = require("mongoose");
const { ObjectId } = mongoose.Types;
const collections = require("../config/collections");
const { writeAuditLog } = require("../services/audit-log.service");
const APP_TIME_ZONE = process.env.APP_TIME_ZONE || "Asia/Manila";

const normalizeAmount = (value) =>
  String(value ?? "")
    .replace(/,/g, "")
    .replace(/[^0-9.\-]/g, "")
    .trim();

const getTodayLogDate = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric"
  }).formatToParts(now);

  const dateParts = Object.fromEntries(
    parts
      .filter((part) => ["year", "month", "day"].includes(part.type))
      .map((part) => [part.type, part.value])
  );

  return `${dateParts.year}/${dateParts.month}/${dateParts.day}`;
};

const getActor = (req) => ({
  id: String(req?.user?.id || req?.user?._id || "").trim(),
  username: String(req?.user?.username || req?.user?.Username || "").trim(),
  name: String(req?.user?.name || req?.user?.Name || "").trim(),
  type: String(req?.user?.type || req?.user?.role || req?.user?.Type || "").trim().toUpperCase()
});

const getActorDisplay = (actor) =>
  actor.name || actor.username || actor.id || "admin";

const getAdminLogDate = (req) => {
  if (getActor(req).type !== "ADMIN" || req.body?.LogDate == null || req.body.LogDate === "") return undefined;

  const match = typeof req.body.LogDate === "string" &&
    req.body.LogDate.trim().match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/);
  if (!match) return null;
  const [, year, , month, day] = match;
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) return null;
  return `${year}/${Number(month)}/${Number(day)}`;
};

const buildExpenseAccessFilter = (actor, serverLogDate = getTodayLogDate()) => {
  if (actor.type === "ADMIN") {
    return {};
  }

  if (!actor.id) {
    return { _id: { $in: [] } };
  }

  const numericId = Number(actor.id);
  const ownerIds = Number.isSafeInteger(numericId) && String(numericId) === actor.id
    ? [actor.id, numericId]
    : [actor.id];

  return {
    $or: [
      { CreatedById: { $in: ownerIds } },
      { InChargeId: { $in: ownerIds } }
    ],
    ...(actor.type === "CASHIER" && { LogDate: serverLogDate })
  };
};

const buildExpensePayload = (body, req) => {
  const actor = getActor(req);
  const actorDisplay = getActorDisplay(actor);

  return {
    Name: String(body?.Name || "").trim(),
    Type: String(body?.Type || "").trim(),
    Amount: normalizeAmount(body?.Amount),
    Invoice: String(body?.Invoice || "").trim(),
    Docs: String(body?.Docs || "").trim(),
    TechnicianId: String(body?.TechnicianId || body?.technicianId || "").trim(),
    TechnicianName: String(body?.TechnicianName || body?.technicianName || "").trim(),
    CreatedBy: actorDisplay,
    CreatedById: actor.id
  };
};

const validateExpensePayload = (payload) => {
  if (String(payload.Type || "").trim().toUpperCase() !== "CASH ADVANCE") {
    return "";
  }

  if (!payload.TechnicianId || !payload.TechnicianName) {
    return "Cash Advance expenses require a selected technician.";
  }

  return "";
};

exports.getExpenses = async (req, res) => {
  try {
    const serverLogDate = getTodayLogDate();
    const filter = buildExpenseAccessFilter(getActor(req), serverLogDate);
    const collection = mongoose.connection.db.collection(collections.expense);
    if (req.query.page === undefined) {
      const rows = await collection.find(filter).sort({ createdAt: -1, LogDate: -1 }).toArray();
      return res.json(rows);
    }

    const page = Number(req.query.page);
    const pageSize = 50;
    const offset = page * pageSize;
    const search = String(req.query.search || "").trim();
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(offset) || search.length > 200) {
      return res.status(400).json({ error: "Invalid expense page or search." });
    }

    if (search) {
      const fields = ["Name", "Type", "Invoice", "LogDate", "CreatedBy", "InCharge", "Amount", "TechnicianName"];
      const searchValues = fields.map((field) => ({
        $convert: { input: "$" + field, to: "string", onError: "", onNull: "" }
      }));
      filter.$expr = {
        $regexMatch: {
          input: { $concat: searchValues.flatMap((value, index) => index ? [" ", value] : [value]) },
          regex: search.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&"),
          options: "i"
        }
      };
    }

    const rows = await collection.find(filter)
      .sort({ createdAt: -1, LogDate: -1, _id: -1 })
      .skip(offset)
      .limit(pageSize + 1)
      .maxTimeMS(15_000)
      .toArray();

    return res.json({ rows: rows.slice(0, pageSize), hasNextPage: rows.length > pageSize, serverLogDate });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.createExpense = async (req, res) => {
  try {
    const recordedAt = new Date();
    const adminLogDate = getAdminLogDate(req);
    if (adminLogDate === null) return res.status(400).json({ error: "Enter a valid expense date." });
    const payload = {
      ...buildExpensePayload(req.body, req),
      LogDate: adminLogDate || getTodayLogDate(recordedAt),
      createdAt: recordedAt,
      updatedAt: recordedAt
    };
    const validationError = validateExpensePayload(payload);

    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const result = await mongoose.connection.db
      .collection(collections.expense)
      .insertOne(payload);

    const savedRow = {
      _id: result.insertedId,
      ...payload
    };

    res.status(201).json(savedRow);

    await writeAuditLog({
      req,
      module: "EXPENSE",
      action: "CREATE",
      targetType: "EXPENSE",
      targetId: result.insertedId,
      status: "SUCCESS",
      summary: "Expense record created.",
      values: payload
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateExpense = async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid expense id." });
    }

    const collection = mongoose.connection.db.collection(collections.expense);
    const filter = {
      $and: [{ _id: new ObjectId(id) }, buildExpenseAccessFilter(getActor(req))]
    };
    const existing = await collection.findOne(filter);
    if (!existing) {
      return res.status(404).json({ error: "Expense not found." });
    }

    const adminLogDate = getAdminLogDate(req);
    if (adminLogDate === null) return res.status(400).json({ error: "Enter a valid expense date." });
    const payload = {
      ...buildExpensePayload(req.body, req),
      ...(adminLogDate && { LogDate: adminLogDate }),
      updatedAt: new Date()
    };
    const validationError = validateExpensePayload(payload);

    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const result = await collection.updateOne(filter, {
      $set: payload,
      $unset: {
        InCharge: "",
        InChargeId: ""
      }
    });
    if (!result.matchedCount) {
      return res.status(404).json({ error: "Expense not found." });
    }

    res.json({
      _id: id,
      ...existing,
      ...payload
    });

    await writeAuditLog({
      req,
      module: "EXPENSE",
      action: "UPDATE",
      targetType: "EXPENSE",
      targetId: id,
      status: "SUCCESS",
      summary: "Expense record updated.",
      values: payload
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid expense id." });
    }

    const existing = await mongoose.connection.db
      .collection(collections.expense)
      .findOne({ _id: new ObjectId(id) });

    if (!existing) {
      return res.status(404).json({ error: "Expense not found." });
    }

    await mongoose.connection.db
      .collection(collections.expense)
      .deleteOne({ _id: new ObjectId(id) });

    res.json({ success: true });

    await writeAuditLog({
      req,
      module: "EXPENSE",
      action: "DELETE",
      targetType: "EXPENSE",
      targetId: id,
      status: "SUCCESS",
      summary: "Expense record deleted.",
      values: existing
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
