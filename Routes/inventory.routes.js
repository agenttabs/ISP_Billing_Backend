const express = require("express");
const mongoose = require("mongoose");
const collections = require("../config/collections");
const { protect, authorize } = require("../middleware/auth.middleware");

const router = express.Router();
const modems = () => mongoose.connection.db.collection(collections.inventoryModems);
const supplies = () => mongoose.connection.db.collection(collections.inventorySupplies);
const staff = [protect, authorize("ADMIN", "CASHIER")];
const supplyUnits = ["piece", "meter", "box", "roll", "pack", "set"];
const maximumStock = 1_000_000_000_000;
const issueEditWindowMs = 24 * 60 * 60 * 1000;
const modemReleaseLimit = 50;
const modemReleaseFields = { technicianId: "", technicianName: "", releasedBy: "", releasedAt: "", releaseRequestId: "" };
const editDeadline = (issuedAt) => new Date(new Date(issuedAt).getTime() + issueEditWindowMs);

const readCode = (value) => {
  if (typeof value !== "string") return null;
  const code = value.trim();
  return /^[ -~]{1,128}$/.test(code) && /[A-Za-z0-9]/.test(code) ? code : null;
};
const staffName = (user) => user.username || user.name || String(user.id || "");
const readQuantity = (value) => (
  typeof value === "number" && Number.isFinite(value) && value >= 0 &&
    value <= maximumStock / 1000 && Number(value.toFixed(3)) === value
    ? Math.round(value * 1000)
    : null
);
const supplyView = ({ code, name, unit, quantityMilli }) => ({
  code, name, unit, quantity: quantityMilli / 1000
});

const activeTechnicians = async () => {
  const users = await mongoose.connection.db.collection(collections.credentials)
    .find({}, { projection: { ID: 1, Name: 1, Username: 1, Type: 1, Status: 1 } }).toArray();
  return users.filter((user) => (
    String(user.ID ?? "").trim() &&
    ["TECHNICIAN", "EMPLOYEE"].includes(String(user.Type || "").trim().toUpperCase()) &&
    (String(user.Status ?? "").trim().toUpperCase() || "ACTIVE") === "ACTIVE"
  )).map((user) => ({
    id: String(user.ID).trim(),
    name: String(user.Name || user.Username || user.ID).trim()
  })).sort((a, b) => a.name.localeCompare(b.name));
};

router.get("/inventory/summary", ...staff, async (_req, res) => {
  const [modemRows, units] = await Promise.all([
    modems().aggregate([
      { $group: {
        _id: null,
        total: { $sum: 1 },
        released: { $sum: { $cond: [{ $ifNull: ["$releasedAt", false] }, 1, 0] } },
        broken: { $sum: { $cond: [{ $ifNull: ["$brokenAt", false] }, 1, 0] } }
      } }
    ]).toArray(),
    supplies().aggregate([
      { $group: {
        _id: "$unit",
        itemTypes: { $sum: 1 },
        officeMilli: { $sum: "$quantityMilli" },
        technicianMilli: { $sum: { $sum: { $map: {
          input: { $objectToArray: { $ifNull: ["$technicianStock", {}] } },
          as: "holding",
          in: "$$holding.v.quantityMilli"
        } } } }
      } },
      { $sort: { _id: 1 } }
    ]).toArray()
  ]);
  const modem = modemRows[0] || { total: 0, released: 0, broken: 0 };
  return res.json({
    modems: modem.total,
    modemsInOffice: modem.total - modem.released,
    modemsWithTechnicians: modem.released - modem.broken,
    modemsBroken: modem.broken,
    supplyTypes: units.reduce((total, row) => total + row.itemTypes, 0),
    supplyUnits: units.map((row) => ({
      unit: row._id,
      inOffice: row.officeMilli / 1000,
      withTechnicians: row.technicianMilli / 1000
    }))
  });
});

router.get("/inventory/modems", ...staff, async (req, res) => {
  const projection = { _id: 0, releaseRequestId: 0, cancelledReleaseRequestIds: 0, lastRepair: 0 };
  if (req.query.serial === undefined) {
    const rows = await modems().find({}, { projection })
      .sort({ receivedAt: -1, _id: 1 }).limit(30).toArray();
    return res.json(rows);
  }

  const serial = readCode(req.query.serial);
  if (!serial) return res.status(400).json({ error: "Enter a valid modem serial number." });

  const modem = await modems().findOne({ _id: serial.toUpperCase() }, { projection });
  if (!modem) return res.status(404).json({ error: "No modem found with that serial number." });
  return res.json(modem);
});

