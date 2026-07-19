const mongoose = require("mongoose");
const collections = require("../config/collections");
const { getPppActiveRows } = require("../services/mikrotik");
const {
  normalizeMac,
  normalizeSn,
  runDumpOltOnuSummary,
  runLiveOnuFiberBatch,
  runLiveOltLookup,
  runLiveOltOnuSummary,
  runLiveOltVlans
} = require("../services/olt-telnet.service");

const escapeRegex = (value) => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const OLT_ONU_STATUS_CACHE_MS = Number(process.env.OLT_ONU_STATUS_CACHE_MS || 60000);
let oltOnuStatusCache = {
  expiresAt: 0,
  data: null
};

const getMacMatchKey = (value) => {
  const hex = String(value || "").replace(/[^a-f0-9]/gi, "").toUpperCase();
  return hex.length === 12 ? hex.slice(0, -2) : "";
};

const getActiveMac = (active = {}) =>
  normalizeMac(
    active["caller-id"] ||
      active.callerId ||
      active["mac-address"] ||
      active.macAddress ||
      ""
  );

const getActiveIpAddress = (active = {}) =>
  String(active.address || active["remote-address"] || active.remoteAddress || "").trim();

const getClientActiveStatus = (client = null) => {
  if (!client) return false;

  const statusText = [
    client.Status,
    client.status,
    client.Profile,
    client.profile,
    client.NetPlan,
    client.netPlan,
    client.Plan,
    client.plan
  ]
    .map((value) => String(value || "").toUpperCase())
    .join(" ");

  return !(
    statusText.includes("DISCONNECTED") ||
    statusText.includes("DISCONNECTION") ||
    statusText.includes("DC-PUTOL")
  );
};

const toClientDto = (client) => {
  if (!client) {
    return {
      found: false,
      isActive: false
    };
  }

  return {
    found: true,
    isActive: getClientActiveStatus(client),
    clientName: client.ClientName || client.clientName || "",
    accountName: client.AccountName || client.accountName || "",
    accountNumber: client.AccountNumber || client.accountNumber || "",
    contactNumber: client.ContactNumber || client.contactNumber || "",
    dueDate: client.DueDate || client.dueDate || "",
    amountDue: client.AmountDue ?? client.amountDue ?? "",
    paymentStatus: client.PaymentStatus || client.paymentStatus || "",
    status: client.Status || client.status || "",
    netPlan: client.NetPlan || client.netPlan || client.Plan || client.plan || "",
    authenticationMode: client.AuthenticationMode || client.authenticationMode || "",
    macAddress: client.MacAddress || client.macAddress || ""
  };
};

const findClient = async ({ accountName, macAddress }) => {
  const filters = [];
  const account = String(accountName || "").trim();
  const mac = normalizeMac(macAddress);

  if (account) {
    const exactAccount = new RegExp(`^${escapeRegex(account)}$`, "i");
    filters.push({ AccountName: exactAccount }, { accountName: exactAccount });
  }

  if (mac) {
    const exactMac = new RegExp(`^${escapeRegex(mac)}$`, "i");
    filters.push({ MacAddress: exactMac }, { macAddress: exactMac });
  }

  if (filters.length === 0) return null;

  return mongoose.connection.db.collection(collections.clients).findOne({ $or: filters });
};

const enrichOltRowsWithClientNames = async (rows = []) => {
  if (!Array.isArray(rows) || rows.length === 0) return rows;

  let activeRows = [];
  try {
    activeRows = await getPppActiveRows();
  } catch (_err) {
    activeRows = [];
  }

  const activeByMac = new Map();
  activeRows.forEach((active) => {
    const mac = getActiveMac(active);
    const name = String(active?.name || "").trim();
    if (mac && name) {
      activeByMac.set(mac, name);
      const key = getMacMatchKey(mac);
      if (key) activeByMac.set(key, name);
    }
  });

  const clients = await mongoose.connection.db
    .collection(collections.clients)
    .find(
      {},
      {
        projection: {
          ClientName: 1,
          clientName: 1,
          AccountName: 1,
          accountName: 1,
          MacAddress: 1,
          macAddress: 1
        }
      }
    )
    .toArray();

  const clientByAccount = new Map();
  const clientByMac = new Map();
  clients.forEach((client) => {
    const accountName = String(client.AccountName || client.accountName || "").trim();
    const mac = normalizeMac(client.MacAddress || client.macAddress || "");
    if (accountName) clientByAccount.set(accountName.toLowerCase(), client);
    if (mac) {
      clientByMac.set(mac, client);
      const key = getMacMatchKey(mac);
      if (key) clientByMac.set(key, client);
    }
  });

  return rows.map((row) => {
    const mac = normalizeMac(row.macAddress || "");
    const macKey = getMacMatchKey(mac);
    const activeAccount = activeByMac.get(mac) || activeByMac.get(macKey) || "";
    const client =
      (activeAccount ? clientByAccount.get(activeAccount.toLowerCase()) : null) ||
      clientByMac.get(mac) ||
      clientByMac.get(macKey) ||
      null;
    const appClientName = String(client?.ClientName || client?.clientName || "").trim();
    const appAccountName = String(client?.AccountName || client?.accountName || activeAccount || "").trim();
    const fallbackName = appClientName || appAccountName;

    return {
      ...row,
      name: row.name || fallbackName,
      appClientName,
      appAccountName
    };
  });
};

