const express = require("express");

const controller = require("../controller/olt-lookup.controller");
const { protect, authorize } = require("../middleware/auth.middleware");

const router = express.Router();

router.get(
  "/olt-lookup/client/:clientId",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.checkClientOlt
);

router.post(
  "/olt-lookup/client/:clientId",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.installClientOltModem
);

router.get(
  "/olt-lookup",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.lookupOltClient
);

router.get(
  "/olt-onu-status",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.getOltOnuStatus
);

router.get(
  "/olt-vlans",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.getOltVlans
);

router.post(
  "/olt-onu-fiber-details",
  protect,
  authorize("ADMIN", "CASHIER"),
  controller.getOltOnuFiberDetails
);

module.exports = router;
