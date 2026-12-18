import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isLoopbackHostname, PROVIDER_PROTOCOLS, type ProviderProtocol } from "@clopsie/ai-catalog";
import { isSensitiveHeaderName } from "./redact.js";
import type { Env } from "./keys.js";

export interface AiConfig {
  provider: string;
  model: string;
  endpoint?: string;
  protocol?: string;
  headers?: Record<string, string>;
  updatedAt?: string;
}

/** Resolve the Clopsie config directory for the current platform. */
export function configDirectory(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.CLOPSIE_CONFIG_DIR?.trim();
  if (override) return resolve(override);
  if (platform === "win32") {
    const base = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(base, "Clopsie");
  }
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "clopsie");
}

export function configFilePath(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(configDirectory(env, platform), "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`invalid Clopsie config: ${field} must be a non-empty string`);
  }
  return value;
}

function sanitizeHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error("invalid Clopsie config: headers must be an object");
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      throw new Error(`invalid Clopsie config: header ${name} must be a string`);
    }
    headers[name] = headerValue;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Normalize a config object to known fields only. Credential fields such as
 * apiKey are always dropped, even if an older or hand-edited file has them.
 */
export function sanitizeConfig(input: unknown): AiConfig {
  if (!isRecord(input)) throw new Error("invalid Clopsie config: expected a JSON object");
  const provider = optionalString(input.provider, "provider");
  const model = optionalString(input.model, "model");
  if (!provider || !model) {
    throw new Error("invalid Clopsie config: provider and model are required; run clopsie ai configure");
  }
  const endpoint = optionalString(input.endpoint, "endpoint");
  const protocol = optionalString(input.protocol, "protocol");
  const headers = sanitizeHeaders(input.headers);
  const updatedAt = optionalString(input.updatedAt, "updatedAt");
  return {
    provider,
    model,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(headers === undefined ? {} : { headers }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

export async function readConfig(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<AiConfig | null> {
  const path = configFilePath(env, platform);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`could not read Clopsie config at ${path}: ${code ?? "unknown error"}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`invalid Clopsie config at ${path}: file is not valid JSON`);
  }
  return sanitizeConfig(parsed);
}

/** Write config atomically enough for a small local file, never storing keys. */
export async function writeConfig(
  config: AiConfig,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const sanitized = sanitizeConfig(config);
  const path = configFilePath(env, platform);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(sanitized, null, 2)}\n`;
  await writeFile(path, payload, { encoding: "utf8", mode: 0o600 });
  return path;
}

export function validateEndpoint(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("--endpoint must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("--endpoint must use http or https");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new Error(
      "--endpoint must use https; plain http is only allowed for loopback hosts (localhost, 127.0.0.1, ::1)",
    );
  }
  if (url.username || url.password) {
    throw new Error("--endpoint must not contain embedded credentials; API keys are read from environment or hidden prompt");
  }
  for (const [name] of url.searchParams) {
    if (/^(api[_-]?key|key|token|access_token|secret|password)$/i.test(name)) {
      throw new Error("--endpoint must not embed credentials; API keys are read from environment or hidden prompt");
    }
  }
  return value;
}

const PROTOCOL_ALIASES: Record<string, ProviderProtocol> = {
  "openai": "openai-chat-completions",
  "openai-compatible": "openai-chat-completions",
  "anthropic": "anthropic-messages",
  "gemini": "google-gemini-generate-content",
  "google": "google-gemini-generate-content",
};

export function validateProtocol(raw: string): ProviderProtocol {
  const value = raw.trim().toLowerCase();
  const canonical = PROTOCOL_ALIASES[value] ?? value;
  if (!(PROVIDER_PROTOCOLS as readonly string[]).includes(canonical)) {
    throw new Error(`--protocol must be one of: ${PROVIDER_PROTOCOLS.join(", ")}`);
  }
  return canonical as ProviderProtocol;
}

export function parseHeaderArgument(raw: string): [string, string] {
  const separator = raw.indexOf("=");
  if (separator <= 0) throw new Error("--header must be name=value");
  const name = raw.slice(0, separator).trim();
  const value = raw.slice(separator + 1).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
    throw new Error(`invalid header name: ${name}`);
  }
  if (value === "") throw new Error(`--header ${name} needs a value`);
  if (/[\r\n]/.test(value)) throw new Error(`--header ${name} must be a single line`);
  if (isSensitiveHeaderName(name)) {
    throw new Error(
      `--header ${name} is not allowed in config; API keys are read from environment or hidden prompt and never stored`,
    );
  }
  return [name, value];
}
