import {
  ADB_SERIAL_MAX_LENGTH,
  LINK_ADB_REVERSE_PORT,
  LINK_DEFAULT_PORT,
  isValidFingerprint,
  parseManualEndpoint,
  type TransportPreference,
} from "@clopsie/link-core";
import { parseHeaderArgument } from "./ai/config.js";
import { analysisFormatForPath, ANALYSIS_FORMAT_ERROR } from "./ai/input.js";
import { BRIDGE_DEFAULT_PORT } from "./bridge/constants.js";

export type { TransportPreference };

export type Command =
  | { kind: "help"; topic?: "ai" | "link" | "bridge" }
  | { kind: "version" }
  | { kind: "doctor"; json: boolean }
  | { kind: "sources"; json: boolean }
  | {
      kind: "record";
      out?: string;
      source?: string;
      maxSeconds?: number;
      fps?: number;
      microphone: boolean | string;
      cursor: boolean;
      json: boolean;
    }
  | AiCommand
  | LinkCommand
  | BridgeCommand;

export type AiCommand =
  | { kind: "ai"; action: "providers"; search?: string; json: boolean }
  | { kind: "ai"; action: "models"; provider: string; search?: string; json: boolean }
  | {
      kind: "ai";
      action: "configure";
      provider: string;
      model: string;
      endpoint?: string;
      protocol?: string;
      headers: Record<string, string>;
    }
  | { kind: "ai"; action: "status"; json: boolean }
  | { kind: "ai"; action: "test"; json: boolean }
  | { kind: "ai"; action: "analyze"; file: string; json: boolean };

export type LinkCommand =
  | {
      kind: "link";
      action: "status";
      json: boolean;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
    }
  | {
      kind: "link";
      action: "devices";
      json: boolean;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      manual: string[];
      includeMdns: boolean;
      includeAdb: boolean;
      includeBroadcast?: boolean;
      includeSweep?: boolean;
      includeTailscale?: boolean;
      explain?: boolean;
      cidr?: string;
      timeoutMs?: number;
    }
  | {
      kind: "link";
      action: "pair";
      mode: "host";
      port: number;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      codeLength?: number;
      ttlMs?: number;
      timeoutMs?: number;
      qr?: boolean;
      sas?: boolean | string;
    }
  | {
      kind: "link";
      action: "pair";
      mode: "client";
      port: number;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      host?: string;
      serial?: string;
      manual?: string;
      tailscale?: string;
      qr?: string;
      code?: string;
      fingerprint?: string;
      timeoutMs?: number;
      sas?: boolean | string;
      trustQrSas?: boolean;
    }
  | {
      kind: "link";
      action: "listen";
      port: number;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      out?: string;
      timeoutMs?: number;
      autoAccept?: boolean;
      maxTransferBytes?: number;
      maxPendingOffers?: number;
    }
  | {
      kind: "link";
      action: "watch";
      adb: boolean;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      out?: string;
      intervalMs: number;
      timeoutMs?: number;
      once: boolean;
      autoAccept?: boolean;
      maxTransferBytes?: number;
      maxPendingOffers?: number;
    }
  | {
      kind: "link";
      action: "send";
      path: string;
      to: string;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      bundle: boolean;
    }
  | {
      kind: "link";
      action: "pull";
      to: string;
      scope: "latest" | "all";
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
      out?: string;
      timeoutMs?: number;
      autoAccept?: boolean;
      maxTransferBytes?: number;
      maxPendingOffers?: number;
    }
  | {
      kind: "link";
      action: "text";
      message: string;
      to: string;
      transport: TransportPreference;
      stateDir?: string;
      reversePort?: number;
    };

/** Fixed ports used by `clopsie bridge setup`; all can be overridden by flags. */
export interface BridgePorts {
  linkPort: number;
  bridgePort: number;
  reversePort: number;
}

export interface BridgeSkip {
  install: boolean;
  grant: boolean;
  accessibility: boolean;
  tunnel: boolean;
  pair: boolean;
}

