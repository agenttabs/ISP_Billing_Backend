const mongoose = require("mongoose");
const collections = require("../config/collections");
const { getPppActiveRows, getDhcpLeaseByMacAddress } = require("../services/mikrotik");
const {
  findInstallableOltModem, getPendingModemReplacement, readInventoryCode, recordOltInstalledModem, replaceInstalledModem
} = require("../services/customer-modem.service");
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

const clientOlt = (recordInstalled) => async (req, res) => {
  const { clientId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(clientId)) {
    return res.status(400).json({ error: "Invalid client account." });
  }

  const expectedSerial = readInventoryCode(req.body?.serial);
  const previousSerial = readInventoryCode(req.body?.previousSerial);
  const expectedPort = req.body?.oltPort;
  if (recordInstalled && (!expectedSerial || typeof expectedPort !== "string" ||
    !/^(?:gpon|epon)-onu_\d+\/\d+\/\d+:\d+$/i.test(expectedPort))) {
    return res.status(400).json({ error: "Check the modem in OLT Sync before recording it." });
  }
  if (recordInstalled && req.body?.previousSerial !== undefined &&
    (!previousSerial || previousSerial.toUpperCase() === expectedSerial.toUpperCase())) {
    return res.status(400).json({ error: "Choose a different modem to replace the installed modem." });
  }
  const unavailable = (message, macAddress) => recordInstalled
    ? res.status(409).json({ error: message })
    : res.json({ message, macAddress });

  try {
    const client = await mongoose.connection.db.collection(collections.clients).findOne(
      { _id: new mongoose.Types.ObjectId(clientId) },
      { projection: {
        ClientName: 1, AccountName: 1, accountName: 1, AccountNumber: 1,
        MacAddress: 1, macAddress: 1, AuthenticationMode: 1, authenticationMode: 1
      } }
    );
    if (!client) return res.status(404).json({ error: "Client account was not found." });

    const staff = req.user.username || req.user.name || String(req.user.id || "");
    const finishInstall = (outcome) => {
      if (outcome === "linked") return res.status(204).end();
      return unavailable(outcome === "client-has-modem"
        ? "This client already has an installed modem."
        : "The modem assignment or inventory status changed. Reload the client and check the modem again.");
    };
    if (recordInstalled) {
      const installed = await mongoose.connection.db.collection(collections.inventoryModems)
        .findOne({ installedClientId: String(client._id) }, { projection: { installationSource: 1, replacedModemSerial: 1 } });
      const oldId = previousSerial?.toUpperCase();
      if (installed?._id === expectedSerial.toUpperCase() && installed.installationSource === "olt" &&
        (!oldId || installed.replacedModemSerial === oldId)) return res.status(204).end();
      if (installed && installed._id !== oldId) return unavailable("This client already has a different installed modem.");

      if (oldId) {
        const pending = await getPendingModemReplacement(String(client._id));
        if (pending?.serial.toUpperCase() === expectedSerial.toUpperCase() &&
          pending.replacementReservation.previousSerial === oldId &&
          pending.replacementReservation.oltDetails?.oltInstallation.port.toLowerCase() === expectedPort.toLowerCase()) {
          return finishInstall(await replaceInstalledModem({ serial: expectedSerial, previousSerial, client, staff }));
        }
        if (!installed) return unavailable("The previous modem is no longer assigned to this client.");
      }
    }

    const account = String(client.AccountName || client.accountName || "").trim().toLowerCase();
    const authMode = String(client.AuthenticationMode || client.authenticationMode || "").trim().toUpperCase();
    let macAddress = "";
    if (authMode === "IPOE") {
      const savedMac = normalizeMac(client.MacAddress || client.macAddress);
      const lease = savedMac && await getDhcpLeaseByMacAddress(savedMac);
      macAddress = normalizeMac(lease?.macAddress);
    } else if (account) {
      const activeRows = await getPppActiveRows();
      const matches = [...new Set(activeRows
        .filter((row) => String(row.name || "").trim().toLowerCase() === account)
        .map(getActiveMac).filter(Boolean))];
      if (matches.length > 1) {
        return unavailable("MikroTik returned more than one active MAC for this account.");
      }
      macAddress = matches[0] || "";
    }

    if (!macAddress) {
      return unavailable(authMode === "IPOE"
        ? "MikroTik has no matching DHCP lease for this client's MAC."
        : "MikroTik has no active PPPoE session with a MAC for this account.");
    }

    const { macMatch, onuMatch, ambiguous } = await runLiveOltLookup({ macAddress, macCheckOnly: true });
    if (!macMatch) {
      return unavailable(ambiguous
        ? "The OLT reported this MAC on multiple ONU ports."
        : "The OLT did not report an ONU for this exact MikroTik MAC.", macAddress);
    }

    const oltPort = macMatch.oltPort;
    const onu = {
      technology: oltPort.toLowerCase().startsWith("epon-onu_") ? "EPON" : "GPON",
      oltPort,
      serial: onuMatch?.authInfo || "",
      model: (onuMatch?.onuType || "").slice(0, 100),
      onuMac: normalizeMac(onuMatch?.macAddress)
    };
    const inventoryMatch = await findInstallableOltModem(onu);
    if (!recordInstalled) return res.json({ macAddress, onu, inventoryMatch });
    if (!inventoryMatch.modem) return unavailable(inventoryMatch.message);
    if (oltPort.toLowerCase() !== expectedPort.toLowerCase() ||
      inventoryMatch.modem.serial.toUpperCase() !== expectedSerial.toUpperCase()) {
      return unavailable("The OLT or inventory details changed. Open OLT Sync and check the modem again.");
    }

    if (previousSerial) {
      if (inventoryMatch.recordInstalled) {
        return unavailable("Release the replacement modem to a technician before assigning it.");
      }
      return finishInstall(await replaceInstalledModem({
        serial: inventoryMatch.modem.serial, previousSerial, client, staff, olt: { onu, macAddress }
      }));
    }
    return finishInstall(await recordOltInstalledModem({
      modem: inventoryMatch.modem, onu, macAddress, client,
      create: !inventoryMatch.matchedBy, released: !inventoryMatch.recordInstalled,
      staff
    }));
  } catch (error) {
    console.error("Client OLT check failed:", error.message);
    return res.status(502).json({ error: "Could not check MikroTik or the OLT. Try again." });
  }
};

exports.checkClientOlt = clientOlt(false);
exports.installClientOltModem = clientOlt(true);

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
