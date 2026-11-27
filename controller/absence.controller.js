const mongoose = require("mongoose");
const collections = require("../config/collections");

const isWorkday = (date) => {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }

  const day = new Date(date + "T00:00:00Z");
  return Number.isFinite(day.getTime()) &&
    day.toISOString().slice(0, 10) === date &&
    day.getUTCFullYear() > 0 &&
    day.getUTCDay() !== 0;
};

const getEmployeeId = (req) => String(req.user?.id ?? "").trim();

const employeeProjection = { _id: 0, ID: 1, Name: 1, Username: 1, Type: 1, Status: 1 };
const isActiveEmployee = (user) =>
  Boolean(String(user?.ID ?? "").trim()) &&
  ["CASHIER", "TECHNICIAN", "EMPLOYEE"].includes(String(user.Type || "").trim().toUpperCase()) &&
  String(user.Status || "ACTIVE").trim().toUpperCase() === "ACTIVE";

const getEmployeeName = (user) => String(user.Name || user.Username || user.ID).trim();

exports.listAttendanceEmployees = async (_req, res, next) => {
  try {
    const users = await mongoose.connection.db.collection(collections.credentials)
      .find({}, { projection: employeeProjection })
      .toArray();
    return res.json(users.filter(isActiveEmployee).map((user) => ({
      id: String(user.ID).trim(),
      name: getEmployeeName(user),
      role: String(user.Type).trim().toUpperCase()
    })).sort((a, b) => a.name.localeCompare(b.name)));
  } catch (error) {
    return next(error);
  }
};

exports.listAbsences = async (req, res, next) => {
  const isAdmin = String(req.user?.type || req.user?.role || "").toUpperCase() === "ADMIN";
  const employeeId = getEmployeeId(req);
  if (!isAdmin && !employeeId) {
    return res.status(403).json({ error: "Employee account ID is missing." });
  }

  const filter = isAdmin ? {} : { employeeId };
  const projection = { date: 1, reason: 1, status: 1 };
  if (isAdmin) {
    projection.employeeId = 1;
    projection.employeeName = 1;
  }

  try {
    const rows = await mongoose.connection.db.collection(collections.absences)
      .find(filter, { projection })
      .sort({ date: -1 })
      .toArray();
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
};

exports.markAbsence = async (req, res, next) => {
  const markedBy = getEmployeeId(req);
  if (!markedBy) return res.status(403).json({ error: "Admin account ID is missing." });

  const { employeeId, date } = req.body ?? {};
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (typeof employeeId !== "string" || !employeeId.trim()) {
    return res.status(400).json({ error: "Select an employee." });
  }

  if (!isWorkday(date)) {
    return res.status(400).json({ error: "Choose a valid absence date from Monday through Saturday." });
  }

  if (reason.length > 500) {
    return res.status(400).json({ error: "Enter a reason of up to 500 characters." });
  }

  try {
    const id = employeeId.trim();
    const numericId = Number(id);
    const ids = Number.isSafeInteger(numericId) && String(numericId) === id ? [id, numericId] : [id];
    const db = mongoose.connection.db;
    const employee = await db.collection(collections.credentials)
      .findOne({ ID: { $in: ids } }, { projection: employeeProjection });

    if (!isActiveEmployee(employee)) {
      return res.status(404).json({ error: "Active employee not found." });
    }

    const collection = db.collection(collections.absences);
    const absence = {
      _id: id + ":" + date,
      employeeId: id,
      employeeName: getEmployeeName(employee),
      date,
      reason,
      status: "APPROVED",
      markedBy,
      markedAt: new Date()
    };

    try {
      await collection.insertOne({ ...absence, createdAt: absence.markedAt });
      return res.status(201).json(absence);
    } catch (error) {
      if (error.code !== 11000) throw error;

      const updated = await collection.findOneAndUpdate(
        { _id: absence._id, status: "PENDING" },
        { $set: {
          employeeName: absence.employeeName,
          status: absence.status,
          markedBy,
          markedAt: absence.markedAt,
          ...(reason ? { reason } : {})
        } },
        { returnDocument: "after", includeResultMetadata: false }
      );
      if (updated) return res.json(updated);
      return res.status(409).json({ error: "An absence has already been reviewed for this employee and date." });
    }
  } catch (error) {
    return next(error);
  }
};

exports.deleteAbsence = async (req, res, next) => {
  try {
    const result = await mongoose.connection.db.collection(collections.absences)
      .deleteOne({ _id: req.params.id });
    if (!result.deletedCount) {
      return res.status(404).json({ error: "Absence record not found." });
    }
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
};

exports.submitAbsence = async (req, res, next) => {
  const employeeId = getEmployeeId(req);
  if (!employeeId) return res.status(403).json({ error: "Employee account ID is missing." });

  const { date } = req.body ?? {};
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!isWorkday(date)) {
    return res.status(400).json({ error: "Choose a valid absence date from Monday through Saturday." });
  }

  if (!reason || reason.length > 500) {
    return res.status(400).json({ error: "Enter a reason of up to 500 characters." });
  }

  const absence = {
    // MongoDB's unique _id prevents concurrent requests for the same employee and date.
    _id: employeeId + ":" + date,
    employeeId,
    employeeName: String(req.user?.name || req.user?.username || employeeId).trim(),
    date,
    reason,
    status: "PENDING",
    createdAt: new Date()
  };

  try {
    await mongoose.connection.db.collection(collections.absences).insertOne(absence);
    return res.status(201).json({ _id: absence._id, date, reason, status: absence.status });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: "You already submitted an absence for this date." });
    }
    return next(error);
  }
};