export interface BridgeSetupCommand extends BridgePorts {
  kind: "bridge";
  action: "setup";
  serial: string;
  apk?: string;
  reverse: boolean;
  skip: BridgeSkip;
  pairCode?: string;
  qr?: string;
  fingerprint?: string;
  sas?: boolean | string;
  stateDir?: string;
  timeoutMs?: number;
  dryRun: boolean;
  json: boolean;
}

export interface BridgeStatusCommand extends BridgePorts {
  kind: "bridge";
  action: "status";
  serial: string;
  stateDir?: string;
  timeoutMs?: number;
  json: boolean;
}

export type BridgeCommand = BridgeSetupCommand | BridgeStatusCommand;

const HELP_FLAGS = new Set(["--help", "-h"]);
const VERSION_FLAGS = new Set(["--version", "-v"]);

function value(args: string[], index: number, flag: string): string {
  const found = args[index + 1];
  if (!found || found.startsWith("--")) throw new Error(`${flag} needs a value`);
  return found;
}

function positiveNumber(raw: string, flag: string, integer = false): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new Error(`${flag} must be a positive ${integer ? "integer" : "number"}`);
  }
  return n;
}

function portNumber(raw: string, flag = "--port"): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer between 1 and 65535`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${flag} must be an integer between 1 and 65535`);
  }
  return port;
}

function positiveInteger(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer`);
  return n;
}

function transportPreference(raw: string): TransportPreference {
  if (raw === "auto" || raw === "adb" || raw === "lan") return raw;
  throw new Error("--transport must be one of: auto, adb, lan");
}

function parseAiArgs(args: string[]): Command {
  if (args.length === 0) return { kind: "help", topic: "ai" };
  const action = args[0];
  if (action.startsWith("-")) throw new Error(`unknown option for ai: ${action}`);
  const rest = args.slice(1);

  if (action === "providers") {
    const parsed: Extract<AiCommand, { action: "providers" }> = { kind: "ai", action: "providers", json: false };
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      switch (arg) {
        case "--search":
          parsed.search = value(rest, i, arg);
          i += 1;
          break;
        case "--json":
          parsed.json = true;
          break;
        default:
          throw new Error(`unknown option: ${arg}`);
      }
    }
    return parsed;
  }

  if (action === "models") {
    const parsed: Extract<AiCommand, { action: "models" }> = { kind: "ai", action: "models", provider: "", json: false };
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      switch (arg) {
        case "--search":
          parsed.search = value(rest, i, arg);
          i += 1;
          break;
        case "--json":
          parsed.json = true;
          break;
        default:
          if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
          positionals.push(arg);
      }
    }
    if (positionals.length === 0) throw new Error("clopsie ai models needs a provider (try: clopsie ai providers --search <q>)");
    if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`);
    parsed.provider = positionals[0];
    return parsed;
  }

  if (action === "configure") {
    let model: string | undefined;
    let endpoint: string | undefined;
    let protocol: string | undefined;
    const headers: Record<string, string> = {};
    const positionals: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      switch (arg) {
        case "--model":
          model = value(rest, i, arg);
          i += 1;
          break;
        case "--endpoint":
          endpoint = value(rest, i, arg);
          i += 1;
          break;
        case "--protocol":
          protocol = value(rest, i, arg);
          i += 1;
          break;
        case "--header": {
          const [name, headerValue] = parseHeaderArgument(value(rest, i, arg));
          headers[name] = headerValue;
          i += 1;
          break;
        }
        default:
          if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
          positionals.push(arg);
      }
    }
    if (positionals.length === 0) throw new Error("clopsie ai configure needs a provider");
    if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`);
    if (!model) throw new Error("clopsie ai configure needs --model <id>");
    return {
      kind: "ai",
      action: "configure",
      provider: positionals[0],
      model,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(protocol === undefined ? {} : { protocol }),
      headers,
    };
  }

  if (action === "status" || action === "test") {
    let json = false;
    for (const arg of rest) {
      if (arg === "--json") json = true;
      else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
      else throw new Error(`unexpected argument: ${arg}`);
    }
    return action === "status" ? { kind: "ai", action: "status", json } : { kind: "ai", action: "test", json };
  }

  if (action === "analyze") {
    let json = false;
    const positionals: string[] = [];
    for (const arg of rest) {
      if (arg === "--json") json = true;
      else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
      else positionals.push(arg);
    }
    if (positionals.length === 0) throw new Error("clopsie ai analyze needs a file (.arec or .txt)");
    if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`);
    const file = positionals[0];
    if (!analysisFormatForPath(file)) throw new Error(ANALYSIS_FORMAT_ERROR);
    return { kind: "ai", action: "analyze", file, json };
  }

  throw new Error(`unknown ai command: ${action}`);
}

