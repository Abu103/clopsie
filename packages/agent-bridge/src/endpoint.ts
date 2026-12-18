/** Endpoint candidates for the Agent Bridge client over ADB loopback or LAN. */

import type { AdbTunnel, TransportKind } from "@clopsie/link-core";
import { BridgeError } from "./errors.js";

export interface BridgeEndpoint {
  kind: TransportKind;
  host: string;
  port: number;
  serial?: string;
  source?: string;
  tunnel?: AdbTunnel;
}

export function isValidBridgeHost(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 255) return false;
  if (/[\s\u0000-\u001f\u007f/\\]/.test(value)) return false;
  return true;
}

export function validateBridgeEndpoint(
  host: unknown,
  port: unknown,
  field = "endpoint",
): { host: string; port: number } {
  if (!isValidBridgeHost(host)) {
    throw new BridgeError(
      "invalid_argument",
      `${field} host must be a hostname or IP address without spaces, slashes, or control characters`,
    );
  }
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new BridgeError("invalid_argument", `${field} port must be an integer between 1 and 65535`);
  }
  return { host, port };
}

export function describeBridgeEndpoint(endpoint: BridgeEndpoint): string {
  const serial = endpoint.serial ? ` serial=${endpoint.serial}` : "";
  return `${endpoint.kind} ${endpoint.host}:${endpoint.port}${serial}`;
}
