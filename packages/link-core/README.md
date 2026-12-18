# @clopsie/link-core

Shared Link v1 protocol implementation for Clopsie: framed stream codec, TLS 1.3
pairing with certificate fingerprint pinning, mDNS/manual discovery, ADB
loopback tunnels, resumable SHA-256 verified transfers, transport health
selection, and the high-level `LinkNode` API used by the Windows CLI.

Wire contract: `docs/contracts/link-v1.md`.
Conformance vectors: `packages/link-core/test/fixtures/conformance/`.

## Constants and message types

From `src/protocol.ts`:

- `LINK_PROTOCOL_VERSION = 1`, `LINK_DEFAULT_PORT = 47923`, `LINK_MDNS_SERVICE = "_clopsie-link._tcp"`;
- `LINK_MAX_CONTROL_FRAME = 1048576`, `LINK_MAX_BINARY_FRAME = 1048576`,
  `LINK_BINARY_HEADER_BYTES = 44`, `LINK_MAX_BINARY_DATA = 1048532`,
  `LINK_DEFAULT_CHUNK_SIZE = 262144`, `LINK_MAX_TEXT_BYTES = 65536`;
- `LinkControlMessage` union for every v1 message (`hello`, `ping`, `pong`,
  `pair.request`, `pair.accept`, `pair.reject`, `text`, `offer`, `accept`,
  `reject`, `complete`, `done`, `cancel`, `error`);
- `scoreCandidate(candidate, payloadBytes)` and
  `chooseTransport(candidates, payloadBytes, preference)` preserve the original
  latency/throughput/failure-penalty scoring and `auto|adb|lan` behavior.

## Framing

`encodeJsonFrame(message)` validates the control message, serializes UTF-8 JSON
and returns a complete `J` frame. `encodeBinaryFrame({ transferId, offset, data })`
returns a `B` frame with a 36-byte UUID transfer id and big-endian u64 offset.

`FrameDecoder` is incremental (`push(bytes) -> LinkFrame[]`), enforces frame
kinds, 1 MiB limits, valid UTF-8/JSON, control-message validation, UUID transfer
ids and safe offsets. `decodeSingleFrame(bytes)` decodes one frame and rejects
trailing bytes. Protocol violations throw `ProtocolError` and callers must
close the connection.

`validateControlMessage(value)` strictly validates every control message type,
including the 64 KiB UTF-8 text limit, UUID ids, SHA-256 digests, fingerprints,
and `bundleId` requirements for bundle members.

## TLS 1.3 identity and pairing

- `createSelfSignedIdentity()` generates an ECDSA P-256 key pair and a
  self-signed X.509 v3 certificate with no runtime dependencies.
- `loadOrCreateIdentity(stateDir)` loads or creates `identity.key` and
  `identity.crt` with atomic 0600 writes; `defaultLinkStateDir()` uses
  `CLOPSIE_LINK_STATE_DIR` or `~/.clopsie/link`.
- `fingerprintOfCertificate`, `fingerprintOfDer`, `normalizeFingerprint`,
  `isValidFingerprint`, `fingerprintMatches` use canonical lowercase SHA-256
  hex (64 characters; colons/spaces are accepted when normalizing input).
- `connectTlsPinned({ host, port, identity, expectedFingerprint?, pinnedFingerprint? })`
  opens TLS 1.3 with mutual certificates and rejects a server whose certificate
  fingerprint does not match.
- `createLinkTlsServer(identity, onSecureConnection)` creates a TLS 1.3 server
  requiring client certificates. Enforce pinning in the connection handler with
  `peerFingerprintOfSocket(socket)`.
- `FilePairedPeerStore` stores `{ version: 1, peers: [...] }` in a 0600 JSON
  file with atomic replacement, keyed by device id with fingerprint/name
  lookup, update, and revocation (`remove`).
- `PairingManager` creates 4-12 digit numeric one-time codes (default 6 digits,
  TTL 120 s, 5 attempts), compares them timing-safely, expires them, and
  consumes a code on first success.

Pairing flow: the host calls `LinkNode.beginPairing()` (showing `code` and
`fingerprint`, e.g. as QR/text), the client calls
`LinkNode.pairWithPeer({ host, port, code, fingerprint?, serial? })`. Both
exchange `hello` first; the client submits `pair.request` with its TLS
certificate fingerprint; the host verifies the fingerprint equals the actual
TLS client certificate, verifies the one-time code, persists the client, and
returns `pair.accept` with the host certificate fingerprint. Unpaired TLS peers
are rejected after `hello` before any `text`/`offer` data is accepted.
`LinkNode.revokePeer(idOrFingerprint)` removes a peer and closes its sessions.

## Discovery