router.post("/inventory/modems", ...staff, async (req, res) => {
  const serial = readCode(req.body?.serial);
  const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
  if (!serial || !model || model.length > 100) {
    return res.status(400).json({ error: "Enter the modem model and a valid serial number." });
  }

  const modem = {
    serial,
    model,
    receivedAt: new Date(),
    receivedBy: staffName(req.user)
  };

  try {
    await modems().insertOne({ _id: serial.toUpperCase(), ...modem });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: "A modem with that serial number is already in inventory." });
    }
    throw error;
  }
  return res.status(201).json(modem);
});

router.delete("/inventory/modems", protect, authorize("ADMIN"), async (req, res) => {
  const serial = readCode(req.query.serial);
  const receivedAt = typeof req.query.receivedAt === "string" ? new Date(req.query.receivedAt) : null;
  if (!serial || !receivedAt || !Number.isFinite(receivedAt.getTime())) {
    return res.status(400).json({ error: "Select a valid modem receipt to delete." });
  }

  const collection = modems();
  const id = serial.toUpperCase();
  const result = await collection.deleteOne({ _id: id, receivedAt, releasedAt: { $exists: false } });
  if (result.deletedCount) return res.status(204).end();

  const current = await collection.findOne({ _id: id }, { projection: { releasedAt: 1 } });
  if (!current) return res.status(404).json({ error: "This modem has already been removed." });
  if (current.releasedAt !== undefined) {
    return res.status(409).json({ error: "This modem has already been released to a technician." });
  }
  return res.status(409).json({ error: "This receipt changed. Refresh the list and select the modem again." });
});

