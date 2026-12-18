# @clopsie/agent-bridge

PC-side MCP stdio server and pinned Link-TLS client for the Clopsie Agent Bridge v1 contract (`docs/contracts/agent-bridge-v1.md`).

It gives an MCP-capable AI agent cached accessibility snapshots, event-driven waits, serialized actions, and JPEG screenshots from a paired Android phone instead of repeated `uiautomator dump` calls.

## Scope and honest limit

This package implements the PC side and a loopback mock of the phone side:

- Incremental J-frame codec (`kind:u8 | length:u32be | payload`, max 1 MiB JSON).
- Strict message validation with bounded nodes, events, text, screenshots, and event detail.
- TLS 1.3 client with mutual certificates and pinned peer certificate fingerprints, reusing `@clopsie/link-core` identity, TLS, fingerprint, peer store, ADB, and transport health helpers.
- ADB loopback and LAN endpoint candidates with Link-style latency/failure scoring and failover.
- Per-peer cache: latest resolved snapshot, diff application, 500-event ring buffer by default, latest JPEG screenshot.
- Event-driven `wait_for_change(sinceSeq, timeoutMs)` resolved by incoming frames, never by device polling.
- Serialized per-peer action queue with `action.result` id correlation and ref validation against the latest tree before sending.
- Minimal hand-rolled MCP JSON-RPC stdio server exposing the 13 contract tools.
- Loopback mock phone bridge and Vitest unit tests.

**The Android accessibility service is not in this package.** It is a separate future session in the Android app. The mock bridge is test-only. A real phone will not answer on port 47924 until the Android side implements the phone side of the contract described below.

## Build, test, and run

Run builds and tests in GitHub Actions (the repo does not run heavy local builds):

```bash
pnpm --filter @clopsie/link-core... build
pnpm --filter @clopsie/agent-bridge build
pnpm --filter @clopsie/agent-bridge typecheck
pnpm --filter @clopsie/agent-bridge test
```

Run the MCP server with any MCP stdio client:

```json
{
  "mcpServers": {
    "clopsie-agent-bridge": {
      "command": "node",
      "args": ["C:/path/to/clopsie/packages/agent-bridge/dist/mcp-server.js"],
      "env": {
        "CLOPSIE_LINK_STATE_DIR": "C:/Users/<you>/.clopsie/link"
      }
    }
  }
}
```

The installed binary name is `clopsie-agent-bridge` (pointing at `dist/mcp-server.js`). stdout is reserved for newline-delimited JSON-RPC; startup errors go to stderr.

Environment:

- `CLOPSIE_LINK_STATE_DIR` overrides the Link state directory. Default is `~/.clopsie/link`, the same directory used by `clopsie link`.

## Pairing and trust expectations

