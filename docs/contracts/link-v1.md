# Clopsie Link protocol contract, version 1

Status: draft contract for parallel implementation by `@clopsie/link-core` (TypeScript/Windows CLI) and the Android Kotlin client. Both implementations must pass the shared conformance vectors added by `@clopsie/link-core`.

## Goals

- One framed protocol for phone-to-PC transfers, short text messages, and recording-bundle sync.
- Two interchangeable transports: ADB loopback tunnel and LAN.
- Automatic selection by measured latency, throughput, and reliability, with failover and resume.
- No plaintext or unauthenticated LAN traffic.

## Constants

- Protocol version: `1`
- Default TCP port: `47923` (loopback for ADB, LAN port for direct connections)
- Phone-side ADB reverse port: `47925` (persisted on Android, matching the PC default; reserved: `47923` own Link listener, `47924` Agent Bridge). Android never scans or silently falls back from a configured reverse port.
- mDNS service: `_clopsie-link._tcp`
- Maximum JSON control frame: 1 MiB
- Maximum binary chunk: 1 MiB
- Default chunk size: 256 KiB

## Transports

### ADB

- Used when `adb` is on `PATH`, the device is authorized, and the app's Link endpoint is reachable.
- PC to phone: `adb forward tcp:0 tcp:47923`.
- Phone to PC: `adb reverse tcp:<reverse-port> tcp:47923` using the phone's persisted reverse port (default `47925`) when the phone initiates to a PC listener.
- The client connects to the allocated loopback port. ADB provides transport authentication and encryption.
- No LAN permission or mDNS discovery is needed.

### LAN

- Phone and PC run the same protocol. The Android app hosts a server on port `47923` while the Link service is active; the PC CLI may host a listener for `link daemon` / `link watch`.
- Discovery uses mDNS service `_clopsie-link._tcp` with TXT records `v=1`, `id=<device-id>`, `name=<display-name>`, `fp=<cert-fingerprint>`.
- If mDNS is blocked (AP isolation, guest Wi-Fi, firewall), the user can enter the peer's `host:port` and pairing code manually.
- Security: TLS 1.3 with per-device self-signed certificates generated on first use. During pairing the peers exchange and persist each other's certificate fingerprint (pinned). Unpaired peers are rejected before any file or text data is accepted.
- Pairing: the host displays a short one-time code and fingerprint (QR or text); the other side submits it in `pair.request`. A successful pairing stores the peer and certificate. Pairing can be revoked on either side.

## Framing

All integers are network byte order.

```text
frame := kind:u8 | length:u32 | payload[length]
kind 'J' (0x4A): UTF-8 JSON control message
kind 'B' (0x42): binary file chunk:
  transfer_id: 36-byte ASCII UUID
  offset: u64
  data: remaining bytes (length - 44)
```

Unknown kinds, frames larger than the limits, or invalid UTF-8/JSON are protocol errors and close the connection.

## Control messages

Every message has a `type` string. IDs are UUID strings unless stated otherwise. Timestamps are milliseconds since the Unix epoch.

| Type | Direction | Fields | Purpose |
| --- | --- | --- | --- |
| `hello` | both | `protocol`, `device{id,name,platform,version}`, `capabilities[]` | Protocol and device handshake. Must be first. |
| `ping` / `pong` | both | `nonce`, `sentAt` | Health probe used for transport scoring. |
| `pair.spake2` | client to host | `pA`, `device`, `fingerprint`, `passwordKind?` | Starts SPAKE2 pairing. The password (code or QR secret) is never sent. |
| `pair.spake2.reply` | host to client | `pB` | Host SPAKE2 share. |
| `pair.confirm` | client to host | `cA` | Client confirmation MAC. |
| `pair.accept` / `pair.reject` | host to client | `device`, `fingerprint`, `reason?` | Pairing result. `pair.accept` carries the host confirmation MAC `cB`, which the client verifies before persisting the peer. |
| `pair.request` | client to host | `code`, `device`, `fingerprint` | Legacy v1 pairing. Rejected by SPAKE2 implementations because it carries the code in plaintext. |

### Pairing protocol

TLS 1.3 with mutual certificates is established first. Pairing then runs RFC 9382 SPAKE2 with the `SPAKE2-P256-SHA256-HKDF-HMAC` ciphersuite:

1. The user enters a one-time numeric code on both devices, or scans a `clopsie://pair/v1` QR payload carrying host, port, certificate fingerprint and a 32-byte secret.
2. Client sends `pair.spake2`; host replies `pair.spake2.reply`.
3. Client sends `pair.confirm`; the host verifies it, persists the peer, and replies `pair.accept` with `cB`.
4. The client verifies `cB` and persists the host.

The password never crosses the wire, so an active man-in-the-middle with a wrong code cannot complete pairing. A numeric SAS can be compared out of band when both screens are visible. Codes are one-time, expire, have attempt limits, and are rate limited. Discovery hints (mDNS TXT, broadcast beacons) are never trusted for identity; certificate pinning and this pairing decide trust.

| `text` | both | `id`, `body`, `sentAt` | Short user-visible text message. Maximum 64 KiB UTF-8. |
| `offer` | sender | `transferId`, `name`, `size`, `sha256`, `kind`, `bundleId?` | Announce a file (`kind: "file"`) or a recording bundle member (`kind: "bundle-member"`). |
| `accept` | receiver | `transferId`, `offset` | Accept transfer and resume at `offset`. |
| `reject` | receiver | `transferId`, `reason` | Refuse transfer. |
| `complete` | sender | `transferId`, `sha256` | All chunks sent; receiver verifies size and hash. |
| `done` | receiver | `transferId`, `path?` | Transfer verified and atomically committed. |
| `cancel` | both | `transferId`, `reason` | Abort transfer. |
| `error` | both | `code`, `message`, `transferId?` | Recoverable protocol error. |

## Transfer rules

- The receiver accepts chunks only at or after the accepted offset. Sending a lower offset is a protocol error.
- Data is written to a `.part` file in the destination directory and renamed atomically only after `complete` passes size and SHA-256 verification.
- The receiver resumes from the current `.part` size if a connection drops, bounded by the original offer.
- File names are sanitized to a single path component. Bundle member names must be relative, must not contain `..`, and are rejected otherwise.
- Existing files are never overwritten silently. Conflicts get a deterministic suffix such as ` (2)`.
- A recording bundle is `recording.mp4`, `recording.arec`, `interactions.json`, `capture.json` (and optional extra files) sharing one `bundleId`.
- No delete operation is part of protocol version 1.

## Transport selection

Candidates are collected from ADB and LAN. For each candidate the initiator performs a TLS/session handshake and a `ping` probe, and may run a small throughput probe (256 KiB) when both paths are available.

- Small payloads (< 1 MiB, text/control): prefer lowest handshake latency, then fewer recent failures.
- Large payloads (files/bundles): prefer highest recent throughput with a penalty for failures and latency.
- A candidate with two consecutive failures within the last 5 minutes is deprioritized.
- The chosen candidate is sticky for the session. On connect or transfer failure, retry the other candidate and resume from the last acknowledged offset.
- The CLI accepts `--transport auto|adb|lan` and reports the chosen transport and reason in `link status`.

## CLI surface (Windows)

```text
clopsie link status [--json]
clopsie link devices [--json]
clopsie link pair [--port 47923]
clopsie link listen [--port 47923]       # receive pushes (daemon-friendly)
clopsie link watch [--adb]                # pull new recordings when ADB appears
clopsie link send <path> --to <device> [--transport auto|adb|lan]
clopsie link pull [--latest|--all] [--transport auto|adb|lan]
clopsie link text <message> --to <device>
```

**Known v1 limitation:** protocol version 1 has sender-initiated `offer` messages only; there is no `pull.request` or directory-list verb. `clopsie link pull` therefore connects to a paired peer and collects text/offers that the peer initiates during the wait window. True PC-initiated pull (asking Android for "latest recording" on demand) requires a future control message and matching Android and CLI support; v1 implementations must not invent an unknown message type. Android-to-PC transfer works today by pushing from Android to a listening PC (`clopsie link listen`) or by having Android send a file/bundle/text to a paired peer.

Android exposes the same capabilities in its Link tab and an optional foreground "available nearby" service with a persistent notification. Background reachability is best-effort and must be shown honestly in the UI.
