/** TLS 1.3 mutual-certificate transport with pinned phone fingerprints. */

import type { Duplex } from "node:stream";
import { connectTlsPinned, type DeviceIdentity } from "@clopsie/link-core";
import type { BridgeEndpoint } from "./endpoint.js";
import { BridgeError, toBridgeError } from "./errors.js";

export interface BridgeTransportOpenOptions {
  endpoint: BridgeEndpoint;
  identity: DeviceIdentity;
  pinnedFingerprint: string;
  timeoutMs: number;
}

/**
 * Injectable transport seam. The production implementation is
 * TlsBridgeTransport; tests can return any Duplex wired to a scripted phone.
 */
export interface BridgeTransport {
  open(options: BridgeTransportOpenOptions): Promise<Duplex>;
}

export function mapEndpointDialError(error: unknown, endpoint: BridgeEndpoint): BridgeError {
  if (error instanceof BridgeError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "fingerprint_mismatch") {
    return new BridgeError(
      "fingerprint_mismatch",
      `phone at ${endpoint.host}:${endpoint.port} failed certificate pinning: ${message}`,
      { cause: error, reason: "fingerprint_mismatch" },
    );
  }
  if (code === "tls_timeout") {
    return new BridgeError(
      "timeout",
      `TLS connection to ${endpoint.kind} ${endpoint.host}:${endpoint.port} timed out`,
      { cause: error, reason: "tls_timeout" },
    );
  }
  const mapped = toBridgeError(error, "unreachable");
  if (mapped.code === "unreachable") {
    return new BridgeError(
      "unreachable",
      `could not open TLS to ${endpoint.kind} ${endpoint.host}:${endpoint.port}: ${message}`,
      { cause: error, reason: mapped.reason ?? "dial_failed" },
    );
  }
  return mapped;
}

/** Production transport: Link TLS 1.3 with mutual certificates and fingerprint pinning. */
export class TlsBridgeTransport implements BridgeTransport {
  async open(options: BridgeTransportOpenOptions): Promise<Duplex> {
    try {
      const { socket } = await connectTlsPinned({
        host: options.endpoint.host,
        port: options.endpoint.port,
        identity: options.identity,
        pinnedFingerprint: options.pinnedFingerprint,
        timeoutMs: options.timeoutMs,
      });
      return socket;
    } catch (error) {
      throw mapEndpointDialError(error, options.endpoint);
    }
  }
}