interface ScannedLinkArgs {
  positionals: string[];
  values: Map<string, string[]>;
  flags: Set<string>;
}

function scanLinkArgs(args: string[], valueOptions: readonly string[], booleanOptions: readonly string[]): ScannedLinkArgs {
  const allowedValues = new Set(valueOptions);
  const allowedFlags = new Set(booleanOptions);
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      if (allowedFlags.has(arg)) {
        flags.add(arg);
      } else if (allowedValues.has(arg)) {
        const parsed = value(args, i, arg);
        i += 1;
        const list = values.get(arg);
        if (list) list.push(parsed);
        else values.set(arg, [parsed]);
      } else {
        throw new Error(`unknown option: ${arg}`);
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, values, flags };
}

function lastValue(scanned: ScannedLinkArgs, name: string): string | undefined {
  const list = scanned.values.get(name);
  return list && list.length > 0 ? list[list.length - 1] : undefined;
}

function allValues(scanned: ScannedLinkArgs, name: string): string[] {
  return scanned.values.get(name) ?? [];
}

function requireNoPositionals(scanned: ScannedLinkArgs, action: string): void {
  if (scanned.positionals.length > 0) throw new Error(`unexpected argument: ${scanned.positionals[0]} (link ${action})`);
}

function transportFrom(scanned: ScannedLinkArgs): TransportPreference {
  const raw = lastValue(scanned, "--transport");
  return raw === undefined ? "auto" : transportPreference(raw);
}

function optionalTimeout(scanned: ScannedLinkArgs): number | undefined {
  const raw = lastValue(scanned, "--timeout-ms");
  return raw === undefined ? undefined : positiveInteger(raw, "--timeout-ms");
}

function optionalReversePort(scanned: ScannedLinkArgs): number | undefined {
  const raw = lastValue(scanned, "--reverse-port");
  return raw === undefined ? undefined : portNumber(raw, "--reverse-port");
}

/** Receive-side options shared by listen, watch, and pull. */
function receiveOptions(scanned: ScannedLinkArgs): {
  autoAccept?: boolean;
  maxTransferBytes?: number;
  maxPendingOffers?: number;
} {
  const maxRaw = lastValue(scanned, "--max-transfer-bytes");
  const pendingRaw = lastValue(scanned, "--max-pending-offers");
  return {
    ...(scanned.flags.has("--auto-accept") ? { autoAccept: true } : {}),
    ...(maxRaw === undefined ? {} : { maxTransferBytes: positiveInteger(maxRaw, "--max-transfer-bytes") }),
    ...(pendingRaw === undefined ? {} : { maxPendingOffers: positiveInteger(pendingRaw, "--max-pending-offers") }),
  };
}

/** Normalize `--sas` and `--qr <payload>` forms shared by link pair and bridge setup. */
function normalizePairingArgs(args: string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--qr") {
      const next = args[i + 1];
      if (
        next !== undefined &&
        !next.startsWith("-") &&
        (next.includes("://") || next.startsWith("{") || next.startsWith("clopsie"))
      ) {
        normalized.push("--qr-payload", next);
        i += 1;
      } else {
        normalized.push("--qr");
      }
    } else if (arg.startsWith("--qr=")) {
      normalized.push("--qr-payload", arg.slice("--qr=".length));
    } else if (arg === "--sas") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (!/^\d{6}$/.test(next)) {
          throw new Error("--sas must be a 6-digit numeric SAS");
        }
        normalized.push("--sas-value", next);
        i += 1;
      } else {
        normalized.push("--sas");
      }
    } else if (arg.startsWith("--sas=")) {
      const value = arg.slice("--sas=".length);
      if (!/^\d{6}$/.test(value)) {
        throw new Error("--sas must be a 6-digit numeric SAS");
      }
      normalized.push("--sas-value", value);
    } else {
      normalized.push(arg);
    }
  }
  return normalized;
}

