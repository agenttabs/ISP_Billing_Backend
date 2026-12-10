const fs = require("fs");
const net = require("net");
const path = require("path");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const stripTelnetNegotiation = (buffer) => {
  const output = [];

  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index];

    if (byte === 255) {
      const command = buffer[index + 1];
      if ([251, 252, 253, 254].includes(command)) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    output.push(byte);
  }

  return Buffer.from(output).toString("utf8");
};

const normalizeOutput = (value) =>
  String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/--\s*More\s*--/gi, "")
    .replace(/[\b\u0008]/g, "");

const normalizeMac = (value) => {
  const hex = String(value || "").replace(/[^a-f0-9]/gi, "").toUpperCase();
  if (hex.length !== 12) return "";
  return hex.match(/.{2}/g).join(":");
};

const getMacMatchKey = (value) => {
  const hex = String(value || "").replace(/[^a-f0-9]/gi, "").toUpperCase();
  return hex.length === 12 ? hex.slice(0, -2) : "";
};

const normalizeMacAddresses = (value) =>
  String(value || "")
    .replace(/\b[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}\b/gi, (match) =>
      normalizeMac(match)
    )
    .replace(/\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi, (match) =>
      normalizeMac(match)
    );

const normalizeSn = (value) =>
  String(value || "")
    .trim()
    .replace(/^SN:/i, "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();

const parseOnuNameFromLine = (line) => {
  const value = String(line || "");
  const match =
    value.match(/\bproperty\s+description\s+\$\$([^$]+)\$\$/i) ||
    value.match(/\b(?:ONU\s*)?Name\s*[:=]\s*([^,;|]+)/i) ||
    value.match(/\b(?:User\s*)?(?:Description|Desc)\s*[:=]\s*([^,;|]+)/i);

  return String(match?.[1] || "")
    .trim()
    .replace(/^["']|["']$/g, "");
};

const normalizePonPort = (value) => {
  const trimmed = String(value || "").trim();
  const match = trimmed.match(/^((?:gpon|epon))-(?:olt|onu)_(\d+\/\d+\/\d+)(?::\d+)?$/i);
  return match ? `${match[1].toLowerCase()}-olt_${match[2]}` : trimmed;
};

class TelnetSession {
  constructor({ host, port, timeoutMs, promptRegex }) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.promptRegex = promptRegex;
    this.socket = null;
    this.buffer = "";
    this.morePromptCount = 0;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(
        {
          host: this.host,
          port: this.port
        },
        () => {
          this.socket = socket;
          resolve();
        }
      );

      socket.setTimeout(this.timeoutMs);
      socket.on("data", (chunk) => {
        this.buffer += stripTelnetNegotiation(chunk);
      });
      socket.on("timeout", () => reject(new Error("Telnet connection timed out.")));
      socket.on("error", reject);
    });
  }

  writeLine(value) {
    this.socket.write(`${value}\r\n`);
  }

  async waitFor(patterns, label) {
    const deadline = Date.now() + this.timeoutMs;

    while (Date.now() < deadline) {
      const morePrompts = this.buffer.match(/--\s*More\s*--|More\?/gi) || [];
      if (morePrompts.length > this.morePromptCount) {
        this.morePromptCount = morePrompts.length;
        this.socket.write(" ");
      }

      const matchedPattern = patterns.find((pattern) => pattern.test(this.buffer));
      if (matchedPattern) {
        return this.buffer;
      }

      await sleep(120);
    }

    throw new Error(`Timed out waiting for ${label}. Last output: ${this.buffer.slice(-500)}`);
  }

  async login({ username, password, enablePassword }) {
    await this.waitFor(
      [/login[: ]*$/i, /username[: ]*$/i, /user name[: ]*$/i, /password[: ]*$/i, this.promptRegex],
      "login prompt"
    );

    if (/password[: ]*$/i.test(this.buffer)) {
      this.writeLine(password);
    } else if (!this.promptRegex.test(this.buffer)) {
      this.writeLine(username);
      await this.waitFor([/password[: ]*$/i], "password prompt");
      this.writeLine(password);
    }

    await this.waitFor([this.promptRegex], "OLT prompt");

    if (enablePassword) {
      this.clearBuffer();
      this.writeLine("enable");
      await this.waitFor([/password[: ]*$/i, this.promptRegex], "enable prompt");

      if (/password[: ]*$/i.test(this.buffer)) {
        this.writeLine(enablePassword);
        await this.waitFor([this.promptRegex], "privileged prompt");
      }
    }
  }

  clearBuffer() {
    this.buffer = "";
    this.morePromptCount = 0;
  }

  async runCommand(command) {
    this.clearBuffer();
    this.writeLine(command);
    const output = await this.waitFor([this.promptRegex], `prompt after "${command}"`);
    return normalizeMacAddresses(normalizeOutput(output));
  }

  close() {
    if (this.socket) {
      this.socket.end();
      this.socket.destroy();
    }
  }
}