The phone must be paired first using Clopsie Link v1 (`clopsie link pair` on this PC against the phone's Link listener on port 47923). This package reads the existing Link state directory:

- `identity.key` and `identity.crt`: PC TLS identity created by Link. The Agent Bridge reuses it as the mutual TLS client certificate. Never copied or logged.
- `peers.json`: paired phones with pinned SHA-256 certificate fingerprints and known LAN/ADB endpoints.
- `device.json`: PC device id/name/platform/version used in `hello`; created with mode 0600 if missing.

Trust rules:

- Every connection is TLS 1.3 with mutual certificates. The PC verifies the phone certificate SHA-256 against the paired fingerprint from `peers.json` (pinning). A mismatch fails with `fingerprint_mismatch`; there is no plaintext or unpinned fallback.
- The phone must verify the PC client certificate fingerprint against its paired peers and enforce it in the Agent Bridge service before streaming snapshots or executing actions. Unpaired clients get `error` code `unpaired` and the PC maps it to `permission_denied`.
- The phone serves the Agent Bridge TLS listener on port `47924` (Link uses `47923`), or an ADB forward tunnel to port `47924`.
- ADB candidates use `adb -s <serial> forward tcp:0 tcp:47924` loopback only and still run TLS with the same pinning.
- The bridge reads paired LAN endpoints from `peers.json`; a manual `host`/`port` override is allowed on `bridge_connect` and still pinned.

Handshake sequence on every connection (including reconnect):

1. TLS 1.3 mutual-certificate handshake with pinning.
2. Both sides send `hello` as their first frame (`protocol: 1`, `device`, `capabilities`).
3. PC sends `ping` and expects matching `pong`; RTT is used for transport scoring.
4. After endpoint selection the PC sends `subscribe { includeScreenshots, maxFps, maxEvents }`.
5. The phone immediately sends a full `snapshot` (`seq` restarts at 1 per connection; no `diff`). `bridge_connect` waits for this first full snapshot before returning.

Endpoint selection probes available ADB and LAN candidates, scores them with `StickyTransportSelector` / `TransportHealthTracker` / `chooseTransport` from `@clopsie/link-core`, keeps the best live connection, closes the others, and releases unused ADB tunnels. Preferences: `auto` (default), `adb`, or `lan`. Failures are penalized for five minutes, and reconnect after a drop can fail over to the other transport.

## MCP tools

All tools return compact text plus `structuredContent`. Tool-level failures set `isError: true` and return `{ error: { code, message, hint, reason?, details? } }` with actionable next steps.

| Tool | Parameters | Result |
| --- | --- | --- |
| `bridge_devices` | none | Paired devices, connection state, endpoints, cached counters, transport health. Start here. |
| `bridge_connect` | `device?`, `transport?`, `timeoutMs?`, `host?`, `port?`, `serial?`, `includeScreenshots?`, `maxFps?`, `maxEvents?` | Connects, subscribes, returns selected transport, latency, phone hello, first snapshot metadata. |
| `screen_snapshot` | `device?` | Latest resolved snapshot (`seq`, `package`, `screen`, `nodes[]`, `diffApplied`). |
| `wait_for_change` | `sinceSeq`, `device?`, `timeoutMs?` (default 15000) | Resolves `changed: true` with latest snapshot and new events when a snapshot/event with `seq > sinceSeq` arrives, or `timedOut: true`. No polling. |
| `tap` | `device?`, `ref?` or `x`,`y` | Validates ref/geometry, sends serialized `tap`, waits for `action.result`. |
| `long_press` | `device?`, `ref?` or `x`,`y`, `durationMs?` (default 500) | Serialized `longPress`. |
| `swipe` | `x1`,`y1`,`x2`,`y2`, `device?`, `durationMs?` (default 300) | Serialized `swipe`; coordinates must be inside the latest screen. |
| `type_text` | `text`, `device?`, `ref?` | Serialized `type`; UTF-8 text up to 16 KiB; optional ref validated. |
| `press_key` | `key` (`back` \| `home` \| `recents`), `device?` | Serialized navigation key action. |
| `screenshot` | `device?` | Sends `capture`, waits for fresh JPEG `screenshot`, returns MCP image content plus metadata. |
| `events_since` | `sinceSeq`, `device?` | Events from the ring buffer with `seq > sinceSeq`; reports eviction truncation. |
| `bridge_status` | none | Server identity/fingerprint, state dir, ADB availability, paired devices, active connections, cached state and transport health. |
| `bridge_disconnect` | `device?` | Closes one connection or all, releases ADB tunnels. |

`device` accepts paired device id, name, or fingerprint. When exactly one phone is connected (or paired for `bridge_connect`), `device` can be omitted.

## Wire details clarified for v1

The frozen contract leaves the diff and swipe field shapes open. This implementation uses:

- Full snapshot: omit `diff`; `nodes[]` is the complete tree.
- Diff snapshot: include `diff: { baseSeq, removed: string[] }`; `nodes[]` contains only upserted (new or changed) nodes. Apply against a cached snapshot whose `seq === baseSeq`: delete `removed` refs, then upsert `nodes` by `ref` preserving existing order for replaced refs and appending new refs. A missing base is `snapshot_diff_without_base`; a mismatched base is `snapshot_diff_mismatch` (protocol error, connection closed).
- `tap` / `longPress` action: `ref` OR numeric `x`,`y`. `longPress` may include `durationMs` (1-60000).
- `swipe` action: `x: [x1, x2]`, `y: [y1, y2]`, optional `durationMs`.
- `type` action: `text`, optional `ref`.
- `back` / `home` / `recents`: no coordinates or text.
- `screenshot` has no correlation id in v1; the PC resolves pending `capture` requests FIFO as screenshots arrive, and keeps only the latest JPEG per peer.
- Sequence numbers are monotonic non-decreasing per connection across snapshots, events, and screenshots. `wait_for_change` triggers only on snapshot/event changes with `seq > sinceSeq`. Reconnect resets sequence tracking, clears cached snapshot/events/screenshots, and requires a fresh full snapshot.
- `event.detail` is any JSON value up to 8 KiB serialized. `node.label`, `node.text`, `flags`, and `parent` are optional on input; `flags` defaults to `[]` and `parent: null` is treated as root.
- Nodes: unique refs matching `/^[A-Za-z0-9_.:-]{1,64}$/`, parent refs must exist, no cycles, bounds `[left, top, right, bottom]` with `right >= left` and `bottom >= top`.

Conformance fixtures live in `test/fixtures/agent-bridge-v1.json` and are consumed by the unit tests; Android Kotlin tests should consume the same JSON file for parity.

## Error mapping

Actionable codes: `invalid_argument`, `not_paired`, `unreachable`, `permission_denied`, `stale_ref`, `timeout`, `not_connected`, `connection_closed`, `protocol_error`, `fingerprint_mismatch`, `action_failed`, `adb_unavailable`, `no_snapshot`, `remote_error`, `state_error`, `internal_error`.

- Phone `error` codes `unpaired`, `not_paired`, `permission_denied`, `forbidden`, `unauthorized` map to `permission_denied`.
- `timeout`, `stale_ref`, `fingerprint_mismatch`, `action_failed`, and protocol errors map to their matching codes; other phone errors map to `remote_error` and are retained in `bridge_status`.
- Link `fingerprint_mismatch` maps to `fingerprint_mismatch`; `tls_timeout` maps to `timeout`; `adb_*` maps to `adb_unavailable`; peer store/identity failures map to `state_error`.
- `action.result { ok: false, error }` rejects with `action_failed`; a matching `id` is required. Unknown result ids and invalid frames are protocol errors and close the connection.

## Limits and security

- Frame kind must be `J` (`0x4a`); payload length is checked against 1 MiB before waiting for the body. Fatal UTF-8 and JSON parsing; unknown fields are rejected; invalid frames close the connection.
- Snapshots: max 10,000 nodes; screen dimensions 1-32,768; bounds finite within +/-10,000,000; label 4,096 chars; text 16,384 chars; flags 32 items.
- Events: ring default 500, max configurable 5,000; detail max 8 KiB; truncated reads are reported.
- Actions: text max 16 KiB UTF-8; refs validated against latest tree; coordinates validated inside latest screen; durations 1-60,000 ms.
- Screenshots: base64 JPEG only, checked for JPEG SOI bytes and frame size; kept in memory only, one per peer; never written to disk.
- No phone-supplied paths are ever used. The only state writes are the fixed `device.json` under the Link state dir with atomic mode 0600 writes.
- No telemetry, ads, or Clopsie hosted-service calls. Network access occurs only on explicit connect/action/capture requests to the paired phone endpoint.
- No new third-party dependencies were added; the only dependency is the workspace `@clopsie/link-core`. Dev dependencies match the repo baseline (TypeScript, Vitest, `@types/node`).

## Mock phone bridge

`MockBridge` in `src/mock-bridge.ts` listens on loopback (`127.0.0.1`, ephemeral port by default) with Link TLS 1.3 mutual certificates and implements:

- `hello`, `ping`/`pong`, `subscribe` with immediate full snapshot.
- `updateSnapshot` (full broadcast), `pushDiff` (diff broadcast), `pushEvent`, `pushScreenshot`, `pushError`.
- `capture` -> one JPEG screenshot.
- `action` -> configurable `actionHandler`, records `receivedActions`, tracks `maxConcurrentActions`, replies `action.result` with matching id.
- Optional `pairedClientFingerprints` allowlist; unpaired clients receive `error` `unpaired` after hello.
- `dropConnections` to simulate link loss and `close()` to stop.

`test/bridge.test.ts` covers full connect/cache/diff/wait/action/capture/error/reconnect/ADB-LAN selection and failover flows against this mock. Unit tests cover framing, validation, cache/diff/ref/event/screenshot state, error mapping, and MCP stdio handling.

## What the Android accessibility service must implement next

A future Android session should add the phone side of this contract:

1. A foreground/accessible TLS 1.3 listener on port `47924` using the Clopsie Link identity and paired-peer store, accepting only paired PC certificate fingerprints (mutual TLS + pin check).
2. J-frame codec with 1 MiB cap and strict message validation matching `test/fixtures/agent-bridge-v1.json`.
3. `hello` with `protocol: 1`, device metadata, and capabilities; `ping`/`pong` nonce echo.
4. `subscribe` handling that immediately sends a full snapshot (seq 1) and respects `includeScreenshots`, `maxFps`, and `maxEvents`.
5. Accessibility service snapshot builder producing `nodes[]` with stable refs for the snapshot lifetime, parent links, roles, labels, text, flags, and screen bounds; coalesced updates (about 100 ms windows) emitted as full snapshots or diffs with `baseSeq`/`removed` and monotonic sequence numbers, never dropping the latest state.
6. Event stream for window, content, focus, text, and scroll changes; optional JPEG screenshot streaming when subscribed.
7. `capture` screenshot response, `action` execution for `tap`, `longPress`, `swipe`, `type`, `back`, `home`, `recents` (including gesture dispatch), and serialized `action.result { id, ok, error? }` responses.
8. Permission gating: accessibility service enabled, notification/screen capture permission where needed for screenshots, and actionable phone errors (`unpaired`, `permission_denied`, `unavailable`).