router.get("/inventory/modems/available", ...staff, async (req, res) => {
  const { search = "", page = "1" } = req.query;
  if (typeof search !== "string" || search.length > 128 ||
      typeof page !== "string" || !/^[1-9]\d{0,4}$/.test(page)) {
    return res.status(400).json({ error: "Invalid modem search or page." });
  }

  const filter = { releasedAt: { $exists: false } };
  const term = search.trim();
  if (term) {
    const match = { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    filter.$or = [{ serial: match }, { model: match }];
  }
  const pageSize = 30;
  const rows = await modems().find(filter, { projection: { _id: 0, serial: 1, model: 1 } })
    .sort({ _id: 1 }).skip((Number(page) - 1) * pageSize).limit(pageSize + 1).toArray();
  return res.json({ rows: rows.slice(0, pageSize), hasNext: rows.length > pageSize });
});

router.get("/inventory/modems/release", ...staff, async (req, res) => {
  const brokenOnly = req.query.status === "broken";
  const filter = brokenOnly
    ? { brokenAt: { $exists: true } }
    : { releasedAt: { $exists: true }, brokenAt: { $exists: false } };
  const query = modems().find(filter, {
    projection: { _id: 0, releaseRequestId: 0, cancelledReleaseRequestIds: 0, lastRepair: 0 }
  });
  const historyQuery = brokenOnly
    ? query.sort({ brokenAt: -1, _id: 1 })
    : query.sort({ releasedAt: -1, _id: 1 }).limit(30);
  const [technicians, history] = await Promise.all([
    activeTechnicians(),
    historyQuery.toArray()
  ]);
  return res.json({ technicians, history });
});

router.delete("/inventory/modems/release", protect, authorize("ADMIN"), async (req, res) => {
  const serial = readCode(req.query.serial);
  const releasedAt = typeof req.query.releasedAt === "string" ? new Date(req.query.releasedAt) : null;
  if (!serial || !releasedAt || !Number.isFinite(releasedAt.getTime())) {
    return res.status(400).json({ error: "Select a valid modem release to delete." });
  }

  const collection = modems();
  const release = await collection.findOne({ _id: serial.toUpperCase(), releasedAt }, {
    projection: { releaseRequestId: 1 }
  });
  if (!release) return res.status(409).json({ error: "This release changed. Refresh the list and try again." });

  const { releaseRequestId } = release;
  const result = await collection.updateOne(
    {
      _id: release._id, releasedAt, releaseRequestId: releaseRequestId ?? { $exists: false },
      brokenAt: { $exists: false }
    },
    {
      $unset: modemReleaseFields,
      ...(releaseRequestId ? { $addToSet: { cancelledReleaseRequestIds: releaseRequestId } } : {})
    }
  );
  if (result.matchedCount) return res.status(204).end();
  return res.status(409).json({ error: "This release changed. Refresh the list and try again." });
});

router.patch("/inventory/modems/release/broken", protect, authorize("ADMIN"), async (req, res) => {
  const { serial: input, releasedAt: releasedAtValue, brokenAt: brokenAtValue } = req.body ?? {};
  const serial = readCode(input);
  const releasedAt = typeof releasedAtValue === "string" ? new Date(releasedAtValue) : null;
  const restoring = brokenAtValue !== undefined;
  const brokenAt = typeof brokenAtValue === "string" ? new Date(brokenAtValue) : null;
  if (!serial || !releasedAt || !Number.isFinite(releasedAt.getTime()) ||
      (restoring && (!brokenAt || !Number.isFinite(brokenAt.getTime())))) {
    return res.status(400).json({ error: "Select a valid modem release to update." });
  }

  const collection = modems();
  const filter = { _id: serial.toUpperCase(), releasedAt, brokenAt: restoring ? brokenAt : { $exists: false } };
  let update = { $set: { brokenAt: new Date(), brokenBy: staffName(req.user) } };
  if (restoring) {
    const release = await collection.findOne(filter, {
      projection: { releaseRequestId: 1, technicianId: 1, technicianName: 1, releasedBy: 1, brokenBy: 1 }
    });
    if (!release) return res.status(409).json({ error: "This return changed. Refresh the list and try again." });

    const { releaseRequestId, technicianId, technicianName, releasedBy, brokenBy } = release;
    filter.releaseRequestId = releaseRequestId ?? { $exists: false };
    update = {
      $unset: { ...modemReleaseFields, brokenAt: "", brokenBy: "" },
      $set: { lastRepair: {
        technicianId, technicianName, releasedAt, releasedBy, returnedAt: brokenAt, returnedBy: brokenBy,
        fixedAt: new Date(), fixedBy: staffName(req.user)
      } },
      ...(releaseRequestId ? { $addToSet: { cancelledReleaseRequestIds: releaseRequestId } } : {})
    };
  }
  const result = await collection.updateOne(filter, update);
  if (result.matchedCount) return res.status(204).end();
  return res.status(409).json({ error: "This release changed. Refresh the list and try again." });
});

router.delete("/inventory/modems/release/broken", protect, authorize("ADMIN"), async (req, res) => {
  const serial = readCode(req.query.serial);
  const brokenAt = typeof req.query.brokenAt === "string" ? new Date(req.query.brokenAt) : null;
  if (!serial || !brokenAt || !Number.isFinite(brokenAt.getTime())) {
    return res.status(400).json({ error: "Select a valid defective modem to dispose of." });
  }

  const result = await modems().deleteOne({ _id: serial.toUpperCase(), brokenAt });
  if (result.deletedCount) return res.status(204).end();
  return res.status(409).json({ error: "This defective modem record changed. Refresh the list and try again." });
});

router.post("/inventory/modems/release", ...staff, async (req, res) => {
  const { serials: input, technicianId, requestId } = req.body ?? {};
  if (!Array.isArray(input) || !input.length || input.length > modemReleaseLimit ||
      typeof technicianId !== "string" || !technicianId ||
      typeof requestId !== "string" || !/^[0-9a-f]{32}$/.test(requestId)) {
    return res.status(400).json({ error: "Select a technician and add 1 to 50 modem serial numbers." });
  }
  const serials = input.map(readCode);
  if (serials.includes(null) || new Set(serials.map((serial) => serial.toUpperCase())).size !== serials.length) {
    return res.status(400).json({ error: "Use valid modem serial numbers and add each one only once." });
  }

  const technician = (await activeTechnicians()).find(({ id }) => id === technicianId);
  if (!technician) return res.status(400).json({ error: "Select an active technician." });

  const collection = modems();
  const release = {
    technicianId,
    technicianName: technician.name,
    releasedBy: staffName(req.user),
    releasedAt: new Date(),
    releaseRequestId: requestId
  };
  const results = [];
  for (const serial of serials) {
    const key = serial.toUpperCase();
    const updated = await collection.findOneAndUpdate(
      { _id: key, releasedAt: { $exists: false }, cancelledReleaseRequestIds: { $ne: requestId } },
      { $set: release },
      { returnDocument: "after", projection: { serial: 1 } }
    );
    if (updated) {
      results.push({ serial: updated.serial, released: true });
      continue;
    }

    const existing = await collection.findOne({ _id: key }, {
      projection: { serial: 1, technicianId: 1, technicianName: 1, releaseRequestId: 1, releasedBy: 1, brokenAt: 1 }
    });
    if (!existing?.brokenAt && existing?.releaseRequestId === requestId && existing.technicianId === technicianId &&
        existing.releasedBy === release.releasedBy) {
      results.push({ serial: existing.serial, released: true });
    } else {
      results.push({
        serial,
        released: false,
        error: existing?.brokenAt ? "This modem is marked as defective." : existing?.technicianName
          ? `Already released to ${existing.technicianName}.`
          : existing ? "This release is closed. Start a new release to assign this modem." : "Serial not found in inventory."
      });
    }
  }
  return res.json({ results });
});

router.get("/inventory/supplies", ...staff, async (_req, res) => {
  const items = await supplies().find({}, { projection: { code: 1, name: 1, unit: 1, quantityMilli: 1 } })
    .sort({ name: 1, _id: 1 }).toArray();
  return res.json(items.map(supplyView));
});

router.post("/inventory/supplies", ...staff, async (req, res) => {
  const { code, name, unit, openingQuantity = 0 } = req.body ?? {};
  const itemCode = readCode(code);
  const itemName = typeof name === "string" ? name.trim() : "";
  const quantityMilli = readQuantity(openingQuantity);
  if (!itemCode || !itemName || itemName.length > 100 || !supplyUnits.includes(unit)) {
    return res.status(400).json({ error: "Enter an item code, name, and unit." });
  }
  if (quantityMilli === null || (unit !== "meter" && quantityMilli % 1000 !== 0)) {
    return res.status(400).json({ error: "Enter a valid opening quantity. Only meters can have decimals." });
  }

  const now = new Date();
  const item = {
    _id: itemCode.toUpperCase(),
    code: itemCode,
    name: itemName,
    unit,
    quantityMilli,
    createdAt: now,
    updatedAt: now,
    updatedBy: staffName(req.user)
  };
  try {
    await supplies().insertOne(item);
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ error: "That item code or barcode is already registered." });
    throw error;
  }
  return res.status(201).json(supplyView(item));
});