const getOltConfig = () => {
  const baseInfoPorts = String(
    process.env.OLT_BASEINFO_PORTS || "gpon-olt_1/3/2,gpon-olt_1/3/3"
  )
    .split(",")
    .map(normalizePonPort)
    .filter(Boolean);
  const eponPorts = String(process.env.OLT_EPON_PORTS || "")
    .split(",")
    .map(normalizePonPort)
    .filter(Boolean);
  const allPorts = [...new Set([...baseInfoPorts, ...eponPorts])];

  return {
    host: String(process.env.OLT_HOST || "").trim(),
    port: Number(process.env.OLT_PORT || 23),
    username: String(process.env.OLT_USER || process.env.OLT_USERNAME || "").trim(),
    password: String(process.env.OLT_PASSWORD || ""),
    enablePassword: String(process.env.OLT_ENABLE_PASSWORD || ""),
    promptRegex: new RegExp(process.env.OLT_PROMPT_REGEX || "[>#]\\s*$"),
    timeoutMs: Number(process.env.OLT_TIMEOUT_MS || 60000),
    macCommand: String(process.env.OLT_SHOW_MAC_COMMAND || "show mac").trim(),
    vlanCommand: String(process.env.OLT_SHOW_VLAN_COMMAND || "show vlan").trim(),
    baseInfoCommandTemplate: String(process.env.OLT_BASEINFO_COMMAND_TEMPLATE || "").trim(),
    fiberCommandTemplate: String(
      process.env.OLT_FIBER_COMMAND_TEMPLATE ||
        process.env.OLT_OPTICAL_COMMAND_TEMPLATE ||
        "show pon power attenuation {onu}"
    ).trim(),
    gponFiberCommandTemplate: String(
      process.env.OLT_GPON_FIBER_COMMAND_TEMPLATE ||
        process.env.OLT_GPON_OPTICAL_COMMAND_TEMPLATE ||
        process.env.OLT_FIBER_COMMAND_TEMPLATE ||
        process.env.OLT_OPTICAL_COMMAND_TEMPLATE ||
        "show pon power attenuation {onu}"
    ).trim(),
    eponFiberCommandTemplate: String(
      process.env.OLT_EPON_FIBER_COMMAND_TEMPLATE ||
        process.env.OLT_EPON_OPTICAL_COMMAND_TEMPLATE ||
        process.env.OLT_FIBER_COMMAND_TEMPLATE ||
        process.env.OLT_OPTICAL_COMMAND_TEMPLATE ||
        "show pon power attenuation {onu}"
    ).trim(),
    baseInfoPorts: allPorts
  };
};

const parseMacRows = (text) => {
  const rows = [];
  const regex =
    /([0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4})\s+(\d+)\s+(\S+)\s+((?:gpon|epon)-onu_\d+\/\d+\/\d+:\d+)\s+([^\n]*)/gi;

  let match;
  while ((match = regex.exec(text)) !== null) {
    const macAddress = normalizeMac(match[1]);
    if (!macAddress) continue;

    rows.push({
      macAddress,
      vlan: String(match[2] || "").trim(),
      type: String(match[3] || "").trim(),
      oltPort: String(match[4] || "").trim(),
      vc: String(match[5] || "").trim()
    });
  }

  return rows;
};

const parseVlanRows = (text) => {
  const rows = [];
  const seen = new Set();

  for (const line of String(text || "").split("\n")) {
    const clean = line.trim();
    if (
      !clean ||
      /^[-\s]+$/.test(clean) ||
      /^ZXAN/i.test(clean) ||
      /^%/.test(clean) ||
      /vlan\s*id|vid|name|status|type/i.test(clean)
    ) {
      continue;
    }

    const match = clean.match(/\b([1-9]\d{0,3})\b/);
    if (!match) continue;

    const vlanId = Number(match[1]);
    if (!Number.isInteger(vlanId) || vlanId < 1 || vlanId > 4094 || seen.has(vlanId)) {
      continue;
    }

    const tokens = clean.split(/\s+/).filter(Boolean);
    const idIndex = tokens.findIndex((token) => Number(token) === vlanId);
    const name = tokens[idIndex + 1] && !/^(active|inactive|enable|disable|static|dynamic)$/i.test(tokens[idIndex + 1])
      ? tokens[idIndex + 1]
      : "";
    const status = tokens.find((token) => /^(active|inactive|enable|disable|up|down)$/i.test(token)) || "";

    seen.add(vlanId);
    rows.push({
      vlanId,
      name,
      status,
      rawLine: clean
    });
  }

  return rows.sort((a, b) => a.vlanId - b.vlanId);
};

