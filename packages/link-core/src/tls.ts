/** TLS 1.3 helpers with certificate fingerprint pinning. */

import { connect as tlsConnect, createServer, type ConnectionOptions, type TlsOptions, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import type { DeviceIdentity } from "./cert.js";
import { fingerprintOfDer } from "./cert.js";
import { ConnectionError, PairingError } from "./errors.js";
import { fingerprintMatches, normalizeFingerprint } from "./fingerprint.js";
import { LINK_DEFAULT_PORT } from "./protocol.js";

export function tlsServerOptions(identity: DeviceIdentity): TlsOptions {
  return {
    key: identity.privateKeyPem,
    cert: identity.certificatePem,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    requestCert: true,
    rejectUnauthorized: false,
  };
}

export function tlsClientOptions(identity: DeviceIdentity): ConnectionOptions {
  return {
    key: identity.privateKeyPem,
    cert: identity.certificatePem,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    rejectUnauthorized: false,
    checkServerIdentity: () => undefined,
  };
}

/** Fingerprint of the certificate presented by a TLSSocket peer. */
export function peerFingerprintOfSocket(socket: TLSSocket): string {
  const certificate = socket.getPeerCertificate(true);
  if (!certificate || !certificate.raw || certificate.raw.length === 0) {
    throw new ConnectionError("TLS peer did not present a certificate", "missing_peer_certificate");
  }
  return fingerprintOfDer(certificate.raw);
}

export interface ConnectTlsPinnedOptions {
  host?: string;
  port?: number;
  socket?: Duplex;
  identity: DeviceIdentity;
  /** Expected fingerprint supplied out-of-band (mDNS TXT, QR, or manual code display). */
  expectedFingerprint?: string;
  /** Stored fingerprint for an already-paired peer. */
  pinnedFingerprint?: string;
  timeoutMs?: number;
}

export interface PinnedTlsConnection {
  socket: TLSSocket;
  peerFingerprint: string;
}

/**
 * Open a TLS 1.3 connection using the per-device identity and verify the
 * server certificate fingerprint against the expected/pinned fingerprint.
 */
export async function connectTlsPinned(options: ConnectTlsPinnedOptions): Promise<PinnedTlsConnection> {
  const base = tlsClientOptions(options.identity);
  const connectOptions: ConnectionOptions = options.socket
    ? { ...base, socket: options.socket }
    : { ...base, host: options.host ?? "127.0.0.1", port: options.port ?? LINK_DEFAULT_PORT };
  const expected = options.expectedFingerprint ? normalizeFingerprint(options.expectedFingerprint) : undefined;
  const pinned = options.pinnedFingerprint ? normalizeFingerprint(options.pinnedFingerprint) : undefined;
  const timeoutMs = options.timeoutMs ?? 8000;

  return new Promise<PinnedTlsConnection>((resolvePromise, rejectPromise) => {
    const socket = tlsConnect(connectOptions);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectPromise(new ConnectionError("TLS handshake timed out", "tls_timeout"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("secureConnect", onConnect);
      socket.off("error", onError);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      rejectPromise(error);
    };
    const onError = (error: Error) => fail(new ConnectionError(`TLS connection failed: ${error.message}`, "tls_failed"));
    const onConnect = () => {
      if (settled) return;
      let peerFingerprint: string;
      try {
        peerFingerprint = peerFingerprintOfSocket(socket);
      } catch (error) {
        fail(error instanceof Error ? error : new ConnectionError(String(error), "tls_failed"));
        return;
      }
      if (expected !== undefined && !fingerprintMatches(peerFingerprint, expected)) {
        fail(
          new PairingError(
            "fingerprint_mismatch",
            `server certificate fingerprint ${peerFingerprint} does not match expected ${expected}`,
          ),
        );
        return;
      }
      if (pinned !== undefined && !fingerprintMatches(peerFingerprint, pinned)) {
        fail(
          new PairingError(
            "fingerprint_mismatch",
            `server certificate fingerprint ${peerFingerprint} does not match pinned ${pinned}`,
          ),
        );
        return;
      }
      settled = true;
      cleanup();
      resolvePromise({ socket, peerFingerprint });
    };
    socket.once("secureConnect", onConnect);
    socket.once("error", onError);
  });
}

/** Create a TLS 1.3 server requiring client certificates (pinning is enforced in the connection handler). */
export function createLinkTlsServer(
  identity: DeviceIdentity,
  onSecureConnection: (socket: TLSSocket) => void,
) {
  const server = createServer(tlsServerOptions(identity), (socket) => onSecureConnection(socket));
  server.on("tlsClientError", () => {
    // Handshake failures are expected for probes and unpaired/mismatched peers.
  });
  return server;
}