router.post("/inventory/supplies/receive", ...staff, async (req, res) => {
  const code = readCode(req.body?.code);
  const quantityMilli = readQuantity(req.body?.quantity);
  if (!code || !quantityMilli) {
    return res.status(400).json({ error: "Enter an item code and a quantity greater than zero." });
  }

  const collection = supplies();
  const id = code.toUpperCase();
  const item = await collection.findOne({ _id: id }, { projection: { unit: 1 } });
  if (!item) return res.status(404).json({ error: "Item code or barcode was not found." });
  if (item.unit !== "meter" && quantityMilli % 1000 !== 0) {
    return res.status(400).json({ error: "Enter a whole number for this unit." });
  }

  const updated = await collection.findOneAndUpdate(
    { _id: id, quantityMilli: { $lte: maximumStock - quantityMilli } },
    {
      $inc: { quantityMilli },
      $set: { updatedAt: new Date(), updatedBy: staffName(req.user) }
    },
    { returnDocument: "after", projection: { code: 1, name: 1, unit: 1, quantityMilli: 1 } }
  );
  if (!updated) return res.status(409).json({ error: "The new quantity would exceed the stock limit." });
  return res.json(supplyView(updated));
});

router.get("/inventory/supplies/issues", ...staff, async (_req, res) => {
  const collection = supplies();
  const [technicians, items, history] = await Promise.all([
    activeTechnicians(),
    collection.find({}, {
      projection: { code: 1, name: 1, unit: 1, quantityMilli: 1, technicianStock: 1 }
    }).sort({ name: 1, _id: 1 }).toArray(),
    collection.aggregate([
      { $project: { code: 1, name: 1, unit: 1, issues: { $slice: [{ $ifNull: ["$issues", []] }, -50] } } },
      { $unwind: "$issues" },
      { $sort: { "issues.issuedAt": -1, "issues.id": 1 } },
      { $limit: 50 }
    ]).toArray()
  ]);
  return res.json({
    technicians,
    items: items.map((item) => ({
      ...supplyView(item),
      heldBy: Object.values(item.technicianStock || {})
        .filter(({ quantityMilli }) => quantityMilli > 0)
        .map(({ id, name, quantityMilli }) => ({ id, name, quantity: quantityMilli / 1000 }))
    })),
    history: history.map(({ code, name, unit, issues }) => ({
      code, name, unit,
      id: issues.id,
      revision: issues.revision ?? 0,
      technicianId: issues.technicianId,
      technicianName: issues.technicianName,
      issuedAt: issues.issuedAt,
      editableUntil: editDeadline(issues.issuedAt),
      issuedBy: issues.issuedBy,
      editedAt: issues.editedAt,
      editedBy: issues.editedBy,
      quantity: issues.quantityMilli / 1000
    }))
  });
});