const parseOnuRows = (text, sourceCommand) => {
  const rows = [];
  const regex =
    /((?:gpon|epon)-onu_\d+\/\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+(SN:\S+)\s+(\S+)/gi;

  let match;
  while ((match = regex.exec(text)) !== null) {
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const lineEnd = text.indexOf("\n", match.index);
    const sourceLine = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    const fiber = parseFiberReading(sourceLine);
    rows.push({
      oltPort: String(match[1] || "").trim(),
      name: parseOnuNameFromLine(sourceLine),
      onuType: String(match[2] || "").trim(),
      mode: String(match[3] || "").trim(),
      authInfo: normalizeSn(match[4]),
      onuState: String(match[5] || "").trim(),
      fiberRead: fiber.fiberRead,
      fiberStatus: fiber.fiberStatus,
      sourceCommand
    });
  }

  if (/show\s+epon\s+onu\s+state/i.test(sourceCommand)) {
    for (const line of String(text || "").split("\n")) {
      const stateMatch = line.match(
        /\b(epon-onu_\d+\/\d+\/\d+:\d+)\b\s+(\S+)\s+(\S+)\s+([0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})/i
      );
      if (!stateMatch) continue;

      const oltPort = String(stateMatch[1] || "").trim();
      if (rows.some((row) => row.oltPort === oltPort)) continue;

      const onlineStatus = String(stateMatch[2] || "").trim();
      const oamStatus = String(stateMatch[3] || "").trim();
      const fiber = parseFiberReading(line);
      rows.push({
        oltPort,
        name: parseOnuNameFromLine(line),
        macAddress: normalizeMac(stateMatch[4]),
        onuType: "",
        mode: "",
        authInfo: "",
        onuState: `${onlineStatus} / ${oamStatus}`,
        onlineStatus,
        oamStatus,
        fiberRead: fiber.fiberRead,
        fiberStatus: fiber.fiberStatus,
        sourceCommand
      });
    }
  }

  return rows;
};

const parsePendingOnuRows = (text, sourceCommand, technology = "") => {
  const rows = [];
  const normalizedTechnology = String(technology || "").trim().toUpperCase();
  const ignoredSnWords = new Set([
    "AUTHINFO",
    "AUTHORIZATION",
    "COMPLETE",
    "CONFIG",
    "DETECTED",
    "GPON",
    "INFORMATION",
    "INTERFACE",
    "PASSWORD",
    "RELATED",
    "SERIAL",
    "STATE",
    "STATUS",
    "TYPE",
    "UNCFG",
    "UNCONFIG",
    "UNCONFIGURED",
    "UNREGISTER"
  ]);
  const isValidPendingSn = (value) => {
    const normalized = normalizeSn(value);
    return (
      /^[A-Z]{4}[A-Z0-9]{4,28}$/.test(normalized) &&
      /\d/.test(normalized) &&
      !ignoredSnWords.has(normalized)
    );
  };

  for (const line of String(text || "").split("\n")) {
    const clean = line.trim();
    if (!clean || /^[-\s]+$/.test(clean) || /^ZXAN/i.test(clean)) {
      continue;
    }

    if (
      /^%/.test(clean) ||
      /no\s+related\s+information/i.test(clean) ||
      /no\s+information\s+to\s+show/i.test(clean) ||
      /invalid\s+(input|command)/i.test(clean) ||
      /marker\.invalid\s+command/i.test(clean)
    ) {
      continue;
    }

    if (
      /OnuIndex/i.test(clean) ||
      (/SN|MAC|Auth|Password|Type|State/i.test(clean) && !/\bSN:?\s*[A-Z0-9]{8,32}\b/i.test(clean))
    ) {
      continue;
    }

    const normalizedLine = clean.replace(/[|,;]/g, " ");
    const tokens = normalizedLine.split(/\s+/).filter(Boolean);
    const onuPortMatch = normalizedLine.match(/\b((?:gpon|epon)-onu_\d+\/\d+\/\d+(?::\d+)?)\b/i);
    const ponPortMatch = normalizedLine.match(/\b((?:gpon|epon)-olt_\d+\/\d+\/\d+)\b/i);
    const ponPathMatch = normalizedLine.match(/\b(\d+\/\d+\/\d+)\b/);
    const snMatch =
      normalizedLine.match(/\bSN:?\s*([A-Z0-9]{8,32})\b/i) ||
      normalizedLine.match(/\b(SERIAL|AUTHINFO|PASSWORD|LOID)\s*:?\s*([A-Z0-9]{8,32})\b/i) ||
      normalizedLine.match(/\b([A-Z]{4}[A-Z0-9]{4,28})\b/i);
    const macMatch = normalizedLine.match(/\b([0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})\b/i);
    const matchedSn = normalizeSn(snMatch?.[2] || snMatch?.[1] || "");
    const tokenSn = tokens.find((token) => isValidPendingSn(token));
    const tokenMac = tokens.find((token) =>
      /^([0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}|[0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i.test(token)
    );
    const authInfo = isValidPendingSn(matchedSn) ? matchedSn : normalizeSn(tokenSn || "");
    const macAddress = macMatch ? normalizeMac(macMatch[1]) : normalizeMac(tokenMac || "");
    const inferredTechnology =
      normalizedTechnology ||
      (String(onuPortMatch?.[1] || ponPortMatch?.[1] || "").toUpperCase().startsWith("EPON") ? "EPON" : "") ||
      (String(onuPortMatch?.[1] || ponPortMatch?.[1] || "").toUpperCase().startsWith("GPON") ? "GPON" : "");
    const inferredPonPort =
      String(ponPortMatch?.[1] || "").trim() ||
      (ponPathMatch && inferredTechnology
        ? `${inferredTechnology.toLowerCase()}-olt_${ponPathMatch[1]}`
        : "");

    if (!onuPortMatch && !inferredPonPort && !authInfo && !macAddress) {
      continue;
    }

    const fiber = parseFiberReading(clean);
    rows.push({
      oltPort: String(onuPortMatch?.[1] || "").trim(),
      ponPort: inferredPonPort,
      name: parseOnuNameFromLine(clean),
      authInfo,
      macAddress,
      onuType: "",
      onuState: "PENDING",
      status: "PENDING AUTHORIZATION",
      technology: inferredTechnology,
      fiberRead: fiber.fiberRead,
      fiberStatus: fiber.fiberStatus,
      sourceCommand,
      rawLine: clean
    });
  }

  return rows;
};

const toPonPort = (onuPort) => {
  const match = String(onuPort || "").match(/^((?:gpon|epon))-onu_(\d+\/\d+\/\d+):\d+$/i);
  return match ? `${match[1].toLowerCase()}-olt_${match[2]}` : "";
};

const buildBaseInfoCommand = (port, template) => {
  const type = String(port || "").toLowerCase().startsWith("epon-olt") ? "epon" : "gpon";
  const commandTemplate =
    template ||
    (type === "epon" ? "show epon onu state {port}" : "show gpon onu baseinfo {port}");
  return commandTemplate
    .replace(/\{type\}/gi, type)
    .replace(/\{port\}/gi, port);
};

const buildFiberCommand = (onuPort, template) => {
  if (!onuPort || !template) return "";
  return template
    .replace(/\{onu\}/gi, onuPort)
    .replace(/\{port\}/gi, onuPort);
};

const getFiberCommandTemplate = (config, typeOrPort) => {
  const normalized = String(typeOrPort || "").trim().toUpperCase();
  if (normalized === "EPON" || normalized.startsWith("EPON-ONU")) {
    return config.eponFiberCommandTemplate || config.fiberCommandTemplate;
  }

  if (normalized === "GPON" || normalized.startsWith("GPON-ONU")) {
    return config.gponFiberCommandTemplate || config.fiberCommandTemplate;
  }

  return config.fiberCommandTemplate;
};

const buildLiveCommand = ({ template, onuPort, authInfo }) => {
  if (!template || !onuPort) return "";
  const ponPort = toPonPort(onuPort);
  return template
    .replace(/\{onu\}/gi, onuPort)
    .replace(/\{port\}/gi, onuPort)
    .replace(/\{pon\}/gi, ponPort)
    .replace(/\{sn\}/gi, authInfo || "");
};

const parseFiberReading = (text) => {
  const clean = String(text || "");
  const rxMatches = [...clean.matchAll(/\bRx\s*:?\s*(-?\d+(?:\.\d+)?)\s*\(?\s*dBm\s*\)?/gi)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value) && Math.abs(value) < 100);
  const dbmMatches = rxMatches.length
    ? rxMatches
    : [...clean.matchAll(/(-?\d+(?:\.\d+)?)\s*\(?\s*dBm\s*\)?/gi)]
        .map((match) => Number(match[1]))
        .filter((value) => Number.isFinite(value) && Math.abs(value) < 100);
  const uniqueReadings = [...new Set(dbmMatches.map((value) => Number(value.toFixed(3))))];
  const fiberRead = uniqueReadings.length
    ? uniqueReadings.map((value) => `${value} dBm`).join(" / ")
    : "";
  const lower = clean.toLowerCase();
  let fiberStatus = "";

  if (/offline|los|loss|fail|abnormal/.test(lower)) {
    fiberStatus = "BAD";
  } else if (uniqueReadings.length) {
    const hasGoodReading = uniqueReadings.some((reading) => reading >= -27 && reading <= -8);
    fiberStatus = hasGoodReading ? "OK" : "CHECK";
  } else if (/online|working|normal|complete|ok|ready/.test(lower)) {
    fiberStatus = "OK";
  }

  return {
    fiberRead,
    fiberStatus,
    rawFiberOutput: clean.trim()
  };
};

const parseLiveOnuStatus = (text, onuPort, fallbackStatus = "") => {
  const clean = String(text || "").trim();
  const line = clean
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.toLowerCase().includes(String(onuPort || "").toLowerCase()));

  if (!line) {
    return fallbackStatus;
  }

  if (/offline|los|down|disable|disabled|fail/i.test(line)) {
    return "offline";
  }

  if (/online|ready|working|up|enable|enabled|ok|o5|o7/i.test(line)) {
    return "online";
  }

  const fields = line.split(/\s+/).filter(Boolean);
  return fields.slice(1).join(" ") || fallbackStatus;
};

const parseFiberLength = (text) => {
  const clean = String(text || "");
  const kmMatch = clean.match(/(\d+(?:\.\d+)?)\s*km\b/i);
  if (kmMatch) return `${kmMatch[1]} km`;

  const meterMatch = clean.match(/(\d+(?:\.\d+)?)\s*(?:m|meter|meters)\b/i);
  if (meterMatch) return `${meterMatch[1]} m`;

  const distanceLine = clean
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /distance|length/i.test(line));

  return distanceLine || "";
};

