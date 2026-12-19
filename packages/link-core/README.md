# @clopsie/link-core

Shared Link v1 protocol implementation for Clopsie: framed stream codec, TLS 1.3
pairing with certificate fingerprint pinning, mDNS/manual discovery, ADB
loopback tunnels, resumable SHA-256 verified transfers, transport health
selection, and the high-level `LinkNode` API used by the Windows CLI.

Wire contract: `docs/contracts/link-v1.md`.
Conformance vectors: `packages/link-core/test/fixtures/conformance/`.

## Constants and message types

From `src/protocol.ts`:

- `LINK_PROTOCOL_VERSION = 1`, `LINK_DEFAULT_PORT = 47923`,
  `LINK_ADB_REVERSE_PORT = 47925` (phone-side ADB reverse port, distinct from
  the phone's 47923 Link listener), `LINK_MDNS_SERVICE = "_clopsie-link._tcp"`;
- `LINK_MAX_CONTROL_FRAME = 1048576`, `LINK_MAX_BINARY_FRAME = 1048576`,
  `LINK_BINARY_HEADER_BYTES = 44`, `LINK_MAX_BINARY_DATA = 1048532`,
  `LINK_DEFAULT_CHUNK_SIZE = 262144`, `LINK_MAX_TEXT_BYTES = 65536`;
- `LinkControlMessage` union for every v1 message (`hello`, `ping`, `pong`,
  `pair.spake2`, `pair.spake2.reply`, `pair.confirm`, legacy `pair.request`,
  `pair.accept`, `pair.reject`, `text`, `offer`, `accept`,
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
  TTL 120 s, 5 attempts) plus optional QR secrets, enforces expiry, attempt
  limits, and sliding-window rate limiting, and tracks SPAKE2 attempts
  (`beginSpake2Attempt`, `failSpake2Attempt`, `completeSpake2`). Pairing codes
  and secrets never cross the wire; legacy plaintext code verification was
  removed.

Pairing flow: the host calls `LinkNode.beginPairing()` (showing `code` and
`fingerprint`, or a QR payload with `secret`), the client calls
`LinkNode.pairWithPeer({ host, port, code, fingerprint?, serial? })` or passes
`qr`. Both exchange `hello` first; the client submits `pair.spake2` with its
TLS certificate fingerprint and blinded pA (the code/secret never crosses the
wire); the host verifies the fingerprint equals the actual TLS client
certificate, replies with pB, verifies the client confirmation MAC cA,
persists the client, and returns `pair.accept` with cB. The client verifies cB
before persisting. Unpaired TLS peers are rejected after `hello` before any
`text`/`offer` data is accepted.
`LinkNode.revokePeer(idOrFingerprint)` removes a peer and closes its sessions.

## Discovery

The discovery ladder merges and dedupes candidates from injectable sources,
labels every entry with its source(s) and last-seen time, and orders them by
measured latency plus a penalty for recent failures. Discovery is untrusted:
every non-paired candidate is marked `hint: true` and identity is confirmed
only by TLS certificate pinning plus pairing/hello, never by mDNS TXT or
broadcast payload fields.

- `MdnsDiscovery` implements the `_clopsie-link._tcp` browser/responder with a
  dependency-free DNS wire codec (`encodeDnsMessage`, `decodeDnsMessage`,
  `DNS_TYPE`). TXT records are `v=1`, `id=<device-id>`, `name=<display-name>`,
  `fp=<fingerprint>`. It uses an injectable `MdnsTransport` (default
  `UdpMdnsTransport` on `224.0.0.251:5353` with `reuseAddr`), so tests and hosts
  with blocked multicast can provide their own transport. Discovered peers
  include id, name, host, port, fingerprint, protocol version, and
  `transport: "lan"`.
- `BroadcastBeaconDiscovery` (from `src/beacon.ts`) uses an injectable
  `BroadcastTransport` (default `UdpBroadcastTransport` bound to UDP port
  `LINK_UDP_BEACON_PORT` = 47923 with broadcast enabled) and sends queries to
  every directed subnet broadcast address plus `255.255.255.255`. Wire messages
  are JSON (`magic: "clopsie-link-beacon"`, `type: "query" | "announce"`).
  Source address from the UDP packet is used as the host hint.
- `SubnetSweepDiscovery` (from `src/sweep.ts`) parses a configurable IPv4 CIDR
  (default the local non-VPN `/24`), caps total hosts (`LINK_SWEEP_MAX_HOSTS` =
  1024), probes with bounded concurrency (default 32) and a short TLS 1.3 probe
  (default 250 ms) on port 47923. `probe` and `interfaces` are injectable.
- `TailscaleDiscovery` (from `src/tailscale.ts`) runs
  `tailscale status --json` through an injectable `TailscaleRunner`, discovers
  online peers with IPv4 addresses, and resolves `--tailscale` names/MagicDNS
  names. `parseTailscaleStatus` and `resolveTailscaleName` are exported.
- `parseManualEndpoint("host:port" | "[ipv6]:port" | "host")` and
  `manualPeer`/`manualPeersFromSpecs` implement the manual host:port fallback.
- `mergeDiscoveredPeers`, `orderDiscoveredPeers`, `mergeAndOrderPeers`,
  `peerOrderScore`, `peerEndpointKey`, and `formatDiscoverySources` implement
  the merge/dedupe/ordering ladder.
- `LinkNode.discover({ manual, includeMdns, includeAdb, includeBroadcast,
  includeSweep, includeTailscale, timeoutMs })` runs the configured ladder,
  merges/orders candidates, and caches LAN hints. `LinkNode.explainDiscovery()`
  returns a `DiscoveryReport` (`peers`, `sources`, `diagnostics`) and
  `LinkNode.lastDiscovery()` returns the last report.
- `diagnoseDiscovery()` and `inspectWindowsFirewall(runner, { executablePath })`
  power `link devices --explain` with diagnostics for mDNS multicast blocked,
  broadcast blocked, AP/client isolation, Windows firewall, VPN interface,
  Android local-network permission, Link service off, and Tailscale
  unavailable. On Windows the firewall probe parses `netsh` inbound rules per
  rule block to detect enabled Block rules for the running executable, parses
  `allprofiles state` instead of treating any ON/OFF mix as "off", and queries
  `Get-NetConnectionProfile` (via PowerShell) for Public active network
  profiles. Diagnostics carry exact `commands` for remediation (delete the
  Block rule, add an inbound allow rule for the executable on Private, or
  `Set-NetConnectionProfile ... -NetworkCategory Private`). Probes are
  best-effort: unavailable `netsh`/PowerShell commands produce explicit
  "unknown" diagnostics instead of silent success or failure. All probes
  (interfaces, command runner, firewall inspection) are injectable.
- `LinkNode.status()` includes `discoverySources` and `lastDiscovery` so
  `link status` reports where discovery looked alongside the chosen transport
  and reason.

## SPAKE2 pairing and QR

- `Spake2Session` implements RFC 9382 SPAKE2 with the
  `SPAKE2-P256-SHA256-HKDF-HMAC` ciphersuite (`@noble/curves` P-256 point
  arithmetic), RFC P-256 M/N points, confirmation MACs in both directions
  (`confirmA` sent by client, `confirmB` sent by host), and a numeric SAS
  (`deriveSpake2Sas`, `verifySpake2Sas`).
- The one-time numeric code or QR secret derives the password scalar
  `w = SHA-256("clopsie-link/spake2/p256/password/v1\0" || utf8(password)) mod n`
  and never crosses the wire. The transcript binds identities, both TLS
  certificate fingerprints, and the SPAKE2 shares in AAD.
- `createPairingSecret()` creates a 32-byte base64url secret.
  `encodePairingQr({ host, port, fingerprint, secret })` produces a
  `clopsie://pair/v1?host=...&port=...&fp=...&secret=...` URI (optional `id`,
  `name`, `transport`), and `parsePairingQr()` validates URI or JSON payloads.
- Wire flow (TLS 1.3 mutual certificates first): client sends `pair.spake2`
  with pA, device, certificate fingerprint, and optional `passwordKind`
  (`code` or `secret`); host replies `pair.spake2.reply` with pB; client sends
  `pair.confirm` with cA; host verifies cA, persists the peer, and sends
  `pair.accept` with cB. The client verifies cB before persisting. Legacy
  `pair.request` carrying a plaintext `code` is rejected.
- `LinkNode.beginPairing({ ttlMs, maxAttempts, codeLength, qr, secret,
  expectedSas, confirmSas })` returns `{ code, expiresAt, maxAttempts,
  fingerprint, secret?, qr? }`.
  `LinkNode.pairWithPeer({ code | qr | secret, manual, tailscale, host, port,
  serial, fingerprint, expectedSas, onSas, confirmSas, transport })` supports
  numeric codes, QR payloads, manual endpoints, Tailscale names, ADB serials,
  and SAS checks. `expectedSas` and the async `confirmSas` hook run before
  `pair.confirm` is sent, so a mismatch or declined prompt aborts with
  `sas_mismatch` before either peer persists the pairing. The host side
  supports the same guard in `beginPairing` before `peerStore.add`.
  The host emits `pairingSas` / calls `onPairingSas` for out-of-band comparison.
- `PairingManager` keeps one-time codes, TTL expiry, attempt limits, an
  optional QR secret, and sliding-window rate limiting
  (`rateLimit: { maxAttempts, windowMs }`). `beginSpake2Attempt`,
  `failSpake2Attempt`, and `completeSpake2` track SPAKE2 attempts.
- `FilePairedPeerStore` records `endpoints` (last known transport/host/port)
  in addition to `lastLan`, `adbSerial`, fingerprint, name, and timestamps.

## ADB transport

- `NodeAdbRunner` runs the `adb` executable from `PATH` via `node:child_process`;
  any `AdbRunner` can be injected for tests or packaging.
- `isAdbAvailable`, `probeAdb`, `listAdbDevices`, `parseAdbDevices` detect `adb`,
  parse `adb devices -l`, and distinguish authorized `device` entries (USB and
  wireless `ip:port` serials) from `unauthorized`, `offline`, and `no
  permissions`.
- `allocateAdbForward(runner, serial, devicePort)` runs
  `adb -s <serial> forward tcp:0 tcp:<devicePort>` and parses the allocated
  loopback port (PC-to-phone direction, unchanged).
  `allocateAdbReverse(runner, serial, pcPort = 47923, reversePort = LINK_ADB_REVERSE_PORT)`
  runs `adb -s <serial> reverse tcp:<reversePort> tcp:<pcPort>` for
  phone-initiated connections. The phone-side reverse port defaults to 47925
  so it does not conflict with the phone's own 0.0.0.0:47923 Link listener;
  pass an explicit `reversePort` when the default is taken.
  `removeAdbTunnel` removes via `<forward|reverse> --remove tcp:<allocated>`.
- `AdbTunnelManager(runner, devicePort = 47923, reversePort = 47925)` tracks
  allocated tunnels, exposes `reversePort`, and cleans them up on `release`,
  `releaseAll`, and `LinkNode.close()`. `LinkNodeOptions.adb.reversePort`
  configures it (CLI `--reverse-port`). `discoverAdbEndpoints` allocates
  forward tunnels for every authorized device.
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
  adb: { runner, devicePort: 47923, reversePort: 47925, enabled: true },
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
- `beginPairing({ ttlMs?, maxAttempts?, codeLength?, qr?, secret? }) -> { code, expiresAt, maxAttempts, fingerprint, secret?, qr? }`
  creates a one-time host pairing code (and optional high-entropy QR secret).
  Start `listen()` so the other device can connect and run SPAKE2 pairing.
- `pairWithPeer({ code? | qr? | secret?, host?, port?, manual?, tailscale?, serial?, devicePort?, fingerprint?, transport?, timeoutMs?, expectedSas?, onSas?, confirmSas? })`
  performs client-side TLS pinning + `hello` + SPAKE2 and persists the host on
  `pair.accept` with the host confirmation MAC verified. The host persists
  the client's observed remote IP (normalizing IPv4-mapped IPv6) with the
  default Link port so a later host process can initiate `send`/`pull` back
  to the client. `serial` (or `--transport adb` with an authorized device)
  pairs through an `adb forward` tunnel instead of `host:port`.
- `explainDiscovery({ timeoutMs?, manual?, include*? }) -> Promise<DiscoveryReport>`
  returns `{ peers, sources, diagnostics, generatedAt }` for `--explain`.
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
