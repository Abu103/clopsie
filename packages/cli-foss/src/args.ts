import { LINK_DEFAULT_PORT, type TransportPreference } from "@clopsie/link-core";
import { parseHeaderArgument } from "./ai/config.js";
import { analysisFormatForPath, ANALYSIS_FORMAT_ERROR } from "./ai/input.js";

export type { TransportPreference };

export type Command =
  | { kind: "help"; topic?: "ai" | "link" }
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
  | LinkCommand;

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
  | { kind: "link"; action: "status"; json: boolean; transport: TransportPreference }
  | { kind: "link"; action: "devices"; json: boolean; transport: TransportPreference }
  | { kind: "link"; action: "pair"; port: number; transport: TransportPreference }
  | { kind: "link"; action: "listen"; port: number; transport: TransportPreference }
  | { kind: "link"; action: "watch"; adb: boolean; transport: TransportPreference }
  | { kind: "link"; action: "send"; path: string; to: string; transport: TransportPreference }
  | { kind: "link"; action: "pull"; scope: "latest" | "all"; transport: TransportPreference }
  | { kind: "link"; action: "text"; message: string; to: string; transport: TransportPreference };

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

interface LinkNoPositionalOptions {
  json?: boolean;
  port?: boolean;
  adb?: boolean;
  latestAll?: boolean;
  transport?: boolean;
}

function parseLinkArgs(args: string[]): Command {
  if (args.length === 0) return { kind: "help", topic: "link" };
  const action = args[0];
  if (action.startsWith("-")) throw new Error(`unknown option for link: ${action}`);
  const rest = args.slice(1);

  const parseNoPositionals = (options: LinkNoPositionalOptions) => {
    let json = false;
    let port = LINK_DEFAULT_PORT;
    let transport: TransportPreference = "auto";
    let transportSet = false;
    let adb = false;
    let latest = false;
    let all = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      switch (arg) {
        case "--json":
          if (!options.json) throw new Error(`unknown option: ${arg}`);
          json = true;
          break;
        case "--port":
          if (!options.port) throw new Error(`unknown option: ${arg}`);
          port = portNumber(value(rest, i, arg));
          i += 1;
          break;
        case "--transport":
          if (!options.transport) throw new Error(`unknown option: ${arg}`);
          transport = transportPreference(value(rest, i, arg));
          transportSet = true;
          i += 1;
          break;
        case "--adb":
          if (!options.adb) throw new Error(`unknown option: ${arg}`);
          adb = true;
          break;
        case "--latest":
          if (!options.latestAll) throw new Error(`unknown option: ${arg}`);
          latest = true;
          break;
        case "--all":
          if (!options.latestAll) throw new Error(`unknown option: ${arg}`);
          all = true;
          break;
        default:
          if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
          throw new Error(`unexpected argument: ${arg}`);
      }
    }
    if (latest && all) throw new Error("--latest and --all cannot be used together");
    if (adb && transportSet && transport === "lan") throw new Error("--adb cannot be combined with --transport lan");
    return { json, port, transport, adb, all };
  };

  switch (action) {
    case "status":
    case "devices": {
      const parsed = parseNoPositionals({ json: true, transport: true });
      return action === "status"
        ? { kind: "link", action: "status", json: parsed.json, transport: parsed.transport }
        : { kind: "link", action: "devices", json: parsed.json, transport: parsed.transport };
    }
    case "pair":
    case "listen": {
      const parsed = parseNoPositionals({ port: true, transport: true });
      return action === "pair"
        ? { kind: "link", action: "pair", port: parsed.port, transport: parsed.transport }
        : { kind: "link", action: "listen", port: parsed.port, transport: parsed.transport };
    }
    case "watch": {
      const parsed = parseNoPositionals({ adb: true, transport: true });
      return { kind: "link", action: "watch", adb: parsed.adb, transport: parsed.transport };
    }
    case "pull": {
      const parsed = parseNoPositionals({ latestAll: true, transport: true });
      return {
        kind: "link",
        action: "pull",
        scope: parsed.all ? "all" : "latest",
        transport: parsed.transport,
      };
    }
    case "send":
    case "text": {
      let to: string | undefined;
      let transport: TransportPreference = "auto";
      const positionals: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--to") {
          to = value(rest, i, arg);
          i += 1;
        } else if (arg === "--transport") {
          transport = transportPreference(value(rest, i, arg));
          i += 1;
        } else if (arg.startsWith("-")) {
          throw new Error(`unknown option: ${arg}`);
        } else {
          positionals.push(arg);
        }
      }
      if (positionals.length === 0) {
        throw new Error(action === "send" ? "clopsie link send needs a path" : "clopsie link text needs a message");
      }
      if (!to) throw new Error(`clopsie link ${action} needs --to <device>`);
      if (action === "send") {
        if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`);
        return { kind: "link", action: "send", path: positionals[0], to, transport };
      }
      const message = positionals.join(" ").trim();
      if (message === "") throw new Error("clopsie link text needs a message");
      return { kind: "link", action: "text", message, to, transport };
    }
    default:
      throw new Error(`unknown link command: ${action}`);
  }
}

export function parseArgs(argv: string[]): Command {
  if (argv.length === 0) return { kind: "help" };
  const first = argv[0];
  if (argv.some((arg) => HELP_FLAGS.has(arg))) {
    if (first === "ai" || first === "link") return { kind: "help", topic: first };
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
  throw new Error(`unknown command: ${first}`);
}
