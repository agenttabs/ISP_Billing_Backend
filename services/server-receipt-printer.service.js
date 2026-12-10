const net = require("node:net");

const width = 42;
const divider = "-".repeat(width);
const money = new Intl.NumberFormat("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateTime = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short"
});
const dateOnly = new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium" });

const cleanText = (value) => String(value ?? "")
  .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/\s+/g, " ").replace(/[^\x20-\x7e]/g, "?").trim().slice(0, 320);

const printableDate = (value, formatter) => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? formatter.format(date) : "";
};

const formatAmount = (value) => "PHP " + money.format(Number(value) || 0);
const wrap = (value) => cleanText(value).match(new RegExp(".{1," + width + "}", "g")) || [""];

const getPrinterAddress = (config) => {
  const host = String(config.NetworkPrinterHost || "").trim();
  const port = Number(config.NetworkPrinterPort || 9100);
  if (config.PrinterConnectionType !== "NETWORK" || !net.isIPv4(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const [first, second] = host.split(".").map(Number);
  if (first !== 10 && !(first === 172 && second >= 16 && second <= 31) &&
      !(first === 192 && second === 168)) return null;
  return { host, port };
};

const buildReceipt = (config, receipt, earnings = [], client = {}) => {
  const header = [config.CompanyName, config.ReceiptTitle, config.ReceiptSubtitle].flatMap(wrap).filter(Boolean);
  const lines = [];
  const field = (label, value) => lines.push(...wrap(label + ": " + (cleanText(value) || "-")));

  if (!receipt) {
    lines.push("SERVER PRINTER TEST");
    field("Printer", config.NetworkPrinterHost + ":" + config.NetworkPrinterPort);
    field("Date", printableDate(new Date(), dateTime));
  } else {
    const total = receipt.TotalAmount ?? receipt.Cash ?? 0;
    const plan = receipt.PlanAmount ?? receipt.MonthlyDue ?? receipt.PlanPrice;
    field("Receipt No.", receipt.PaymentReceipt || receipt.Invoice || receipt.TransactionCode);
    field("Date", printableDate(receipt.TransactionDate || receipt.PaymentDate || receipt.createdAt, dateTime));
    field("Name", receipt.ClientName);
    if (plan != null && plan !== "") field("Plan", formatAmount(plan));
    if (config.ShowContactNumber) field("Contact", receipt.ContactNumber || client.ContactNumber);
    if (config.ShowSubscriptionCover) field("Subscription Cover", receipt.Cover || receipt.SubscriptionCover);
    const nextDueDate = printableDate(receipt.NextDueDate || receipt.ReconnectDueDate, dateOnly);
    if (nextDueDate) {
      lines.push(divider, "\x1b\x45\x01Next Due: " + nextDueDate + "\x1b\x45\x00");
    }
    lines.push(divider);
    field("Payment Mode", receipt.PaymentMethod || receipt.MOP);
    if (config.ShowReference) field("Sales Invoice", receipt.Invoice || receipt.MOPRef || receipt.ReferenceNumber);
    const paymentLines = earnings.length ? earnings.map((row) => ({
      Method: row.MOP || row.PaymentMethod,
      Amount: row.Cash ?? row.TotalAmount,
      Reference: row.MOPRef || row.ReferenceNumber
    })) : receipt.PaymentBreakdown;
    if (Array.isArray(paymentLines) && paymentLines.length) {
      for (const line of paymentLines.slice(0, 100)) {
        if (!line) continue;
        field(cleanText(line.Method || line.PaymentMethod) || "Amount", formatAmount(line.Amount));
        if (config.ShowReference && line.Reference) field("Ref", line.Reference);
      }
    } else if (Number(receipt.CashAmount) > 0 && Number(receipt.GCashAmount) > 0) {
      field("CASH", formatAmount(receipt.CashAmount));
      field("GCASH", formatAmount(receipt.GCashAmount));
    } else {
      field("Amount", formatAmount(total));
    }
    lines.push(divider);
    field("Additional", formatAmount(receipt.AddCharge));
    field("Discount", formatAmount(receipt.Discount));
    field("Total Paid", formatAmount(total));
    lines.push(divider);
    if (config.ShowCreatedBy) field("Received by", receipt.CreatedBy || receipt.Cashier);
    field("Notes", receipt.Note || receipt.Notes);
  }

  const footer = String(config.FooterNote || "").slice(0, 1000).split(/\r?\n/).flatMap(wrap);
  return Buffer.from(
    ["\x1b\x40\x1b\x61\x01", ...header, divider, "\x1b\x61\x00", ...lines,
      "", "\x1b\x61\x01", ...footer, "\x1b\x64\x04\x1d\x56\x00"].join("\n"),
    "ascii"
  );
};

const sendReceipt = (address, bytes) => new Promise((resolve, reject) => {
  const socket = net.createConnection(address);
  socket.setTimeout(5000, () => socket.destroy(new Error("Printer connection timed out.")));
  socket.once("error", reject);
  socket.once("connect", () => socket.end(bytes, () => {
    socket.destroySoon();
    resolve();
  }));
});

module.exports = { getPrinterAddress, buildReceipt, sendReceipt };