const parseRunningConfigOnuName = (text) => parseOnuNameFromLine(text);

const formatProfileSpeed = (value) => {
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed <= 0) return "";
  if (speed >= 1000000) return `${speed / 1000000}G`;
  if (speed >= 1000) return `${speed / 1000}M`;
  return String(speed);
};

const parseRunningConfigDetails = (text) => {
  const clean = String(text || "");
  const servicePortMatch = clean.match(/\bservice-port\s+(\d+)\s+vport\s+(\d+)\s+user-vlan\s+(\S+)\s+vlan\s+(\d+)/i);
  const upstreamMatch = clean.match(/\bsla\s+upstream\b[^\n]*?\bmaximum\s+(\d+)/i);
  const downstreamMatch = clean.match(/\bsla\s+downstream\b[^\n]*?\bmaximum\s+(\d+)/i);
  const userVlanToken = String(servicePortMatch?.[3] || "");
  const vlanValue = String(servicePortMatch?.[4] || "");
  const isNumericUserVlan = /^\d+$/.test(userVlanToken);
  const vlanMatches = [...clean.matchAll(/\bvlan\s+(\d+)\b/gi)]
    .map((match) => match[1])
    .filter(Boolean);
  const attachedVlans = [...new Set(vlanMatches)].join(", ");

  return {
    onuName: parseRunningConfigOnuName(clean),
    adminState: /\badmin\s+enable\b/i.test(clean)
      ? "Enabled"
      : /\badmin\s+disable\b/i.test(clean)
        ? "Disabled"
        : "",
    servicePortId: servicePortMatch?.[1] || "",
    vport: servicePortMatch?.[2] || "",
    userVlanMode: userVlanToken,
    cvlan: isNumericUserVlan ? "" : vlanValue,
    userVlan: userVlanToken || vlanValue,
    attachedVlans,
    uploadProfile: formatProfileSpeed(upstreamMatch?.[1]),
    downloadProfile: formatProfileSpeed(downstreamMatch?.[1]),
    encrypt: /\bencrypt\b[^\n]*\benable\b/i.test(clean)
      ? "Enabled"
      : /\bencrypt\b[^\n]*\bdisable\b/i.test(clean)
        ? "Disabled"
        : "",
    rawRunningConfig: clean.trim()
  };
};

const runLiveOnuDetails = async ({ onuPort, authInfo, type }) => {
  const config = getOltConfig();

  if (!config.host || !config.username || !config.password || !onuPort) {
    return {
      status: "",
      fiberRead: "",
      fiberStatus: "",
      fiberLength: "",
      commandsRun: [],
      error: !onuPort ? "No OLT ONU port found for live detail check." : ""
    };
  }

  const normalizedType = String(type || "").trim().toUpperCase();
  const statusTemplate = String(
    normalizedType === "GPON"
      ? process.env.OLT_GPON_STATUS_COMMAND_TEMPLATE || "show gpon onu state {pon}"
      : process.env.OLT_EPON_STATUS_COMMAND_TEMPLATE || "show epon onu state {pon}"
  ).trim();
  const lengthTemplate = String(
    normalizedType === "GPON"
      ? process.env.OLT_GPON_LENGTH_COMMAND_TEMPLATE || "show pon onu distance {onu}"
      : process.env.OLT_EPON_LENGTH_COMMAND_TEMPLATE || ""
  ).trim();

  const session = new TelnetSession(config);
  const commandsRun = [];

  try {
    await session.connect();
    await session.login({
      username: config.username,
      password: config.password,
      enablePassword: config.enablePassword
    });

    const setupCommand = String(process.env.OLT_SETUP_COMMAND || "terminal length 0").trim();
    if (setupCommand) {
      try {
        await session.runCommand(setupCommand);
        commandsRun.push(setupCommand);
      } catch (_) {
        commandsRun.push(`${setupCommand} (ignored)`);
      }
    }

    let liveStatus = "";
    const statusCommand = buildLiveCommand({ template: statusTemplate, onuPort, authInfo });
    if (statusCommand) {
      const statusOutput = await session.runCommand(statusCommand);
      commandsRun.push(statusCommand);
      liveStatus = parseLiveOnuStatus(statusOutput, onuPort);
    }

    let fiber = {
      fiberRead: "",
      fiberStatus: "",
      rawFiberOutput: ""
    };
    const fiberCommand = buildFiberCommand(
      onuPort,
      getFiberCommandTemplate(config, normalizedType || onuPort)
    );
    if (fiberCommand) {
      const fiberOutput = await session.runCommand(fiberCommand);
      commandsRun.push(fiberCommand);
      fiber = parseFiberReading(fiberOutput);
    }

    let fiberLength = "";
    const lengthCommand = buildLiveCommand({ template: lengthTemplate, onuPort, authInfo });
    if (lengthCommand) {
      const lengthOutput = await session.runCommand(lengthCommand);
      commandsRun.push(lengthCommand);
      fiberLength = parseFiberLength(lengthOutput);
    }

    return {
      status: liveStatus,
      fiberRead: fiber.fiberRead,
      fiberStatus: fiber.fiberStatus,
      fiberLength,
      fiberCommand,
      commandsRun,
      error: ""
    };
  } catch (error) {
    return {
      status: "",
      fiberRead: "",
      fiberStatus: "CHECK FAILED",
      fiberLength: "",
      fiberCommand: "",
      commandsRun,
      error: error.message
    };
  } finally {
    session.close();
  }
};