- `MdnsDiscovery` implements the `_clopsie-link._tcp` browser/responder with a
  dependency-free DNS wire codec (`encodeDnsMessage`, `decodeDnsMessage`,
  `DNS_TYPE`). TXT records are `v=1`, `id=<device-id>`, `name=<display-name>`,
  `fp=<fingerprint>`. It uses an injectable `MdnsTransport` (default
  `UdpMdnsTransport` on `224.0.0.251:5353` with `reuseAddr`), so tests and hosts
  with blocked multicast can provide their own transport. Discovered peers
  include id, name, host, port, fingerprint, protocol version, and
  `transport: "lan"`.
- `parseManualEndpoint("host:port" | "[ipv6]:port" | "host")` and
  `manualPeer`/`manualPeersFromSpecs` implement the manual host:port fallback.
  `LinkNode.discover({ manual, includeMdns, includeAdb, timeoutMs })` merges
  mDNS, manual entries, and authorized ADB devices.
- mDNS multicast failure is non-fatal for `LinkNode.discover`; manual
  host:port pairing and sending still work.

## ADB transport

- `NodeAdbRunner` runs the `adb` executable from `PATH` via `node:child_process`;
  any `AdbRunner` can be injected for tests or packaging.
- `isAdbAvailable`, `probeAdb`, `listAdbDevices`, `parseAdbDevices` detect `adb`,
  parse `adb devices -l`, and distinguish authorized `device` entries (USB and
  wireless `ip:port` serials) from `unauthorized`, `offline`, and `no
  permissions`.
- `allocateAdbForward(runner, serial, devicePort)` runs
  `adb -s <serial> forward tcp:0 tcp:<devicePort>` and parses the allocated
  loopback port. `allocateAdbReverse(runner, serial, pcPort)` runs
  `adb -s <serial> reverse tcp:0 tcp:<pcPort>` for phone-initiated connections.
  `removeAdbTunnel` removes via `<forward|reverse> --remove tcp:<allocated>`.
- `AdbTunnelManager` tracks allocated tunnels and cleans them up on
  `release`, `releaseAll`, and `LinkNode.close()`. `discoverAdbEndpoints`
  allocates forward tunnels for every authorized device.
- `LinkNode` uses TLS 1.3 and certificate pinning over ADB loopback tunnels too,
  so ADB is never a plaintext bypass.

## Sync and transfer engine

`FrameStream` wraps any duplex stream with frame queueing and write
serialization. `exchangeHello(stream, device)` performs the mandatory first
`hello` exchange. `SyncSession` runs the post-handshake protocol:

- `ping(timeoutMs)` sends `ping` and measures `pong` round-trip latency;
- `sendText(body)` sends up to 64 KiB UTF-8 and `onText` receives messages;
- `sendFile({ path | buffer, name?, kind?, bundleId?, transferId?, sha256?, chunkSize? })`
  offers, streams binary chunks from the accepted offset, sends `complete`, and
  resolves with `{ transferId, path?, bytesSent, resumedFrom, ... }` on `done`;
- receiver writes chunks to `.clopsie-<transferId>.part` in the destination
  directory (or bundle directory), resumes from the existing `.part` size
  bounded by the offer, enforces contiguous offsets at or after the accepted
  offset, verifies size and SHA-256, then commits with a no-overwrite atomic
  hard link/unlink (exclusive-copy fallback) using deterministic suffixes such
  as `name (2).ext`. Existing files are never overwritten or deleted.
- Bundle member names are validated as relative paths with no `.`, `..`, empty
  segments, drive letters, or control characters; file offer names are
  sanitized to one path component. Bundle members are grouped under
  `<destinationDir>/<bundleId>/<relative name>` and `done.path` reports the
  committed absolute path.
- A shared `TransferLedger` makes a re-offer of a completed `transferId`
  idempotent (accept at `size`, no chunks, same `done.path`), which pairs with
  client failover after a dropped connection.
- Options: `autoAccept` (boolean or predicate), `maxTransferBytes`,
  `chunkSize`, `controlTimeoutMs`, `onText`, `onTransfer`, `onCancel`, `onError`.
- There is no delete operation in protocol v1; the receiver only removes its own
  temporary `.part` on hash/size failure or after successful commit.

## Transport health and selection

`scoreCandidate` and `chooseTransport` remain unchanged.

- `TransportHealthTracker` tracks a rolling 5-minute window of consecutive
  failures per transport (`LINK_FAILURE_WINDOW_MS`) plus latest latency and
  throughput metrics; a success resets the failure streak.
- `StickyTransportSelector` keeps the selected transport sticky for a session,
  clears it on failure, supports per-call explicit `auto|adb|lan` overrides,
  and delegates scoring to `chooseTransport`.
- `measureThroughputMbps` and `runThroughputProbe(probeFn, bytes = 256 KiB)`
  convert a caller-supplied probe operation (or completed transfer) into Mbps.
  The contract has no dedicated throughput-probe frame; the high-level node
  uses ping RTT for initial probing and records throughput from completed
  transfers for later large-payload choices.
- `LinkNode` probes each available transport (TLS handshake + `ping`) and picks
  with `chooseTransport`; on a connect/transfer failure it marks the failed
  transport, excludes it for the operation, retries the other candidate, and
  re-offers the same `transferId` so the receiver resumes from `.part`.

