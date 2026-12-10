const mongoose = require("mongoose");
const { randomUUID } = require("node:crypto");
const collections = require("../config/collections");

const replacementNotReserved = { replacementReservation: { $exists: false } };
const installationFields = { installedClientId: "", installedCustomer: "", installedAt: "", installationSource: "" };
const installableModemFilter = {
  releasedAt: { $exists: true },
  installedClientId: { $exists: false },
  brokenAt: { $exists: false },
  pendingCustomerReturn: { $exists: false },
  ...replacementNotReserved
};

const getModems = () => mongoose.connection.db.collection(collections.inventoryModems);
let clientModemIndex;

const readInventoryCode = (value) => {
  if (typeof value !== "string") return null;
  const code = value.trim();
  return /^[ -~]{1,128}$/.test(code) && /[A-Za-z0-9]/.test(code) ? code : null;
};

const findInstallableModem = (serial, projection = { releasedAt: 1, releaseRequestId: 1 }) =>
  getModems().findOne({ _id: serial.toUpperCase(), ...installableModemFilter }, { projection });

const findInstallableOltModem = async ({ serial, onuMac, model }) => {
  if (!serial && !onuMac) {
    return { message: "The OLT did not report an ONU serial or ONU MAC to match in inventory." };
  }

  let stockSerial = serial;
  if (onuMac) {
    const matches = await getModems().find({ macAddress: onuMac }, {
      projection: { serial: 1 }
    }).limit(2).toArray();
    if (matches.length > 1) {
      return { message: "Multiple inventory modems have this ONU MAC." };
    }
    const macSerial = matches[0]?.serial;
    if (stockSerial && macSerial && stockSerial.toUpperCase() !== macSerial.toUpperCase()) {
      return { message: "The ONU MAC belongs to a different inventory serial." };
    }
    stockSerial ||= macSerial;
  }

  if (!readInventoryCode(stockSerial)) {
    return { message: "An ONU serial number is needed to record a modem that is missing from inventory." };
  }
  const modem = await getModems().findOne({ _id: stockSerial.toUpperCase() });
  if (modem && ["installedClientId", "brokenAt", "pendingCustomerReturn", "replacementReservation"]
    .some(field => Object.hasOwn(modem, field))) {
    return { message: "The matching inventory modem is already assigned, defective, or pending return." };
  }
  if (!modem && !model) {
    return { message: "The OLT must report a modem model to record a device that is missing from inventory." };
  }

  if (onuMac && modem?.macAddress && modem.macAddress !== onuMac) {
    return { message: "The OLT serial matches inventory, but the ONU MAC is different." };
  }

  return {
    modem: { serial: modem?.serial || stockSerial, model: modem?.model || model },
    matchedBy: modem ? (serial ? "serial number" : "ONU MAC") : null,
    recordInstalled: !modem || !Object.hasOwn(modem, "releasedAt")
  };
};

const ensureInstalledModemIndex = (collection) => {
  clientModemIndex ??= Promise.all([
    collection.createIndex({ installedClientId: 1 }, {
      name: "one_installed_modem_per_client",
      unique: true,
      partialFilterExpression: { installedClientId: { $type: "string" } }
    }),
    collection.createIndex({ "replacementReservation.clientId": 1 }, {
      name: "one_reserved_replacement_per_client",
      unique: true,
      partialFilterExpression: { "replacementReservation.clientId": { $type: "string" } }
    })
  ]).catch((error) => {
    clientModemIndex = undefined;
    throw error;
  });
  return clientModemIndex;
};

const installFields = (client, installedAt) => ({
  installedClientId: String(client._id),
  installedCustomer: client.ClientName || client.AccountName || client.AccountNumber || String(client._id),
  installedAt
});

const oltInstallFields = (onu, macAddress, staff, recordedAt) => ({
  installationSource: "olt",
  oltInstallation: {
    technology: onu.technology, port: onu.oltPort, mikrotikMac: macAddress, recordedAt, recordedBy: staff
  },
  ...(onu.onuMac && { macAddress: onu.onuMac })
});

const recordOltInstalledModem = async ({ modem, onu, macAddress, client, staff, create, released }) => {
  const collection = getModems();
  await ensureInstalledModemIndex(collection);
  if (await getPendingModemReplacement(String(client._id))) return "unavailable";
  const id = modem.serial.toUpperCase();
  const now = new Date();
  const fields = {
    ...installFields(client, now),
    ...oltInstallFields(onu, macAddress, staff, now)
  };
  const selector = {
    _id: id,
    releasedAt: { $exists: released },
    installedClientId: { $exists: false },
    brokenAt: { $exists: false },
    pendingCustomerReturn: { $exists: false },
    ...replacementNotReserved,
    ...(onu.onuMac && { macAddress: { $in: [null, onu.onuMac] } })
  };
  try {
    const result = await collection.updateOne(selector, {
      $set: fields,
      $setOnInsert: { serial: modem.serial, model: modem.model }
    }, { upsert: create });
    if (result.matchedCount || result.upsertedCount) return "linked";
    return "unavailable";
  } catch (error) {
    if (error.code !== 11000) throw error;
    const installed = await collection.findOne({ installedClientId: String(client._id) }, { projection: { _id: 1 } });
    if (installed?._id === id) return "linked";
    return installed ? "client-has-modem" : "unavailable";
  }
};