const runLiveOnuFiberBatch = async (items = []) => {
  const config = getOltConfig();
  const limit = Math.max(1, Number(process.env.OLT_ONU_FIBER_BATCH_LIMIT || 25));
  const targets = items
    .map((item) => ({
      key: String(item.key || item.oltPort || "").trim(),
      onuPort: String(item.oltPort || "").trim(),
      authInfo: String(item.authInfo || "").trim(),
      type: String(item.type || item.technology || "").trim().toUpperCase()
    }))
    .filter((item) => item.onuPort)
    .slice(0, limit);

  if (!config.host || !config.username || !config.password) {
    throw new Error("Missing OLT telnet config. Set OLT_HOST, OLT_USER, and OLT_PASSWORD in backend .env.");
  }

  if (targets.length === 0) {
    return {
      results: [],
      commandsRun: [],
      limit
    };
  }

  const session = new TelnetSession(config);
  const commandsRun = [];
  const results = [];

  try {
    await session.connect();
    await session.login({
      username: config.username,
      password: config.password,
      enablePassword: config.enablePassword
    });

    const setupCommand = String(process.env.OLT_SETUP_COMMAND || "terminal length 0").trim();
    if (setupCommand) {
      try {
        await session.runCommand(setupCommand);
        commandsRun.push(setupCommand);
      } catch (_) {
        commandsRun.push(`${setupCommand} (ignored)`);
      }
    }

    for (const target of targets) {
      const fiberCommand = buildFiberCommand(
        target.onuPort,
        getFiberCommandTemplate(config, target.type || target.onuPort)
      );
      const lengthTemplate = String(
        target.type === "GPON"
          ? process.env.OLT_GPON_LENGTH_COMMAND_TEMPLATE || "show pon onu distance {onu}"
          : process.env.OLT_EPON_LENGTH_COMMAND_TEMPLATE || ""
      ).trim();
      const configTemplate = String(
        process.env.OLT_ONU_CONFIG_COMMAND_TEMPLATE || "show running-config interface {onu}"
      ).trim();
      const lengthCommand = buildLiveCommand({
        template: lengthTemplate,
        onuPort: target.onuPort,
        authInfo: target.authInfo
      });
      const configCommand = buildLiveCommand({
        template: configTemplate,
        onuPort: target.onuPort,
        authInfo: target.authInfo
      });

      let fiber = {
        fiberRead: "",
        fiberStatus: "",
        rawFiberOutput: ""
      };
      let fiberLength = "";
      let configDetails = {
        onuName: ""
      };
      let error = "";

      try {
        if (fiberCommand) {
          const fiberOutput = await session.runCommand(fiberCommand);
          commandsRun.push(fiberCommand);
          fiber = parseFiberReading(fiberOutput);
        }

        if (lengthCommand) {
          const lengthOutput = await session.runCommand(lengthCommand);
          commandsRun.push(lengthCommand);
          fiberLength = parseFiberLength(lengthOutput);
        }

        if (configCommand) {
          const configOutput = await session.runCommand(configCommand);
          commandsRun.push(configCommand);
          configDetails = parseRunningConfigDetails(configOutput);
        }
      } catch (err) {
        error = err.message;
      }

      results.push({
        key: target.key || target.onuPort,
        oltPort: target.onuPort,
        fiberRead: fiber.fiberRead,
        fiberStatus: error ? "CHECK FAILED" : fiber.fiberStatus,
        fiberLength,
        ...configDetails,
        error
      });
    }

    return {
      results,
      commandsRun,
      limit
    };
  } finally {
    session.close();
  }
};

const findMacMatch = (rows, macAddress) => {
  const normalizedMac = normalizeMac(macAddress);
  const macMatchKey = getMacMatchKey(normalizedMac);
  if (!normalizedMac) return null;

  return (
    rows.find((row) => row.macAddress === normalizedMac && row.vlan === "100") ||
    rows.find((row) => getMacMatchKey(row.macAddress) === macMatchKey && row.vlan === "100") ||
    rows.find((row) => row.macAddress === normalizedMac) ||
    rows.find((row) => getMacMatchKey(row.macAddress) === macMatchKey) ||
    null
  );
};

const getDumpDir = () =>
  path.resolve(process.env.OLT_DUMP_DIR || path.join(__dirname, "..", "migration", "olt-dumps"));

const readDumpFile = (filePath) => {
  if (!fs.existsSync(filePath)) return "";
  return fs.readFileSync(filePath, "utf8");
};

const findGponBaseInfoFromDumps = (dumpDir, oltPort) => {
  if (!oltPort || !fs.existsSync(dumpDir)) return null;

  const files = fs
    .readdirSync(dumpDir)
    .filter((file) => /^show-gpon-onu-baseinfo-.*\.txt$/i.test(file));

  for (const file of files) {
    const rows = parseOnuRows(readDumpFile(path.join(dumpDir, file)), file);
    const found = rows.find((row) => row.oltPort === oltPort);
    if (found) return found;
  }

  return null;
};