router.post("/inventory/supplies/issues", ...staff, async (req, res) => {
  const { code: rawCode, technicianId, quantity, requestId } = req.body ?? {};
  const code = readCode(rawCode);
  const quantityMilli = readQuantity(quantity);
  if (!code || !quantityMilli || typeof technicianId !== "string" || !technicianId ||
      typeof requestId !== "string" || !/^[0-9a-f]{32}$/.test(requestId)) {
    return res.status(400).json({ error: "Select a supply and technician and enter a quantity greater than zero." });
  }

  const collection = supplies();
  const filter = { _id: code.toUpperCase() };
  const projection = { code: 1, name: 1, unit: 1, quantityMilli: 1, issues: { $elemMatch: { id: requestId } } };
  const issuer = staffName(req.user);
  const confirmPrevious = (item) => {
    const previous = item?.issues?.[0];
    if (!previous) return null;
    const original = previous.edits?.[0] || previous;
    if (original.technicianId !== technicianId || original.quantityMilli !== quantityMilli || previous.issuedBy !== issuer) {
      return res.status(409).json({ error: "This issue request was already used with different details." });
    }
    return res.json(supplyView(item));
  };

  const item = await collection.findOne(filter, { projection });
  if (!item) return res.status(404).json({ error: "Item code or barcode was not found." });
  const previous = confirmPrevious(item);
  if (previous) return previous;
  if (item.unit !== "meter" && quantityMilli % 1000 !== 0) {
    return res.status(400).json({ error: "Enter a whole number for this unit." });
  }
  const technician = (await activeTechnicians()).find(({ id }) => id === technicianId);
  if (!technician) return res.status(400).json({ error: "Select an active technician." });

  const stockKey = "technicianStock." + Buffer.from(technician.id).toString("hex");
  const now = new Date();
  const updated = await collection.findOneAndUpdate(
    { ...filter, quantityMilli: { $gte: quantityMilli }, "issues.id": { $ne: requestId } },
    {
      $inc: { quantityMilli: -quantityMilli, [stockKey + ".quantityMilli"]: quantityMilli },
      $set: {
        [stockKey + ".id"]: technician.id,
        [stockKey + ".name"]: technician.name,
        updatedAt: now,
        updatedBy: issuer
      },
      $push: { issues: {
        id: requestId, technicianId: technician.id, technicianName: technician.name,
        quantityMilli, issuedAt: now, issuedBy: issuer, revision: 0
      } }
    },
    { returnDocument: "after", projection: { code: 1, name: 1, unit: 1, quantityMilli: 1 } }
  );
  if (updated) return res.status(201).json(supplyView(updated));

  const latest = await collection.findOne(filter, { projection });
  return confirmPrevious(latest) || res.status(409).json({ error: "There is not enough office stock for this issue." });
});