exports.lookupOltClient = async (req, res) => {
  try {
    const query = String(req.query.query || "").trim();
    if (!query) {
      return res.status(400).json({ error: "SN or MAC is required." });
    }

    const technology = String(req.query.technology || req.query.mode || "gpon")
      .trim()
      .toLowerCase();
    if (!["gpon", "epon"].includes(technology)) {
      return res.status(400).json({ error: "Technology must be GPON or EPON." });
    }

    const queryMac = normalizeMac(query);
    const querySn = normalizeSn(query);
    if (technology === "gpon" && queryMac) {
      return res.status(400).json({ error: "For GPON lookup, please enter the ONU SN/AuthInfo." });
    }
    if (technology === "epon" && !queryMac) {
      return res.status(400).json({ error: "For EPON lookup, please enter the OLT MAC address." });
    }

    const liveOlt = await runLiveOltLookup({
      macAddress: technology === "epon" ? queryMac : "",
      authInfo: technology === "gpon" ? querySn : "",
      technology
    });

    const oltMac = liveOlt.macMatch?.macAddress || "";
    const lookupMac = oltMac || queryMac;
    let pppActive = null;
    let pppActiveError = "";

    try {
      const activeRows = await getPppActiveRows();
      const lookupMacKey = getMacMatchKey(lookupMac);
      pppActive =
        activeRows.find((active) => {
          const activeMac = getActiveMac(active);
          return (
            activeMac &&
            lookupMac &&
            (activeMac === lookupMac || getMacMatchKey(activeMac) === lookupMacKey)
          );
        }) || null;
    } catch (err) {
      pppActiveError = err.message;
    }

    const mikrotikName = String(pppActive?.name || "").trim();
    const client = await findClient({
      accountName: mikrotikName,
      macAddress: lookupMac
    });

    const olt = liveOlt.macMatch || liveOlt.onuMatch
      ? {
          macAddress: oltMac,
          vlan: liveOlt.macMatch?.vlan || "",
          type: liveOlt.macMatch?.type || "",
          oltPort: liveOlt.macMatch?.oltPort || liveOlt.onuMatch?.oltPort || "",
          authInfo: liveOlt.onuMatch?.authInfo || "",
          onuType: liveOlt.onuMatch?.onuType || "",
          onuState: liveOlt.onuMatch?.onuState || "",
          sourceCommand: liveOlt.onuMatch?.sourceCommand || "",
          matchStatus: "FOUND_LIVE_TELNET"
        }
      : null;

    return res.json({
      query,
      normalized: {
        macAddress: queryMac,
        authInfo: querySn
      },
      matched: Boolean(olt || pppActive || client),
      source: "LIVE_TELNET",
      technology: technology.toUpperCase(),
      olt,
      liveTelnet: {
        commandsRun: liveOlt.commandsRun || [],
        macRowsFound: liveOlt.macRowsFound || 0,
        onuRowsFound: liveOlt.onuRowsFound || 0
      },
      mikrotik: {
        pppActiveFound: Boolean(pppActive),
        name: mikrotikName,
        macAddress: pppActive ? getActiveMac(pppActive) : "",
        ipAddress: pppActive ? getActiveIpAddress(pppActive) : "",
        service: pppActive?.service || "",
        uptime: pppActive?.uptime || "",
        error: pppActiveError
      },
      appClient: toClientDto(client)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

exports.getOltOnuStatus = async (req, res) => {
  try {
    const source = String(req.query.source || "dump").trim().toLowerCase();

    if (source === "dump" || source === "file" || source === "files") {
      const result = runDumpOltOnuSummary();
      return res.json({
        ...result,
        rows: await enrichOltRowsWithClientNames(result.rows),
        cached: false
      });
    }

    const force = String(req.query.force || "").trim() === "1";
    const now = Date.now();

    if (!force && oltOnuStatusCache.data && oltOnuStatusCache.expiresAt > now) {
      return res.json({
        ...oltOnuStatusCache.data,
        cached: true,
        cacheExpiresAt: new Date(oltOnuStatusCache.expiresAt)
      });
    }

    const result = await runLiveOltOnuSummary();
    const enrichedRows = await enrichOltRowsWithClientNames(result.rows);
    const data = {
      ...result,
      rows: enrichedRows,
      cached: false,
      cacheTtlMs: OLT_ONU_STATUS_CACHE_MS
    };
    oltOnuStatusCache = {
      expiresAt: now + OLT_ONU_STATUS_CACHE_MS,
      data
    };

    return res.json({
      ...data,
      cacheExpiresAt: new Date(oltOnuStatusCache.expiresAt)
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

exports.getOltOnuFiberDetails = async (req, res) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      return res.status(400).json({ error: "No ONU selected." });
    }

    const result = await runLiveOnuFiberBatch(items);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

exports.getOltVlans = async (_req, res) => {
  try {
    const result = await runLiveOltVlans();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