const findEponStateFromDumps = (dumpDir, macAddress) => {
  if (!macAddress || !fs.existsSync(dumpDir)) return null;

  const normalizedMac = normalizeMac(macAddress);
  const macMatchKey = getMacMatchKey(normalizedMac);
  const files = fs
    .readdirSync(dumpDir)
    .filter((file) => /^show-epon-onu-state-.*\.txt$/i.test(file));

  for (const file of files) {
    const rows = parseOnuRows(readDumpFile(path.join(dumpDir, file)), "show epon onu state");
    const found =
      rows.find((row) => row.macAddress === normalizedMac) ||
      rows.find((row) => getMacMatchKey(row.macAddress) === macMatchKey) ||
      null;

    if (found) return found;
  }

  return null;
};

const lookupOltFromDumpsByMac = (macAddress) => {
  const normalizedMac = normalizeMac(macAddress);
  if (!normalizedMac) {
    return {
      found: false,
      source: "DUMP_FILES",
      macMatch: null,
      onuMatch: null,
      type: "",
      error: "No valid MAC address for OLT dump lookup."
    };
  }

  const dumpDir = getDumpDir();
  const showMacText = readDumpFile(path.join(dumpDir, "show-mac.txt"));
  const macRows = parseMacRows(showMacText);
  const gponRows = macRows.filter((row) => /^gpon-onu_/i.test(row.oltPort));
  const gponMacMatch = findMacMatch(gponRows, normalizedMac);

  if (gponMacMatch) {
    return {
      found: true,
      source: "DUMP_FILES",
      type: "GPON",
      macMatch: gponMacMatch,
      onuMatch: findGponBaseInfoFromDumps(dumpDir, gponMacMatch.oltPort),
      error: ""
    };
  }

  const eponStateMatch = findEponStateFromDumps(dumpDir, normalizedMac);
  if (eponStateMatch) {
    return {
      found: true,
      source: "DUMP_FILES",
      type: "EPON",
      macMatch: {
        macAddress: eponStateMatch.macAddress,
        vlan: "",
        type: "EPON_STATE",
        oltPort: eponStateMatch.oltPort,
        vc: ""
      },
      onuMatch: eponStateMatch,
      error: ""
    };
  }

  return {
    found: false,
    source: "DUMP_FILES",
    type: "",
    macMatch: null,
    onuMatch: null,
    error: "MAC was not found in GPON or EPON dump files."
  };
};

const getDumpFileMtime = (dumpDir, fileName) => {
  try {
    return fs.statSync(path.join(dumpDir, fileName)).mtime;
  } catch (_error) {
    return null;
  }
};

const runDumpOltOnuSummary = () => {
  const dumpDir = getDumpDir();
  const rows = [];

  if (!fs.existsSync(dumpDir)) {
    return {
      generatedAt: new Date(),
      source: "DUMP_FILES",
      dumpDir,
      rows,
      summary: {
        total: 0,
        authorized: 0,
        pending: 0,
        online: 0,
        offline: 0
      },
      error: "OLT dump folder was not found."
    };
  }

  const files = fs.readdirSync(dumpDir);
  const macFiles = ["show-mac.txt", "show-epon-mac.txt"].filter((file) =>
    files.some((existing) => existing.toLowerCase() === file.toLowerCase())
  );
  const macRows = macFiles.flatMap((file) => parseMacRows(readDumpFile(path.join(dumpDir, file))));
  const macByPort = new Map(macRows.map((row) => [String(row.oltPort || "").trim().toUpperCase(), row]));
  const sourceTimes = macFiles.map((file) => getDumpFileMtime(dumpDir, file)).filter(Boolean);

  files
    .filter((file) => /^show-gpon-onu-baseinfo-.*\.txt$/i.test(file))
    .forEach((file) => {
      const mtime = getDumpFileMtime(dumpDir, file);
      if (mtime) sourceTimes.push(mtime);
      parseOnuRows(readDumpFile(path.join(dumpDir, file)), file).forEach((row) => {
        const portKey = String(row.oltPort || "").trim().toUpperCase();
        const macMatch = macByPort.get(portKey) || {};
        rows.push({
          technology: "GPON",
          status: getOnuDisplayStatus(row),
          name: row.name || "",
          authInfo: row.authInfo || "",
          macAddress: row.macAddress || macMatch.macAddress || "",
          oltPort: row.oltPort || "",
          ponPort: toPonPort(row.oltPort),
          onuType: row.onuType || "",
          onuState: row.onuState || "",
          fiberRead: row.fiberRead || "",
          fiberStatus: row.fiberStatus || "",
          vlan: macMatch.vlan || "",
          sourceCommand: file
        });
      });
    });

  files
    .filter((file) => /^show-epon-onu-state-.*\.txt$/i.test(file))
    .forEach((file) => {
      const mtime = getDumpFileMtime(dumpDir, file);
      if (mtime) sourceTimes.push(mtime);
      parseOnuRows(readDumpFile(path.join(dumpDir, file)), "show epon onu state").forEach((row) => {
        const portKey = String(row.oltPort || "").trim().toUpperCase();
        const macMatch = macByPort.get(portKey) || {};
        rows.push({
          technology: "EPON",
          status: getOnuDisplayStatus(row),
          name: row.name || "",
          authInfo: row.authInfo || "",
          macAddress: row.macAddress || macMatch.macAddress || "",
          oltPort: row.oltPort || "",
          ponPort: toPonPort(row.oltPort),
          onuType: row.onuType || "",
          onuState: row.onuState || "",
          fiberRead: row.fiberRead || "",
          fiberStatus: row.fiberStatus || "",
          vlan: macMatch.vlan || "",
          sourceCommand: file
        });
      });
    });

  files
    .filter((file) => /^show-(?:gpon|epon)-onu-(?:uncfg|unauth).*\.txt$/i.test(file))
    .forEach((file) => {
      const mtime = getDumpFileMtime(dumpDir, file);
      if (mtime) sourceTimes.push(mtime);
      const technology = /^show-epon/i.test(file) ? "EPON" : "GPON";
      rows.push(...parsePendingOnuRows(readDumpFile(path.join(dumpDir, file)), file, technology));
    });

  rows.sort((a, b) =>
    String(a.oltPort || a.ponPort || "").localeCompare(String(b.oltPort || b.ponPort || ""), undefined, {
      numeric: true,
      sensitivity: "base"
    })
  );

  const pendingCount = rows.filter((row) => String(row.status || "").toUpperCase().includes("PENDING")).length;
  const authorizedCount = rows.length - pendingCount;

  return {
    generatedAt: sourceTimes.length
      ? new Date(Math.max(...sourceTimes.map((date) => date.getTime())))
      : new Date(),
    source: "DUMP_FILES",
    dumpDir,
    rows,
    summary: {
      total: rows.length,
      authorized: authorizedCount,
      pending: pendingCount,
      online: rows.filter((row) => row.status === "ONLINE").length,
      offline: rows.filter((row) => row.status === "OFFLINE").length
    }
  };
};