router.patch("/inventory/supplies/issues/:issueId", ...staff, async (req, res) => {
  const { issueId } = req.params;
  const { code: rawCode, technicianId, quantity, revision } = req.body ?? {};
  const code = readCode(rawCode);
  const quantityMilli = readQuantity(quantity);
  if (!code || !quantityMilli || typeof technicianId !== "string" || !technicianId ||
      !Number.isSafeInteger(revision) || revision < 0 || !/^[0-9a-f]{32}$/.test(issueId)) {
    return res.status(400).json({ error: "Select a technician and enter a quantity greater than zero." });
  }

  const collection = supplies();
  const filter = { _id: code.toUpperCase() };
  const item = await collection.findOne(filter, {
    projection: { code: 1, name: 1, unit: 1, quantityMilli: 1, issues: { $elemMatch: { id: issueId } } }
  });
  const issued = item?.issues?.[0];
  if (!issued) return res.status(404).json({ error: "Stock issue not found." });
  const deadline = editDeadline(issued.issuedAt).getTime();
  const lockedMessage = "Stock issues can only be edited within 24 hours of the original issue.";
  if (!(Date.now() < deadline)) return res.status(409).json({ error: lockedMessage });
  if ((issued.revision ?? 0) !== revision) {
    return res.status(409).json({ error: "This issue was already edited. Reopen it to see the latest details." });
  }
  if (item.unit !== "meter" && quantityMilli % 1000 !== 0) {
    return res.status(400).json({ error: "Enter a whole number for this unit." });
  }

  const sameTechnician = technicianId === issued.technicianId;
  if (sameTechnician && quantityMilli === issued.quantityMilli) return res.json(supplyView(item));

  const technician = sameTechnician
    ? { id: issued.technicianId, name: issued.technicianName }
    : (await activeTechnicians()).find(({ id }) => id === technicianId);
  if (!technician) return res.status(400).json({ error: "Select an active technician." });

  const officeDelta = issued.quantityMilli - quantityMilli;
  if (item.quantityMilli + officeDelta < 0) {
    return res.status(409).json({ error: "There is not enough office stock for that quantity." });
  }
  const oldStock = "technicianStock." + Buffer.from(issued.technicianId).toString("hex");
  const newStock = "technicianStock." + Buffer.from(technician.id).toString("hex");
  const increments = {
    quantityMilli: officeDelta,
    "issues.$.revision": 1,
    [oldStock + ".quantityMilli"]: -officeDelta
  };
  if (!sameTechnician) {
    increments[oldStock + ".quantityMilli"] = -issued.quantityMilli;
    increments[newStock + ".quantityMilli"] = quantityMilli;
  }

  const now = new Date();
  const editor = staffName(req.user);
  const updated = await collection.findOneAndUpdate(
    {
      ...filter,
      issues: { $elemMatch: {
        id: issueId,
        revision: issued.revision ?? { $exists: false },
        issuedAt: { $gt: new Date(now.getTime() - issueEditWindowMs) }
      } },
      quantityMilli: { $gte: Math.max(0, -officeDelta), $lte: maximumStock - Math.max(0, officeDelta) },
      [oldStock + ".quantityMilli"]: { $gte: issued.quantityMilli }
    },
    {
      $inc: increments,
      $set: {
        [newStock + ".id"]: technician.id,
        [newStock + ".name"]: technician.name,
        "issues.$.quantityMilli": quantityMilli,
        "issues.$.technicianId": technician.id,
        "issues.$.technicianName": technician.name,
        "issues.$.editedBy": editor,
        "issues.$.editedAt": now,
        updatedBy: editor,
        updatedAt: now
      },
      $push: { "issues.$.edits": {
        technicianId: issued.technicianId,
        technicianName: issued.technicianName,
        quantityMilli: issued.quantityMilli,
        editedBy: editor,
        editedAt: now
      } }
    },
    { returnDocument: "after", projection: { code: 1, name: 1, unit: 1, quantityMilli: 1 } }
  );
  if (!updated) {
    if (Date.now() >= deadline) return res.status(409).json({ error: lockedMessage });
    return res.status(409).json({ error: "The issue or available stock changed. Reopen the issue and try again." });
  }
  return res.json(supplyView(updated));
});

module.exports = router;