## High-level API (`LinkNode`)

```ts
import { createLinkNode } from "@clopsie/link-core";

const node = await createLinkNode({
  device: { id: "...", name: "Studio PC", platform: "windows", version: "0.1.0" },
  stateDir: "C:/Users/me/.clopsie/link",       // default: CLOPSIE_LINK_STATE_DIR or ~/.clopsie/link
  destinationDir: "C:/Users/me/Clopsie/incoming",
  adb: { runner, devicePort: 47923, enabled: true },
  mdns,                                          // optional injectable MdnsDiscoveryService
  autoAccept: true,                              // boolean or (offer, remoteDevice) => boolean
  maxTransferBytes: undefined,
  onText, onTransfer, onCancel, onError, onPaired,
});
```

The node is an `EventEmitter` and also accepts callbacks. Events:
`text`, `transfer`, `cancel`, `paired`, `listening`, `session`, `linkError`.
Text/transfer events include `peerId`, optional `transport`, and
`direction: "incoming" | "outgoing"`.

Methods:

- `discover({ timeoutMs?, manual?, includeMdns?, includeAdb? }) -> Promise<DiscoveredPeer[]>`
  combines mDNS LAN peers, manual `host:port` entries, and authorized ADB
  devices (allocating forward tunnels).
- `beginPairing({ ttlMs?, maxAttempts?, codeLength? }) -> { code, expiresAt, maxAttempts, fingerprint }`
  creates a one-time host pairing code. Start `listen()` so the other device can
  connect and submit `pair.request`.
- `pairWithPeer({ code, host?, port?, serial?, devicePort?, fingerprint?, timeoutMs? })`
  performs client-side TLS pinning + `hello` + `pair.request` and persists the
  host on `pair.accept`. `serial` pairs through an `adb forward` tunnel instead
  of `host:port`.
- `listen({ host?, port?, mdns? }) -> Promise<{ host, port, close() }>`
  runs the TLS 1.3 pairing/data server (default port 47923), handles pairing
  requests using the active `PairingManager` code, accepts paired sessions, and
  optionally advertises `_clopsie-link._tcp` through the configured mDNS
  service.
- `sendText(target, body, { preference? }) -> Promise<TextMessage>`
- `sendFile(target, path, { preference?, name?, transferId?, chunkSize? }) -> Promise<SendTransferResult>`
- `sendBundle(target, directoryPath, { preference?, bundleId?, files?, extraFiles?, chunkSize? })`
  defaults to `LINK_RECORDING_BUNDLE_FILES` (`recording.mp4`, `recording.arec`,
  `interactions.json`, `capture.json`) plus `extraFiles`, sharing one
  `bundleId`.
- `pull(target, { preference?, timeoutMs?, maxItems? }) -> Promise<{ peerId, texts, transfers }>`
  connects to a paired peer and collects incoming offers/text for the timeout
  window. **Contract note:** protocol v1 has no pull-request control message, so
  the peer must initiate offers (for example Android pushing new recordings).
  A true `link pull --latest` request needs a future protocol message; this
  implementation does not invent one because unknown control message types are
  protocol errors.
- `status() -> LinkStatus` reports `device`, `fingerprint`, `listening`,
  `pairedPeers`, `chosenTransport`, `reason`, `lastSelection` (including
  `sticky`), active session counts, and ADB availability/error.
- `revokePeer(idOrFingerprint) -> Promise<boolean>` removes the paired peer and
  closes its sessions.
- `close()` closes the listener, sessions, mDNS service, and cleans up all ADB
  tunnels.

`target` is a paired device id or name string, or an object
`{ id?, name?, host?, port?, serial?, fingerprint? }`. A paired record is
required for data operations; unpaired peers are rejected on both sides.

## Shared conformance fixtures

Located in `packages/link-core/test/fixtures/conformance/`:

- `frames.json` (exact J/B frame hex, payload hex, invalid frames, rejected
  length headers, limits);
- `control-messages.json` (valid/invalid control messages);
- `paths.json` (sanitization, bundle path validation, conflict naming);
- `transport-selection.json` (scoring/override cases);
- `README.md` (encoding rules and Kotlin consumption notes).

`test/conformance.test.ts` loads these files; Android Kotlin tests should
consume the same JSON fixtures.

## Tests

`test/transport.test.ts` covers the base scoring contract. Additional suites
use loopback sockets and injected ADB/mDNS fakes:

- `frames.test.ts`, `control.test.ts`, `conformance.test.ts`;
- `paths.test.ts`, `cert.test.ts`, `pairing.test.ts`;
- `adb.test.ts`, `discovery.test.ts`, `health.test.ts`;
- `sync.test.ts` (ping/text/chunk/resume/verify/conflicts/traversal/bundles/protocol errors);
- `highlevel.test.ts` (TLS pairing over loopback, unpaired rejection,
  one-time codes, pinning, revocation, sticky status, pull, ADB override and
  cleanup, LAN-drop failover with `.part` resume).