const runLiveOltLookup = async ({ macAddress, authInfo, technology, macCheckOnly = false }) => {
  const config = getOltConfig();

  if (!config.host || !config.username || !config.password) {
    throw new Error("Missing OLT telnet config. Set OLT_HOST, OLT_USER, and OLT_PASSWORD in backend .env.");
  }

  const session = new TelnetSession(config);
  const commandsRun = [];

  try {
    await session.connect();
    await session.login({
      username: config.username,
      password: config.password,
      enablePassword: config.enablePassword
    });

    const setupCommand = String(process.env.OLT_SETUP_COMMAND || "terminal length 0").trim();
    if (setupCommand) {
      try {
        await session.runCommand(setupCommand);
        commandsRun.push(setupCommand);
      } catch (_) {
        commandsRun.push(`${setupCommand} (ignored)`);
      }
    }

    let macRows = [];
    let onuRows = [];
    const normalizedMac = normalizeMac(macAddress);
    const normalizedSn = normalizeSn(authInfo);

    const macOutput = await session.runCommand(config.macCommand);
    commandsRun.push(config.macCommand);
    macRows = parseMacRows(macOutput);

    const normalizedMacMatchKey = getMacMatchKey(normalizedMac);
    const exactMatches = (rows) => new Map(rows
      .filter((row) => row.macAddress === normalizedMac)
      .map((row) => [row.oltPort.toLowerCase(), row]));
    const exactPorts = macCheckOnly ? exactMatches(macRows) : null;
    if (exactPorts?.size > 1) return { ambiguous: true };
    let macMatch = macCheckOnly
      ? exactPorts.values().next().value || null
      : findMacMatch(macRows, normalizedMac);

    const normalizedTechnology = String(technology || "").trim().toLowerCase();
    const configuredPorts = normalizedTechnology
      ? config.baseInfoPorts.filter((port) =>
          String(port || "").toLowerCase().startsWith(`${normalizedTechnology}-olt`)
        )
      : config.baseInfoPorts;
    const portsToScan = new Set(macCheckOnly
      ? (macMatch ? [] : configuredPorts.filter((port) => port.startsWith("epon-olt")))
      : configuredPorts);
    if (macMatch?.oltPort) {
      const ponPort = toPonPort(macMatch.oltPort);
      if (ponPort) portsToScan.add(ponPort);
    }

    for (const port of portsToScan) {
      const command = buildBaseInfoCommand(port, config.baseInfoCommandTemplate);
      const output = await session.runCommand(command);
      commandsRun.push(command);
      onuRows = onuRows.concat(parseOnuRows(output, command));
    }

    let onuMatch = normalizedSn
      ? onuRows.find((row) => row.authInfo === normalizedSn) || null
      : null;

    if (!onuMatch && macMatch?.oltPort) {
      onuMatch = onuRows.find((row) => row.oltPort.toLowerCase() === macMatch.oltPort.toLowerCase()) || null;
    }

    if (!macMatch && onuMatch?.oltPort) {
      macMatch =
        macRows.find((row) => row.oltPort === onuMatch.oltPort && row.vlan === "100") ||
        macRows.find((row) => row.oltPort === onuMatch.oltPort) ||
        null;
    }

    if (!macMatch && normalizedMac) {
      const eponPorts = macCheckOnly ? exactMatches(onuRows) : null;
      if (eponPorts?.size > 1) return { ambiguous: true };
      const eponStateMatch = macCheckOnly
        ? eponPorts.values().next().value || null
        : onuRows.find((row) => row.macAddress === normalizedMac) ||
        onuRows.find((row) => getMacMatchKey(row.macAddress) === normalizedMacMatchKey) ||
        null;

      if (eponStateMatch) {
        onuMatch = eponStateMatch;
        macMatch = {
          macAddress: eponStateMatch.macAddress,
          vlan: "",
          type: "EPON_STATE",
          oltPort: eponStateMatch.oltPort,
          vc: ""
        };
      }
    }

    if (macCheckOnly) return { macMatch, onuMatch };

    let fiber = {
      fiberRead: "",
      fiberStatus: "",
      rawFiberOutput: "",
      fiberCommand: "",
      error: ""
    };
    const fiberOnuPort = macMatch?.oltPort || onuMatch?.oltPort || "";
    const oltType = String(fiberOnuPort).toUpperCase().startsWith("EPON-ONU")
      ? "EPON"
      : String(fiberOnuPort).toUpperCase().startsWith("GPON-ONU")
        ? "GPON"
        : "";
    const fiberCommand = buildFiberCommand(
      fiberOnuPort,
      getFiberCommandTemplate(config, oltType || fiberOnuPort)
    );
    if (fiberCommand) {
      try {
        const fiberOutput = await session.runCommand(fiberCommand);
        commandsRun.push(fiberCommand);
        fiber = {
          ...parseFiberReading(fiberOutput),
          fiberCommand,
          error: ""
        };
      } catch (error) {
        fiber = {
          fiberRead: "",
          fiberStatus: "CHECK FAILED",
          rawFiberOutput: "",
          fiberCommand,
          error: error.message
        };
      }
    }

    return {
      commandsRun,
      macRowsFound: macRows.length,
      onuRowsFound: onuRows.length,
      macMatch,
      onuMatch,
      fiber
    };
  } finally {
    session.close();
  }
};

