const express = require("express");
const {
  deleteAbsence,
  listAbsences,
  listAttendanceEmployees,
  markAbsence,
  submitAbsence
} = require("../controller/absence.controller");
const { protect, authorize } = require("../middleware/auth.middleware");

const router = express.Router();
router.get("/absences", protect, authorize("ADMIN", "CASHIER"), listAbsences);
router.post("/absences", protect, authorize("CASHIER"), submitAbsence);
router.get("/absences/employees", protect, authorize("ADMIN"), listAttendanceEmployees);
router.post("/absences/mark", protect, authorize("ADMIN"), markAbsence);
router.delete("/absences/:id", protect, authorize("ADMIN"), deleteAbsence);

module.exports = router;