function parsePairArgs(rest: string[]): Command {
  const normalized = normalizePairingArgs(rest);
  const scanned = scanLinkArgs(
    normalized,
    [
      "--port",
      "--state-dir",
      "--transport",
      "--code-length",
      "--ttl-ms",
      "--timeout-ms",
      "--host",
      "--serial",
      "--manual",
      "--tailscale",
      "--qr-payload",
      "--code",
      "--fingerprint",
      "--sas-value",
      "--reverse-port",
    ],
    ["--qr", "--sas", "--trust-qr-sas"],
  );
  requireNoPositionals(scanned, "pair");
  const portRaw = lastValue(scanned, "--port");
  const port = portRaw === undefined ? LINK_DEFAULT_PORT : portNumber(portRaw);
  const transport = transportFrom(scanned);
  const stateDir = lastValue(scanned, "--state-dir");
  const reversePort = optionalReversePort(scanned);
  const timeoutMs = optionalTimeout(scanned);
  const codeLengthRaw = lastValue(scanned, "--code-length");
  const ttlRaw = lastValue(scanned, "--ttl-ms");
  const host = lastValue(scanned, "--host");
  const serial = lastValue(scanned, "--serial");
  const manual = lastValue(scanned, "--manual");
  const tailscale = lastValue(scanned, "--tailscale");
  const qrPayload = lastValue(scanned, "--qr-payload");
  const qrFlag = scanned.flags.has("--qr");
  const sasFlag = scanned.flags.has("--sas");
  const sasValue = lastValue(scanned, "--sas-value");
  if (sasFlag && sasValue !== undefined) {
    throw new Error("--sas cannot be combined with --sas <digits>");
  }
  const sas: boolean | string | undefined = sasValue ?? (sasFlag ? true : undefined);
  const code = lastValue(scanned, "--code");
  const fingerprint = lastValue(scanned, "--fingerprint");
  const trustQrSas = scanned.flags.has("--trust-qr-sas");
  if (trustQrSas && qrPayload === undefined) {
    throw new Error("--trust-qr-sas is only valid with --qr <payload> in client pairing mode");
  }
  const clientMode =
    host !== undefined ||
    serial !== undefined ||
    manual !== undefined ||
    tailscale !== undefined ||
    qrPayload !== undefined ||
    code !== undefined ||
    fingerprint !== undefined;

  if (clientMode) {
    if (codeLengthRaw !== undefined || ttlRaw !== undefined) {
      throw new Error("--code-length and --ttl-ms are only valid in host pairing mode");
    }
    const endpointSources = [
      host !== undefined ? "--host" : undefined,
      serial !== undefined ? "--serial" : undefined,
      manual !== undefined ? "--manual" : undefined,
      tailscale !== undefined ? "--tailscale" : undefined,
      qrPayload !== undefined ? "--qr" : undefined,
    ].filter((entry): entry is string => entry !== undefined);
    if (endpointSources.length > 1) {
      if (host !== undefined && serial !== undefined) {
        throw new Error("--host and --serial cannot be used together");
      }
      throw new Error(`${endpointSources[0]} and ${endpointSources[1]} cannot be used together`);
    }
    if (code === undefined && qrPayload === undefined) {
      throw new Error("clopsie link pair client mode needs --code <code> or --qr <payload>");
    }
    if (host === undefined && serial === undefined && manual === undefined && tailscale === undefined && qrPayload === undefined) {
      throw new Error("clopsie link pair client mode needs --host <host>, --serial <adb-serial>, --manual <host:port>, --tailscale <name>, or --qr <payload>");
    }
    if (fingerprint !== undefined && !isValidFingerprint(fingerprint)) {
      throw new Error("--fingerprint must be a 64-character hex SHA-256 fingerprint");
    }
    let resolvedHost = host;
    let resolvedPort = port;
    if (manual !== undefined) {
      let parsed: { host: string; port: number };
      try {
        parsed = parseManualEndpoint(manual, port);
      } catch (error) {
        throw new Error(`--manual must be host:port: ${error instanceof Error ? error.message : String(error)}`);
      }
      resolvedHost = parsed.host;
      resolvedPort = parsed.port;
    }
    return {
      kind: "link",
      action: "pair",
      mode: "client",
      port: resolvedPort,
      transport,
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      ...(resolvedHost === undefined ? {} : { host: resolvedHost }),
      ...(serial === undefined ? {} : { serial }),
      ...(manual === undefined ? {} : { manual }),
      ...(tailscale === undefined ? {} : { tailscale }),
      ...(qrPayload === undefined ? {} : { qr: qrPayload }),
      ...(code === undefined ? {} : { code }),
      ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(sas === undefined ? {} : { sas }),
      ...(trustQrSas ? { trustQrSas: true } : {}),
    };
  }

  const codeLength = codeLengthRaw === undefined ? undefined : positiveInteger(codeLengthRaw, "--code-length");
  if (codeLength !== undefined && (codeLength < 4 || codeLength > 12)) {
    throw new Error("--code-length must be between 4 and 12");
  }
  const ttlMs = ttlRaw === undefined ? undefined : positiveInteger(ttlRaw, "--ttl-ms");
  return {
    kind: "link",
    action: "pair",
    mode: "host",
    port,
    transport,
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(reversePort === undefined ? {} : { reversePort }),
    ...(codeLength === undefined ? {} : { codeLength }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(qrFlag ? { qr: true } : {}),
    ...(sas === undefined ? {} : { sas }),
  };
}

function parseLinkArgs(args: string[]): Command {
  if (args.length === 0) return { kind: "help", topic: "link" };
  const action = args[0];
  if (action.startsWith("-")) throw new Error(`unknown option for link: ${action}`);
  const rest = args.slice(1);

  if (action === "status") {
    const scanned = scanLinkArgs(rest, ["--state-dir", "--transport", "--reverse-port"], ["--json"]);
    requireNoPositionals(scanned, "status");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    return {
      kind: "link",
      action: "status",
      json: scanned.flags.has("--json"),
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
    };
  }

  if (action === "devices") {
    const scanned = scanLinkArgs(
      rest,
      ["--state-dir", "--transport", "--manual", "--timeout-ms", "--cidr", "--tailscale", "--reverse-port"],
      ["--json", "--no-mdns", "--no-adb", "--no-broadcast", "--no-sweep", "--no-tailscale", "--explain"],
    );
    requireNoPositionals(scanned, "devices");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    const timeoutMs = optionalTimeout(scanned);
    const cidr = lastValue(scanned, "--cidr");
    const manual = allValues(scanned, "--manual");
    const tailscale = lastValue(scanned, "--tailscale");
    if (tailscale !== undefined) manual.push(tailscale);
    return {
      kind: "link",
      action: "devices",
      json: scanned.flags.has("--json"),
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      manual,
      includeMdns: !scanned.flags.has("--no-mdns"),
      includeAdb: !scanned.flags.has("--no-adb"),
      ...(scanned.flags.has("--no-broadcast") ? { includeBroadcast: false } : {}),
      ...(scanned.flags.has("--no-sweep") ? { includeSweep: false } : {}),
      ...(scanned.flags.has("--no-tailscale") ? { includeTailscale: false } : {}),
      ...(scanned.flags.has("--explain") ? { explain: true } : {}),
      ...(cidr === undefined ? {} : { cidr }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
  }

  if (action === "pair") return parsePairArgs(rest);

  if (action === "listen") {
    const scanned = scanLinkArgs(
      rest,
      [
        "--port",
        "--state-dir",
        "--transport",
        "--out",
        "--timeout-ms",
        "--reverse-port",
        "--max-transfer-bytes",
        "--max-pending-offers",
      ],
      ["--auto-accept"],
    );
    requireNoPositionals(scanned, "listen");
    const portRaw = lastValue(scanned, "--port");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    const out = lastValue(scanned, "--out");
    const timeoutMs = optionalTimeout(scanned);
    return {
      kind: "link",
      action: "listen",
      port: portRaw === undefined ? LINK_DEFAULT_PORT : portNumber(portRaw),
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      ...(out === undefined ? {} : { out }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...receiveOptions(scanned),
    };
  }

  if (action === "watch") {
    const scanned = scanLinkArgs(
      rest,
      [
        "--state-dir",
        "--transport",
        "--out",
        "--interval-ms",
        "--timeout-ms",
        "--reverse-port",
        "--max-transfer-bytes",
        "--max-pending-offers",
      ],
      ["--adb", "--once", "--auto-accept"],
    );
    requireNoPositionals(scanned, "watch");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    const out = lastValue(scanned, "--out");
    const intervalRaw = lastValue(scanned, "--interval-ms");
    const intervalMs = intervalRaw === undefined ? 5000 : positiveInteger(intervalRaw, "--interval-ms");
    const transportRaw = lastValue(scanned, "--transport");
    const transport = transportFrom(scanned);
    if (scanned.flags.has("--adb") && transportRaw !== undefined && transport === "lan") {
      throw new Error("--adb cannot be combined with --transport lan");
    }
    const timeoutMs = optionalTimeout(scanned);
    return {
      kind: "link",
      action: "watch",
      adb: scanned.flags.has("--adb"),
      transport,
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      ...(out === undefined ? {} : { out }),
      intervalMs,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      once: scanned.flags.has("--once"),
      ...receiveOptions(scanned),
    };
  }

  if (action === "send") {
    const scanned = scanLinkArgs(rest, ["--to", "--state-dir", "--transport", "--reverse-port"], ["--bundle"]);
    if (scanned.positionals.length === 0) throw new Error("clopsie link send needs a path");
    if (scanned.positionals.length > 1) throw new Error(`unexpected argument: ${scanned.positionals[1]}`);
    const to = lastValue(scanned, "--to");
    if (!to) throw new Error("clopsie link send needs --to <device>");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    return {
      kind: "link",
      action: "send",
      path: scanned.positionals[0],
      to,
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      bundle: scanned.flags.has("--bundle"),
    };
  }

  if (action === "pull") {
    const scanned = scanLinkArgs(
      rest,
      [
        "--to",
        "--state-dir",
        "--transport",
        "--out",
        "--timeout-ms",
        "--reverse-port",
        "--max-transfer-bytes",
        "--max-pending-offers",
      ],
      ["--latest", "--all", "--auto-accept"],
    );
    requireNoPositionals(scanned, "pull");
    const to = lastValue(scanned, "--to");
    if (!to) throw new Error("clopsie link pull needs --to <device>");
    if (scanned.flags.has("--latest") && scanned.flags.has("--all")) {
      throw new Error("--latest and --all cannot be used together");
    }
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    const out = lastValue(scanned, "--out");
    const timeoutMs = optionalTimeout(scanned);
    return {
      kind: "link",
      action: "pull",
      to,
      scope: scanned.flags.has("--all") ? "all" : "latest",
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
      ...(out === undefined ? {} : { out }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...receiveOptions(scanned),
    };
  }

  if (action === "text") {
    const scanned = scanLinkArgs(rest, ["--to", "--state-dir", "--transport", "--reverse-port"], []);
    if (scanned.positionals.length === 0) throw new Error("clopsie link text needs a message");
    const to = lastValue(scanned, "--to");
    if (!to) throw new Error("clopsie link text needs --to <device>");
    const message = scanned.positionals.join(" ").trim();
    if (message === "") throw new Error("clopsie link text needs a message");
    const stateDir = lastValue(scanned, "--state-dir");
    const reversePort = optionalReversePort(scanned);
    return {
      kind: "link",
      action: "text",
      message,
      to,
      transport: transportFrom(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(reversePort === undefined ? {} : { reversePort }),
    };
  }

  throw new Error(`unknown link command: ${action}`);
}

/**
 * Validate an ADB serial before it becomes the token after `-s`.
 * Mirrors the rules link-core applies (MAX length, no leading dash, no spaces or
 * control characters) so the CLI fails with the same clear message.
 */
function adbSerial(raw: string): string {
  if (raw.length === 0 || raw.length > ADB_SERIAL_MAX_LENGTH) {
    throw new Error(`--serial must be a non-empty string of at most ${ADB_SERIAL_MAX_LENGTH} characters`);
  }
  if (raw.startsWith("-")) {
    throw new Error("--serial must not start with '-' (it would parse as an adb option)");
  }
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw)) {
    throw new Error("--serial must not contain whitespace or control characters");
  }
  return raw;
}

function bridgePorts(scanned: ScannedLinkArgs): BridgePorts {
  const linkRaw = lastValue(scanned, "--port");
  const bridgeRaw = lastValue(scanned, "--bridge-port");
  const reverseRaw = lastValue(scanned, "--reverse-port");
  return {
    linkPort: linkRaw === undefined ? LINK_DEFAULT_PORT : portNumber(linkRaw),
    bridgePort: bridgeRaw === undefined ? BRIDGE_DEFAULT_PORT : portNumber(bridgeRaw, "--bridge-port"),
    reversePort: reverseRaw === undefined ? LINK_ADB_REVERSE_PORT : portNumber(reverseRaw, "--reverse-port"),
  };
}

function parseBridgeArgs(args: string[]): Command {
  if (args.length === 0) return { kind: "help", topic: "bridge" };
  const action = args[0];
  if (action.startsWith("-")) throw new Error(`unknown option for bridge: ${action}`);
  const normalized = normalizePairingArgs(args.slice(1));

  if (action === "setup") {
    const scanned = scanLinkArgs(
      normalized,
      [
        "--serial",
        "--apk",
        "--port",
        "--bridge-port",
        "--reverse-port",
        "--pair-code",
        "--qr-payload",
        "--fingerprint",
        "--sas-value",
        "--state-dir",
        "--timeout-ms",
      ],
      [
        "--skip-install",
        "--skip-grant",
        "--skip-accessibility",
        "--skip-tunnel",
        "--skip-pair",
        "--no-reverse",
        "--dry-run",
        "--json",
        "--sas",
        "--qr",
      ],
    );
    requireNoPositionals(scanned, "bridge setup");
    const serialRaw = lastValue(scanned, "--serial");
    if (serialRaw === undefined) throw new Error("clopsie bridge setup needs --serial <adb-serial>");
    const serial = adbSerial(serialRaw);

    if (scanned.flags.has("--qr")) {
      throw new Error("--qr needs a QR payload (run `clopsie link pair --qr` on the PC to print one)");
    }
    const pairCode = lastValue(scanned, "--pair-code");
    if (pairCode !== undefined && !/^\d{4,12}$/.test(pairCode)) {
      throw new Error("--pair-code must be the 4-12 digit code shown on the phone");
    }
    const qr = lastValue(scanned, "--qr-payload");
    if (pairCode !== undefined && qr !== undefined) {
      throw new Error("--pair-code and --qr cannot be used together");
    }
    const skipPair = scanned.flags.has("--skip-pair");
    if (skipPair && (pairCode !== undefined || qr !== undefined)) {
      throw new Error("--skip-pair cannot be combined with --pair-code or --qr");
    }
    const fingerprint = lastValue(scanned, "--fingerprint");
    if (fingerprint !== undefined && !isValidFingerprint(fingerprint)) {
      throw new Error("--fingerprint must be a 64-character hex SHA-256 fingerprint");
    }
    const sasFlag = scanned.flags.has("--sas");
    const sasValue = lastValue(scanned, "--sas-value");
    if (sasFlag && sasValue !== undefined) {
      throw new Error("--sas cannot be combined with --sas <digits>");
    }
    const sas: boolean | string | undefined = sasValue ?? (sasFlag ? true : undefined);

    const skipInstall = scanned.flags.has("--skip-install");
    const apk = lastValue(scanned, "--apk");
    if (!skipInstall && apk === undefined) {
      throw new Error("clopsie bridge setup needs --apk <path> (or --skip-install)");
    }

    const stateDir = lastValue(scanned, "--state-dir");
    const timeoutMs = optionalTimeout(scanned);
    return {
      kind: "bridge",
      action: "setup",
      serial,
      ...(apk === undefined ? {} : { apk }),
      ...bridgePorts(scanned),
      reverse: !scanned.flags.has("--no-reverse"),
      skip: {
        install: skipInstall,
        grant: scanned.flags.has("--skip-grant"),
        accessibility: scanned.flags.has("--skip-accessibility"),
        tunnel: scanned.flags.has("--skip-tunnel"),
        pair: skipPair,
      },
      ...(pairCode === undefined ? {} : { pairCode }),
      ...(qr === undefined ? {} : { qr }),
      ...(fingerprint === undefined ? {} : { fingerprint }),
      ...(sas === undefined ? {} : { sas }),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      dryRun: scanned.flags.has("--dry-run"),
      json: scanned.flags.has("--json"),
    };
  }

  if (action === "status") {
    const scanned = scanLinkArgs(
      normalized,
      ["--serial", "--port", "--bridge-port", "--reverse-port", "--state-dir", "--timeout-ms"],
      ["--json"],
    );
    requireNoPositionals(scanned, "bridge status");
    const serialRaw = lastValue(scanned, "--serial");
    if (serialRaw === undefined) throw new Error("clopsie bridge status needs --serial <adb-serial>");
    const serial = adbSerial(serialRaw);
    const stateDir = lastValue(scanned, "--state-dir");
    const timeoutMs = optionalTimeout(scanned);
    return {
      kind: "bridge",
      action: "status",
      serial,
      ...bridgePorts(scanned),
      ...(stateDir === undefined ? {} : { stateDir }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      json: scanned.flags.has("--json"),
    };
  }

  throw new Error(`unknown bridge command: ${action}`);
}

export function parseArgs(argv: string[]): Command {
  if (argv.length === 0) return { kind: "help" };
  const first = argv[0];
  if (argv.some((arg) => HELP_FLAGS.has(arg))) {
    if (first === "ai" || first === "link" || first === "bridge") return { kind: "help", topic: first };
    return { kind: "help" };
  }
  if (argv.some((arg) => VERSION_FLAGS.has(arg))) return { kind: "version" };

  if (first === "doctor" || first === "sources") {
    for (const flag of argv.slice(1)) if (flag !== "--json") throw new Error(`unknown option: ${flag}`);
    return { kind: first, json: argv.includes("--json") };
  }
  if (first === "record") {
    const parsed: Extract<Command, { kind: "record" }> = {
      kind: "record",
      microphone: false,
      cursor: true,
      json: false,
    };
    for (let i = 1; i < argv.length; i += 1) {
      const flag = argv[i];
      switch (flag) {
        case "--out":
          parsed.out = value(argv, i, flag);
          i += 1;
          break;
        case "--source":
          parsed.source = value(argv, i, flag);
          i += 1;
          break;
        case "--max":
          parsed.maxSeconds = positiveNumber(value(argv, i, flag), flag);
          i += 1;
          break;
        case "--fps":
          parsed.fps = positiveNumber(value(argv, i, flag), flag, true);
          if (parsed.fps > 120) throw new Error("--fps must be at most 120");
          i += 1;
          break;
        case "--mic":
          parsed.microphone = true;
          break;
        case "--mic-device":
          parsed.microphone = value(argv, i, flag);
          i += 1;
          break;
        case "--no-cursor":
          parsed.cursor = false;
          break;
        case "--json":
          parsed.json = true;
          break;
        default:
          throw new Error(`unknown option: ${flag}`);
      }
    }
    return parsed;
  }
  if (first === "ai") return parseAiArgs(argv.slice(1));
  if (first === "link") return parseLinkArgs(argv.slice(1));
  if (first === "bridge") return parseBridgeArgs(argv.slice(1));
  throw new Error(`unknown command: ${first}`);
}