const getOnuDisplayStatus = (row = {}) => {
  const stateText = [
    row.status,
    row.onuState,
    row.onlineStatus,
    row.oamStatus,
    row.rawLine
  ]
    .map((value) => String(value || "").trim().toUpperCase())
    .filter(Boolean)
    .join(" ");

  if (/PENDING|UNCFG|UNCONFIG|UNAUTH|UNREGISTER|AUTHORIZATION/.test(stateText)) {
    return "PENDING";
  }

  if (/LOS|OFFLINE|DOWN|FAIL|DYING|POWER-OFF/.test(stateText)) {
    return "OFFLINE";
  }

  if (/ONLINE|READY|COMPLETE|WORKING|OK|O5|O7|UP/.test(stateText)) {
    return "ONLINE";
  }

  return stateText || "-";
};

const runLiveOltOnuSummary = async () => {
  const config = getOltConfig();

  if (!config.host || !config.username || !config.password) {
    throw new Error("Missing OLT telnet config. Set OLT_HOST, OLT_USER, and OLT_PASSWORD in backend .env.");
  }

  const session = new TelnetSession(config);
  const commandsRun = [];

  try {
    await session.connect();
    await session.login({
      username: config.username,
      password: config.password,
      enablePassword: config.enablePassword
    });

    const setupCommand = String(process.env.OLT_SETUP_COMMAND || "terminal length 0").trim();
    if (setupCommand) {
      try {
        await session.runCommand(setupCommand);
        commandsRun.push(setupCommand);
      } catch (_) {
        commandsRun.push(`${setupCommand} (ignored)`);
      }
    }

    const macOutput = await session.runCommand(config.macCommand);
    commandsRun.push(config.macCommand);
    const macRows = parseMacRows(macOutput);
    const macByPort = new Map(macRows.map((row) => [String(row.oltPort || "").trim().toUpperCase(), row]));
    const authorizedRows = [];

    for (const port of config.baseInfoPorts) {
      const command = buildBaseInfoCommand(port, config.baseInfoCommandTemplate);
      const output = await session.runCommand(command);
      commandsRun.push(command);
      const technology = String(port || "").toUpperCase().startsWith("EPON") ? "EPON" : "GPON";

      parseOnuRows(output, command).forEach((row) => {
        const portKey = String(row.oltPort || "").trim().toUpperCase();
        const macMatch = macByPort.get(portKey) || {};
        authorizedRows.push({
          technology,
          status: getOnuDisplayStatus(row),
          name: row.name || "",
          authInfo: row.authInfo || "",
          macAddress: row.macAddress || macMatch.macAddress || "",
          oltPort: row.oltPort || "",
          ponPort: toPonPort(row.oltPort),
          onuType: row.onuType || "",
          onuState: row.onuState || "",
          fiberRead: row.fiberRead || "",
          fiberStatus: row.fiberStatus || "",
          vlan: macMatch.vlan || "",
          sourceCommand: command
        });
      });
    }

    const pendingRows = [];
    const pendingCommands = [
      {
        technology: "",
        command: String(process.env.OLT_PENDING_COMMAND || "show pon onu uncfg").trim()
      },
      {
        technology: "GPON",
        command: String(process.env.OLT_GPON_PENDING_COMMAND || "").trim()
      },
      {
        technology: "EPON",
        command: String(process.env.OLT_EPON_PENDING_COMMAND || "").trim()
      }
    ].filter((item, index, list) =>
      item.command && list.findIndex((candidate) => candidate.command.toLowerCase() === item.command.toLowerCase()) === index
    );

    for (const item of pendingCommands) {
      try {
        const output = await session.runCommand(item.command);
        commandsRun.push(item.command);
        pendingRows.push(...parsePendingOnuRows(output, item.command, item.technology));
      } catch (error) {
        commandsRun.push(`${item.command} (failed: ${error.message})`);
      }
    }

    const rows = [...pendingRows, ...authorizedRows].sort((a, b) =>
      String(a.oltPort || a.ponPort || "").localeCompare(String(b.oltPort || b.ponPort || ""), undefined, {
        numeric: true,
        sensitivity: "base"
      })
    );

    return {
      generatedAt: new Date(),
      rows,
      commandsRun,
      summary: {
        total: rows.length,
        authorized: authorizedRows.length,
        pending: pendingRows.length,
        online: authorizedRows.filter((row) => row.status === "ONLINE").length,
        offline: authorizedRows.filter((row) => row.status === "OFFLINE").length
      }
    };
  } finally {
    session.close();
  }
};

const runLiveOltVlans = async () => {
  const config = getOltConfig();

  if (!config.host || !config.username || !config.password) {
    throw new Error("Missing OLT telnet config. Set OLT_HOST, OLT_USER, and OLT_PASSWORD in backend .env.");
  }

  const session = new TelnetSession(config);
  const commandsRun = [];

  try {
    await session.connect();
    await session.login({
      username: config.username,
      password: config.password,
      enablePassword: config.enablePassword
    });

    const setupCommand = String(process.env.OLT_SETUP_COMMAND || "terminal length 0").trim();
    if (setupCommand) {
      try {
        await session.runCommand(setupCommand);
        commandsRun.push(setupCommand);
      } catch (_) {
        commandsRun.push(`${setupCommand} (ignored)`);
      }
    }

    const output = await session.runCommand(config.vlanCommand);
    commandsRun.push(config.vlanCommand);

    return {
      generatedAt: new Date(),
      rows: parseVlanRows(output),
      commandsRun
    };
  } finally {
    session.close();
  }
};

module.exports = {
  lookupOltFromDumpsByMac,
  normalizeMac,
  normalizeSn,
  runDumpOltOnuSummary,
  runLiveOnuFiberBatch,
  runLiveOnuDetails,
  runLiveOltLookup,
  runLiveOltOnuSummary,
  runLiveOltVlans
};