const getPendingModemReplacement = (clientId) => getModems().findOne(
  { "replacementReservation.clientId": clientId },
  { projection: { _id: 0, serial: 1, model: 1, macAddress: 1, replacementReservation: 1 } }
);

const replaceInstalledModem = async ({ serial, previousSerial, client, staff, olt }) => {
  const collection = getModems();
  await ensureInstalledModemIndex(collection);
  const clientId = String(client._id);
  const oldId = previousSerial.toUpperCase();
  const newId = serial.toUpperCase();
  let replacement = await collection.findOne({ _id: newId });
  if (replacement?.installedClientId === clientId && replacement.replacedModemSerial === oldId) return "linked";

  const oldModem = await collection.findOne({ _id: oldId });
  let reservation = replacement?.replacementReservation;
  if (!reservation) {
    if (oldModem?.installedClientId !== clientId) return "old-modem-changed";
    const oltDetails = olt && {
      ...oltInstallFields(olt.onu, olt.macAddress, staff, new Date()),
      ...(olt.onu.model && { model: olt.onu.model })
    };
    reservation = { id: randomUUID(), clientId, previousSerial: oldId, ...(oltDetails && { oltDetails }) };
    try {
      replacement = await collection.findOneAndUpdate(
        { _id: newId, ...installableModemFilter, ...(olt?.onu.onuMac && {
          macAddress: { $in: [null, olt.onu.onuMac] }
        }) },
        { $set: { replacementReservation: reservation } },
        { returnDocument: "after" }
      );
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    if (!replacement?.replacementReservation) {
      replacement = await collection.findOne({ _id: newId });
      if (replacement?.installedClientId === clientId && replacement.replacedModemSerial === oldId) return "linked";
    }
    reservation = replacement?.replacementReservation;
  }
  if (!reservation || reservation.clientId !== clientId || reservation.previousSerial !== oldId) return "unavailable";

  const reservedModem = { _id: newId, "replacementReservation.id": reservation.id };
  const installedFields = installFields(client, new Date());
  const clearReservation = () => collection.updateOne(reservedModem, { $unset: { replacementReservation: "" } });
  // The reservation keeps the replacement out of other inventory actions while these writes finish.
  const moved = oldModem?.installedClientId === clientId && await collection.updateOne({
    _id: oldId, installedClientId: clientId, installedAt: oldModem.installedAt ?? { $exists: false }
  }, {
    $unset: installationFields,
    $set: { pendingCustomerReturn: {
      id: reservation.id, clientId, customer: oldModem.installedCustomer || installedFields.installedCustomer,
      installedAt: oldModem.installedAt, reason: "replacement", replacementSerial: newId,
      queuedAt: new Date(), queuedBy: staff
    } }
  });
  if (!moved?.matchedCount && !await collection.findOne({
    _id: oldId, $or: [{ "pendingCustomerReturn.id": reservation.id }, { "customerReturnHistory.id": reservation.id }]
  }, { projection: { _id: 1 } })) {
    await clearReservation();
    return "old-modem-changed";
  }

  try {
    const result = await collection.updateOne(reservedModem, {
      $set: { ...installedFields, ...reservation.oltDetails, replacedModemSerial: oldId },
      $unset: { replacementReservation: "" }
    });
    if (result.matchedCount) return "linked";
    const linked = await collection.findOne({ _id: newId, installedClientId: clientId, replacedModemSerial: oldId });
    return linked ? "linked" : "unavailable";
  } catch (error) {
    if (error.code !== 11000) throw error;
    await clearReservation();
    return "client-has-modem";
  }
};

const linkInstalledModem = async (serial, client, expectedRelease) => {
  const collection = getModems();
  await ensureInstalledModemIndex(collection);
  if (await getPendingModemReplacement(String(client._id))) return "replacement-in-progress";

  const filter = { _id: serial.toUpperCase(), ...installableModemFilter };
  if (expectedRelease) {
    filter.releasedAt = expectedRelease.releasedAt;
    filter.releaseRequestId = expectedRelease.releaseRequestId ?? { $exists: false };
  }

  try {
    const installedClientId = String(client._id);
    const result = await collection.updateOne(filter, { $set: installFields(client, new Date()) });
    if (result.matchedCount) return "linked";
    const existingLink = await collection.findOne({ _id: filter._id, installedClientId }, { projection: { _id: 1 } });
    return existingLink ? "linked" : "unavailable";
  } catch (error) {
    if (error.code === 11000) return "client-has-modem";
    throw error;
  }
};

module.exports = {
  findInstallableModem, findInstallableOltModem, getPendingModemReplacement, installableModemFilter,
  installationFields, linkInstalledModem, readInventoryCode, recordOltInstalledModem, replacementNotReserved, replaceInstalledModem
};
