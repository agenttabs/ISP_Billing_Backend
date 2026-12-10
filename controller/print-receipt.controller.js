const mongoose = require("mongoose");
const collections = require("../config/collections");
const { writeAuditLog } = require("../services/audit-log.service");
const { DEFAULT_COMPANY_NAME } = require("../services/system-settings.service");
const { getPrinterAddress, buildReceipt, sendReceipt } = require("../services/server-receipt-printer.service");

const DEFAULT_FOOTER_NOTE = "Please keep this receipt as proof of payment.\nThank you for your payment.";

const defaultPrintReceiptConfig = () => ({
  Name: "Default Thermal Receipt",
  CompanyName: DEFAULT_COMPANY_NAME,
  ReceiptTitle: "Acknowledgement Receipt",
  ReceiptSubtitle: "",
  FooterNote: DEFAULT_FOOTER_NOTE,
  PreferredPrinterName: "",
  PrinterConnectionType: "USB",
  NetworkPrinterHost: "",
  NetworkPrinterPort: "9100",
  EnablePrinting: true,
  UseDirectPrint: true,
  UseQzTray: true,
  ShowSubscriptionCover: true,
  ShowContactNumber: true,
  ShowReference: true,
  ShowCreatedBy: true,
  updatedAt: null
});

const sanitizeConfig = (config = {}) => {
  const defaults = defaultPrintReceiptConfig();

  return {
    ...defaults,
    ...config,
    Name: String(config.Name ?? defaults.Name).trim(),
    CompanyName: String(config.CompanyName ?? defaults.CompanyName).trim(),
    ReceiptTitle: String(config.ReceiptTitle ?? defaults.ReceiptTitle).trim(),
    ReceiptSubtitle: String(config.ReceiptSubtitle ?? defaults.ReceiptSubtitle).trim(),
    FooterNote: String(config.FooterNote ?? defaults.FooterNote).trim(),
    PreferredPrinterName: String(
      config.PreferredPrinterName ?? defaults.PreferredPrinterName
    ).trim(),
    PrinterConnectionType:
      String(config.PrinterConnectionType || "").trim().toUpperCase() === "NETWORK"
        ? "NETWORK"
        : "USB",
    NetworkPrinterHost: String(
      config.NetworkPrinterHost ?? defaults.NetworkPrinterHost
    ).trim(),
    NetworkPrinterPort: String(
      config.NetworkPrinterPort ?? defaults.NetworkPrinterPort
    ).trim() || defaults.NetworkPrinterPort,
    EnablePrinting: Boolean(
      config.EnablePrinting ?? defaults.EnablePrinting
    ),
    UseDirectPrint: Boolean(
      config.UseDirectPrint ?? defaults.UseDirectPrint
    ),
    UseQzTray: config.UseQzTray !== false,
    ShowSubscriptionCover: Boolean(
      config.ShowSubscriptionCover ?? defaults.ShowSubscriptionCover
    ),
    ShowContactNumber: Boolean(
      config.ShowContactNumber ?? defaults.ShowContactNumber
    ),
    ShowReference: Boolean(
      config.ShowReference ?? defaults.ShowReference
    ),
    ShowCreatedBy: Boolean(
      config.ShowCreatedBy ?? defaults.ShowCreatedBy
    )
  };
};

const getReceiptCollection = () =>
  mongoose.connection.db.collection(collections.printReceipt);

exports.getPrintReceiptConfig = async (_req, res) => {
  try {
    const current = await getReceiptCollection().findOne({});
    res.json(sanitizeConfig(current || {}));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.savePrintReceiptConfig = async (req, res) => {
  try {
    const collection = getReceiptCollection();
    const current = await collection.findOne({});
    const mergedConfig = sanitizeConfig({
      ...(current || {}),
      ...req.body,
      updatedAt: new Date()
    });
    const { _id, ...nextConfig } = mergedConfig;
    if (nextConfig.UseDirectPrint && !nextConfig.UseQzTray && !getPrinterAddress(nextConfig)) {
      return res.status(400).json({ error: "Server printing requires a network printer with a private IPv4 address and a valid TCP port." });
    }

    if (current?._id) {
      await collection.updateOne(
        { _id: current._id },
        {
          $set: nextConfig
        }
      );
    } else {
      await collection.insertOne({
        ...nextConfig,
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }

    res.json({
      ...(current?._id ? { _id: current._id } : {}),
      ...nextConfig
    });

    await writeAuditLog({
      req,
      module: "PRINT_RECEIPT",
      action: "SAVE_CONFIG",
      targetType: "PRINT_RECEIPT",
      status: "SUCCESS",
      summary: "Print receipt configuration saved.",
      values: nextConfig
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.printFromServer = async (req, res) => {
  const { receiptId } = req.params;
  if (receiptId && !mongoose.Types.ObjectId.isValid(receiptId)) {
    return res.status(400).json({ error: "Invalid receipt ID." });
  }

  try {
    const config = sanitizeConfig(await getReceiptCollection().findOne({}) || {});
    if (!config.EnablePrinting) {
      return res.status(409).json({ error: "Receipt printing is disabled." });
    }
    if (receiptId && (!config.UseDirectPrint || config.UseQzTray)) {
      return res.status(409).json({ error: "Server printing is disabled in the saved receipt settings." });
    }
    const address = getPrinterAddress(config);
    if (!address) {
      return res.status(409).json({ error: "Save a network printer with a private IPv4 address and TCP port before testing server printing." });
    }

    let receipt;
    let earnings;
    let client;
    if (receiptId) {
      const db = mongoose.connection.db;
      receipt = await db.collection(collections.print).findOne(
        { _id: new mongoose.Types.ObjectId(receiptId) },
        { projection: { ReceiptImage: 0, ReceiptImageDataUrl: 0 } }
      );
      if (!receipt) return res.status(404).json({ error: "Saved receipt was not found." });
      const clientId = String(receipt.ClientId || "");
      [earnings, client] = await Promise.all([
        db.collection(collections.earnings).find({ PrintId: { $in: [receiptId, receipt._id] } }, {
          projection: { MOP: 1, PaymentMethod: 1, Cash: 1, TotalAmount: 1, MOPRef: 1, ReferenceNumber: 1 }
        }).sort({ _id: 1 }).limit(100).toArray(),
        config.ShowContactNumber && !receipt.ContactNumber && mongoose.Types.ObjectId.isValid(clientId)
          ? db.collection(collections.clients).findOne({ _id: new mongoose.Types.ObjectId(clientId) }, {
              projection: { ContactNumber: 1 }
            })
          : null
      ]);
    }

    const bytes = buildReceipt(config, receipt, earnings, client || {});
    try {
      await sendReceipt(address, bytes);
    } catch {
      return res.status(502).json({ error: `Billing server could not send the receipt to ${address.host}:${address.port}. Check the printer connection from the server.` });
    }
    return res.json({ sent: true });
  } catch (err) {
    console.error("Server receipt printing error:", err.message);
    return res.status(500).json({ error: "Could not prepare the receipt for server printing." });
  }
};

exports.defaultPrintReceiptConfig = defaultPrintReceiptConfig;
