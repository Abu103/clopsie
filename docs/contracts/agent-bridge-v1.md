# Clopsie Agent Bridge contract, version 1

Status: draft contract for the PC-side MCP server (`packages/agent-bridge`) and the future Android accessibility service in Clopsie.

## Goal

Give an AI agent fast, event-driven access to a paired Android device's UI, instead of shelling out to `uiautomator dump` for every step.

- Structure channel: accessibility tree snapshots and diffs pushed by the phone.
- Pixels channel (optional): JPEG screenshots on change or on demand.
- Action channel: taps, long presses, swipes, text, and navigation keys executed on the phone.

## Transport

- TLS 1.3 with mutual certificates and pinned peer fingerprints, reusing the identity and trust rules of Clopsie Link (`docs/contracts/link-v1.md`). ADB loopback and LAN endpoints are both allowed; the PC chooses the fastest healthy one.
- Default port `47924` (Link itself uses `47923`).
- Frames: `kind:u8 | length:u32 | payload`, `kind 'J'` for UTF-8 JSON only in this version. Maximum JSON payload 1 MiB.
- The Android side is the server; the PC bridge is the client. The phone must be paired first.

## Messages

Every message has `type` and, where noted, `seq` (monotonic per connection).

| Type | Direction | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | both | `protocol`, `device{id,name,platform,version}`, `capabilities[]` | Must be the first message. Capabilities are duplex (v1.1 below); unknown strings are ignored. |
| `subscribe` | PC to phone | `includeScreenshots`, `maxFps`, `maxEvents` | Set what is streamed. |
| `snapshot` | phone to PC | `seq`, `timestamp`, `package`, `screen{width,height}`, `nodes[]`, `diff?`, `truncated?` | Full tree, or a diff against the previous sequence. `truncated` is v1.1. |
| `event` | phone to PC | `seq`, `timestamp`, `event`, `package`, `detail?` | Window, content, focus, text or scroll change. |
| `screenshot` | phone to PC | `seq`, `timestamp`, `format:"jpeg"`, `width`, `height`, `data` (base64), `captureId?` | Sent on change when subscribed, or after `capture`. `captureId` is v1.1. |
| `capture` | PC to phone | `id` | Request one screenshot. |
| `action` | PC to phone | `id`, `action`, `ref?`, `x?`, `y?`, `text?`, `durationMs?`, `direction?` | `tap`, `longPress`, `swipe`, `type`, `scroll`, `focus`, `back`, `home`, `recents`. `scroll`/`focus` and `direction` are v1.1. |
| `action.result` | phone to PC | `id`, `ok`, `error?`, `code?`, `elapsedMs?` | Result of an action. `code`/`elapsedMs` are v1.1. |
| `ping` / `pong` | both | `nonce` | Health and latency probe. |
| `error` | both | `code`, `message` | Recoverable protocol error. |

Node shape:

```json
{
  "ref": "n12",
  "role": "button",
  "label": "Save",
  "flags": ["clickable", "enabled"],
  "bounds": [48, 1900, 672, 2010],
  "parent": "n10",
  "text": "Save"
}
```

`ref` is stable for the lifetime of a snapshot sequence and is the address used by actions. The PC server validates a ref against its latest cached tree before sending an action.

## Behavior

- The phone coalesces accessibility events (for example 100 ms windows) and sends at most the subscribed rate. It never drops the latest state.
- The PC server keeps only the latest snapshot, the last N events (default 500), and the latest screenshot per peer in memory.
- `wait_for_change(sinceSeq, timeoutMs)` returns as soon as a newer snapshot or event arrives, or reports a timeout. It must not poll the device.
- Actions are serialized per peer and acknowledged with `action.result`.
- On reconnect the PC requests a fresh snapshot; sequence numbers restart.

## v1.1 additions (capability gated)

v1.1 is additive: `hello.protocol` stays `1`, every v1 message keeps its shape, and a peer that advertises only the base capabilities (`snapshot`, `diff`, `events`, `screenshot`, `actions`) behaves exactly as before. Both peers advertise capabilities in `hello.capabilities` (duplex). Unknown capabilities are ignored; absence means the peer does not support the feature.

| Capability | Advertised by | Enables |
| --- | --- | --- |
| `scroll` | phone | PC may send `action` with `action:"scroll"`. |
| `focus` | phone | PC may send `action` with `action:"focus"`. |
| `capture-id` | both | `screenshot.captureId` and correlated capture matching. |
| `node-package` | both | node `package`. |
| `snapshot-truncated` | both | `snapshot.truncated`. |
| `action-error-code` | both | `action.result.code` and `action.result.elapsedMs`. |

Example PC hello (base plus the fields it can receive):

```json
{"type":"hello","protocol":1,"device":{"id":"22222222-2222-4222-8222-222222222222","name":"Test PC","platform":"windows","version":"0.1.0"},"capabilities":["snapshot","diff","events","screenshot","actions","capture-id","node-package","snapshot-truncated","action-error-code"]}
```

Example phone hello:

```json
{"type":"hello","protocol":1,"device":{"id":"11111111-1111-4111-8111-111111111111","name":"Mock Pixel","platform":"android","version":"0.1.0"},"capabilities":["snapshot","diff","events","screenshot","actions","scroll","focus","capture-id","node-package","snapshot-truncated","action-error-code"]}
```

The advertisement binds the sender: the PC sends `scroll`/`focus` only when the phone advertised them, and the phone sends a v1.1 field only when the PC advertised it. Inbound v1.1 actions from an authenticated paired peer are accepted on their own validity.

New actions:

```json
{"type":"action","id":"a1","action":"scroll","ref":"n12","direction":"forward"}
{"type":"action","id":"a2","action":"scroll","x":360,"y":900,"direction":"backward"}
{"type":"action","id":"a3","action":"focus","ref":"n9"}
```

- `scroll`: `direction` is required, one of `forward`, `backward`, `left`, `right`. The target is `ref` xor an (`x`,`y`) anchor, both optional, falling back to the focused scrollable node. No `text`, no `durationMs`.
- `focus`: `ref` is required. No coordinates, `text`, or `durationMs`.

New optional fields:

```json
{"type":"screenshot","seq":9,"timestamp":1760000000300,"format":"jpeg","width":720,"height":1600,"data":"...","captureId":"capture-1"}
{"type":"snapshot","seq":10,"timestamp":1760000000400,"package":"com.example.app","screen":{"width":720,"height":1600},"truncated":true,"nodes":[{"ref":"n2","role":"button","bounds":[48,1900,672,2010],"package":"com.example.app"}]}
{"type":"action.result","id":"a1","ok":false,"error":"ref n12 is stale","code":"stale_ref","elapsedMs":12}
```

- `screenshot.captureId` echoes `capture.id` for a capture answer; streamed frames omit it. The PC prefers the frame whose id matches an in-flight capture, rejects a `captureId` that matches none as a protocol error, and falls back to FIFO when the field is absent.
- `snapshot.truncated: true` means the phone node cap dropped nodes. Node `package` (1-256 chars) is the owning window package.
- `action.result.code` is a closed enum: `stale_ref`, `password_refused`, `secure_window`, `own_app_refused`, `locked`, `busy`, and the generic `failed`. v1.2 adds `app_not_found`, `not_launchable`, `invalid_url`, `no_handler`, `no_ime_target`, `unsupported`, and `foreground_unknown` below. `elapsedMs` is a non-negative integer of phone execution time. An unknown code is treated as `failed`, never thrown.

Strict validation is preserved: when a capability was not advertised by the sender, its fields or actions are unknown keys/values and the receiver closes the connection with `protocol_error`. Size and rate limits are unchanged.

## v1.2 additions (capability gated)

v1.2 is additive: `hello.protocol` stays `1`, every v1 and v1.1 message keeps its shape,
and a peer that does not advertise a v1.2 capability behaves exactly as before. The phone
advertises the new actions it accepts in `hello.capabilities`; the PC must not send them
otherwise. The phone sends new `action.result.code` values only when the PC advertised
`action-error-code`.

| Capability | Advertised by | Enables |
| --- | --- | --- |
| `launch-app` | phone | PC may send `action` with `action:"launchApp"`. |
| `open-url` | phone | PC may send `action` with `action:"openUrl"`. |
| `notification-shade` | phone | PC may send `action` with `action:"notificationShade"`. `open` works on all supported API levels; `dismiss` is supported on API 31 and later. |
| `ime-action` | phone | PC may send `action` with `action:"imeAction"`. Advertised only on API 30 and later. |

New actions:

```json
{"type":"action","id":"a4","action":"launchApp","package":"com.android.settings"}
{"type":"action","id":"a5","action":"openUrl","url":"https://example.com/path?q=1"}
{"type":"action","id":"a6","action":"notificationShade","mode":"open"}
{"type":"action","id":"a7","action":"notificationShade","mode":"dismiss"}
{"type":"action","id":"a8","action":"imeAction"}
```

- `launchApp`: `package` is required, 1 to 255 chars, matching
  `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`. No `ref`, `x`, `y`, `text`,
  `durationMs`, or `direction`. The package must resolve to a `MAIN`/`LAUNCHER`
  activity. The own package is refused with `own_app_refused`. When the foreground
  window cannot be determined, the phone waits up to 2 seconds for a focused window:
  the own package then fails `own_app_refused`, another package proceeds with the
  launch, and a foreground still unknown after 2 seconds fails `foreground_unknown`
  without launching (the `error` message says the foreground window could not be
  determined; it does not claim Clopsie is in the foreground). No component, extras,
  flags, or data are accepted.
- `openUrl`: `url` is required, 1 to 2048 chars, an absolute `http` or `https` URL with a
  non-empty host, no userinfo, and no control characters, whitespace, or backslash. No
  `package`, `ref`, coordinates, `text`, `durationMs`, or `direction`. Every other scheme
  is refused. The resolved handler must not be the own package (`own_app_refused`).
- `notificationShade`: `mode` is required, `open` or `dismiss`. No other fields. `open`
  uses `GLOBAL_ACTION_NOTIFICATIONS`; `dismiss` uses
  `GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE` and fails `unsupported` below API 31. The
  action does not read, expand, or dismiss an individual notification, and does not tap a
  notification action.
- `imeAction`: no fields. Sends the focused editable node's configured IME action with
  `ACTION_IME_ENTER` (API 30+). It does not choose search, done, or next, does not type,
  and does not read the field. No focused editable node fails `no_ime_target`.

Every new action runs through the existing serialized action queue and returns exactly
one `action.result`. The existing `locked` and `own_app_refused` checks apply to all
four. `launchApp` alone waits up to 2 seconds for a focused window when the foreground
is unknown and fails `foreground_unknown` if it stays unknown; `openUrl`,
`notificationShade`, and `imeAction` keep the immediate fail-closed `own_app_refused`
refusal on an unknown foreground. `elapsedMs` is the phone execution time, as in v1.1.

New `action.result.code` values, added to the closed set:
`app_not_found`, `not_launchable`, `invalid_url`, `no_handler`, `no_ime_target`,
`unsupported`, `foreground_unknown`. `error` remains human-readable. An older PC
normalizes an unknown code to `failed`, as before.

Validation stays strict. An action the phone did not advertise, an unknown field for the
action, a wrong field type or length, a package or URL outside the policy rules, or a
`mode` outside `open|dismiss` is a fatal `protocol_error` on the phone and is rejected by
the PC before sending. `invalid_url` remains an execution-time defense-in-depth result
for a value that passed validation but the platform URI parser rejects. Capability
negotiation, framing, size limits, and rate limits are unchanged.

## MCP tools (PC server)

The bridge MCP server exposes one of two profiles selected by `CLOPSIE_BRIDGE_PROFILE`: `weak` (default when unset or empty) or `full`; any other non-empty value fails startup. The `weak` profile exposes exactly 9 `phone_*` tools; raw bridge tools, `bridge_kill_switch`, all `eye_*` tools (`eye_ask` and `eye_video` included), and the separate `vision_*` server are not exposed. The `full` profile keeps all 24 tools in this contract: 14 bridge tools (`bridge_devices`, `bridge_connect`, `screen_snapshot`, `wait_for_change`, `tap`, `long_press`, `swipe`, `type_text`, `press_key`, `screenshot`, `events_since`, `bridge_status`, `bridge_disconnect`, `bridge_kill_switch`), 9 Eye tools, and the shared `phone_run` script tool. The vision server stays a separate opt-in MCP server in both profiles.

| Weak tool | Parameters | Wraps / result |
| --- | --- | --- |
| `phone_devices` | none | `bridge_devices` listing. |
| `phone_connect` | `device?`, `transport?` (`auto`/`adb`/`lan`), `maxFps?` (1-60) | `bridge_connect` then `eye_start`; all-or-nothing, disconnects on `eye_start` failure. |
| `phone_observe` | `device?`, `sinceRevision?` (>=0), `timeoutMs?` (0-60000, default 15000) | With neither cursor nor timeout: `eye_state` wrapped with the same top-level keys as the watch shape (`device, state, changed:false, timedOut:false, diff:null, sinceRevision:null, sinceSeq:null, revision, seq, timestamp`). Otherwise `eye_watch` with the supplied cursor and timeout. |
| `phone_act` | `device?`, all 13 `eye_act` actions and fields below | `eye_act`; checks the connected phone's advertised capability before sending a v1.2 action and returns PC error `unsupported` without sending. |
| `phone_run` | `script` (required inline YAML, <= 32 KiB, <= 50 steps), `device?`, `dryRun?`, `stopOnFailure?` (default true), `maxSteps?` (1-50) | Runs the bounded Maestro-like YAML subset with five command families (`open`, `tap`, `type`, `wait`, `expect`) over `eye_state`/`eye_watch`/`eye_act`, checks state between steps, and stops at the first failure by default. PC-side only: no wire message changes; every step still passes the existing validation, capability gate, kill switch, sensitive-package guard, rate limit, and audit log. |
| `phone_screenshot` | `device?` | One fresh JPEG image block plus metadata. |
| `phone_clip` | `device?`, `seconds?` (1-10, default 10), `maxKeyframes?` (1-4, default 4) | `eye_clip` with frames; no video/FFmpeg. |
| `phone_status` | `device?` | `bridge_status` plus `eye_status` as one line and `{bridge, eye}`; an Eye status error is reported inline. |
| `phone_disconnect` | `device?` | `eye_stop` ignoring `eye_not_started`, then `bridge_disconnect`; other Eye teardown errors are reported inline. |

Weak-profile notes: `bridge_kill_switch` is hidden from the weak model surface and is an operator control (full profile, CLI, or API); switch state is still reported in `phone_status.bridge.killSwitch`. Weak hints and text do not reference hidden full-profile tool names.

`phone_run` is available in both profiles. Its accepted YAML subset, aliases, limits, output shape, and error semantics are documented in `packages/agent-bridge/README.md`.

Each tool returns compact text plus structured content. Errors are actionable: not paired, unreachable, permission denied, stale ref, timeout.

PC-local safety controls add no wire messages or fields. `bridge_kill_switch` (`action`: `engage` by default or `release`, optional `reason`) engages an in-memory kill switch that blocks actions and new control connections and disconnects active sessions until released. Every PC-sent action (`tap`, `long_press`, `swipe`, `type_text`, `press_key`, and `eye_act`) passes one choke point before queuing: kill switch, sensitive-package guard (default package manager, permission controller, and Settings; applies to the current snapshot package, the target node package, and the `launchApp` target package; `back`, `home`, and `recents` stay allowed), per-device token-bucket rate limit (default 10/s, burst 20), then a local append-only JSONL audit log with `sent` and `result` entries. The audit never records typed text, passwords, screenshot bytes, or URL paths/queries/fragments: `type` actions record only `textBytes`, `openUrl` records only the origin, `launchApp` records the package, and `notificationShade` records the mode. PC-local error codes are `kill_switch`, `rate_limited`, `package_denied`, and `unsupported` (returned by `phone_act` or full `eye_act` when the connected phone did not advertise the action's v1.2 capability). An `action_failed` error carries the phone's `action.result.code` in `reason`, with reason-aware hints for the v1.2 codes; `bridge_status` reports `killSwitch`, `rateLimit`, `sensitivePackages`, and `audit`.

## Testing

The PC server must be testable without a phone: a mock bridge over loopback speaks this contract, and unit tests cover framing, snapshot caching, diffs, ref validation, action results, wait timeouts, reconnect, and error mapping. Android Kotlin tests consume the same JSON fixtures.

## Eye v1 (PC-side materialized Eye)

Eye v1 adds an "Eye for an LLM" layer on the PC bridge so an agent can observe and act on a phone in one or two model turns. Eye is built entirely on the existing v1 frames (`snapshot`, `event`, `screenshot`, `capture`, `action`, `action.result`): there are no new wire message types, and the existing framing, TLS 1.3 mutual-certificate pinning, validation, and mock bridge are unchanged. `eye_start` sends a fresh `subscribe { includeScreenshots: true, maxFps, maxEvents }` on the live connection; the phone must accept repeat `subscribe` and answer it with a full snapshot using the next sequence number.

### MCP tools (9 Eye tools; full profile 23 total)

All Eye tools return compact text plus `structuredContent`; failures use `isError: true` with `{ error: { code, message, hint, reason?, details? } }`.

| Tool | Parameters | Result and meaning |
| --- | --- | --- |
| `eye_state` | `device?` | Current materialized state: `seq`, `timestamp`, `revision`, `materializedAt`, `app{package,title}`, `screen{width,height}`, `focused` (stable-ref node or `null`), `visibleText[]`, `interactive[]` with stable `ref`, current `phoneRef`, `role`, `label?`, `text?`, `bounds`, `flags`, `parentRef?`, `ocrText[]`, `ocrRegions[]`, `frame?`, `nodeCount`, `truncated`. Requires the Eye daemon started with `eye_start`. |
| `eye_watch` | `device?`, `sinceSeq?`, `sinceRevision?`, `timeoutMs?` (0-60000, default 15000) | Event-driven bounded wait. With `sinceRevision`, returns immediately when `revision > sinceRevision`; with `sinceSeq`, returns when the phone sequence advances past `sinceSeq` or a new revision arrives; with neither, waits for the next change. Returns `{changed, timedOut, sinceSeq, sinceRevision, seq, revision, timestamp, state, diff}` where `diff` is the latest state diff or `null` on timeout. `sinceSeq` and `sinceRevision` are mutually exclusive. |
| `eye_act` | `device?`, `action` (`tap`/`longPress`/`swipe`/`type`/`scroll`/`focus`/`back`/`home`/`recents`/`launchApp`/`openUrl`/`notificationShade`/`imeAction`), `ref?` or `x`,`y`, swipe `x1`,`y1`,`x2`,`y2`, `text?`, `durationMs?`, `direction?`, `package?`, `url?`, `mode?`, `settleTimeoutMs?` (50-10000, default 1000) | Resolves a stable Eye ref (or current wire ref) to the current phone ref, validates target/geometry, performs the serialized action, waits for the UI to settle, and returns `{action, settled, timedOut, changed, baseSeq, baseRevision, seq, revision, elapsedMs, actionElapsedMs, settleMs, quietMs, settleTimeoutMs, diff, state}`. `diff` is the cumulative diff from the state before the action to the settled state. v1.2: `launchApp` requires `package`, `openUrl` requires `url`, `notificationShade` requires `mode` (`open`/`dismiss`), `imeAction` has no per-action fields; all four are capability gated on the phone hello and rejected before send when unadvertised. Timeline and audit summaries for `openUrl` keep only the origin (path/query/fragment redacted); typed text stays redacted. |
| `eye_clip` | `device?`, `seconds?` (1-60, default 10), `maxKeyframes?` (1-16, default 4), `includeFrames?` (default true) | Clip of recent activity for the window `[now-seconds, now]`: `keyframes[]` (sampled distinct consecutive JPEG frames with metadata, OCR text, and base64 JPEG when `includeFrames`), `ocr[]`, `ocrText[]`, `transcript[]`, `timeline[]` (events, actions, state changes, OCR updates, keyframe markers), `framesInWindow`, `totalFramesInRing`, `state`, `truncated`. In MCP, keyframe JPEGs are added as `image` content blocks and `dataBase64` is removed from `structuredContent`. |
| `eye_video` | `device?`, `seconds?` (1-60, default 10), `fps?` (1-10, default 5), `includeData?` (default true) | Exports an MP4 segment of the last `seconds` from the encoded frame ring (`seconds * fps <= 300`) at constant fps, sampling the newest frame at or before each tick. Returns `{path, fileName, bytes, sha256, mimeType:"video/mp4", width, height, durationMs, frames, fps, seconds, framesInWindow, truncated, dataBase64?, dataOmitted?}`. Requires FFmpeg 6+ on `PATH` (or `CLOPSIE_FFMPEG`, or an injected encoder). In MCP, embedded bytes (up to 16 MiB) are returned as a `resource` block with `uri: file://...`, `mimeType: "video/mp4"`, and base64 `blob`; `dataBase64` is omitted from `structuredContent` and `dataEmbedded` is reported. Larger exports return `dataOmitted` and the file path. |
| `eye_ask` | `device?`, `question` (1-2000 chars), `timeoutMs?` (100-30000, default 5000) | Answers a question over the current materialized state using the optional local model provider. Default is the built-in deterministic `local-extractive` provider (no network, no model runtime); an optional OpenAI-compatible provider is restricted to loopback (`localhost`, `127.0.0.1`, or `::1`) and posts to `/chat/completions`. Returns `{question, answer, provider, model, elapsedMs, seq, revision}`. No hosted-service calls. |
| `eye_status` | `device?` | Daemon lifecycle and counters; works while stopped: `{running, device, fingerprint, daemon, activeDaemons}`. Includes event log size/window/eviction, frame ring frames/bytes/window/eviction, OCR provider/cache hits/misses/evictions/pending/dropped, stable ref counts, ask provider/model, and video encoder/output dir. |
| `eye_start` | `device?`, `maxFps?` (1-60) | Starts the Eye daemon for the connected phone: seeds from the bridge cache (latest snapshot, events, screenshot), enables screenshot streaming with repeat `subscribe`, and triggers one seed `capture` if the frame ring is empty. Idempotent while running (`alreadyRunning: true`). Requires `bridge_connect` first. Returns `{running, alreadyRunning, device, fingerprint, subscription, state, daemon}`. |
| `eye_stop` | `device?` | Stops the Eye daemon for one or all phones, clears its event log, frame ring, OCR cache, and waiters, and returns `{stopped:[{device, fingerprint, final}], activeDaemons}`. The bridge connection stays open; `eye_start` restarts Eye. |

### Materialized state, stable refs, and diffs

`EyeState.seq` is the latest phone snapshot/event sequence materialized into the state; `EyeState.revision` is a monotonic Eye state revision starting at 1 (incremented on each materialized snapshot change, event, or OCR change; duplicate snapshots that materialize no change keep the revision and do not wake waiters). Missing materialized state returns `no_snapshot`.

Stable refs are `e1`, `e2`, ... assigned monotonically and never reused for a new node while a daemon runs. On a new resolved snapshot for the same package, a node keeps its stable ref by current wire ref when role and stable parent match, otherwise by structural key `(package, stable parent, role, bounds)` preferring equal label/text. A package or screen change starts a new structural namespace. Removed nodes become `stale_ref`. Actions accept a stable ref from `eye_state`/`eye_watch`/`eye_act` (preferred) or a current wire ref, and resolve to the latest wire ref before the existing session validation and action send.

Focused node: the first node with flag `focused` (also `accessibilityFocused`/`inputFocused`) wins; otherwise the latest `focus` event with `detail: { ref }` sets focus (wire or stable ref) and `detail: { ref: null }` clears it. `window` events with `detail: { title | label | name }` or a string update `app.title`. Visible text is the ordered, deduplicated text/label of on-screen nodes not flagged invisible/hidden/offscreen/gone. Interactive nodes are nodes with clickable/long-clickable/editable/focusable/checkable/scrollable/actionable flags (or equivalent roles), in snapshot order.

State output is bounded: at most 300 interactive nodes, 200 visible-text entries / 32 KiB, label 512 chars, text 1024 chars, 100 OCR text entries / 32 KiB; clipping sets `truncated: true`. OCR provider blocks are capped at 64 blocks per region, each 4096 chars.

`EyeStateDiff` fields: `baseSeq`, `seq`, `baseRevision`, `revision`, `timestamp`, `changed`, `appChanged`, `app`, `screenChanged`, `screen`, `focus: {from,to}|null`, `added[]`, `removed[]`, `updated[{ref, phoneRef, changes[], node}]` (changes among `role`, `label`, `text`, `parent`, `bounds`, `flags`), `visibleText: {added[], removed[]}`, `ocrText: {added[], removed[]}`, and `events[]` (phone events since the base revision). `changed` is true when any structural/text/OCR/event difference exists.

### Buffers, backpressure, and OCR cache

- **Five-minute event log:** default window 300,000 ms, max 5,000 entries, synchronous time+count eviction. Stores compact timeline entries (kind `event`/`action`/`state`/`ocr`, summary <= 500 chars, optional event/action/ref); typed text and password-like event detail keys are redacted in summaries.
- **60-second encoded-frame ring:** default window 60,000 ms, max 600 frames and 24 MiB. JPEG frames are added synchronously on screenshot arrival; oldest frames are evicted by age, frame count, and bytes. An oversized frame is dropped without throwing. Frame ingestion never awaits OCR or encoding, so a full ring drops old frames and never blocks the phone read loop.
- **OCR cache by region hash:** region key is `SHA-256("clopsie-eye-ocr-v1\0" + width + "x" + height + "\0" + bounds + "\0" + regionBytes)`. Successful results (including empty results) are stored in an LRU (default 256 entries, max 4096); concurrent requests for the same region share one provider call. Provider failures are not cached. OCR runs asynchronously over the latest full-frame region with at most one pending latest frame (intermediate frames are dropped for OCR, counted in `ocr.droppedFrames`), and OCR updates advance the Eye revision and appear in `eye_state`, diffs, and `eye_clip`. Default OCR provider name is `none` (not configured); an OCR provider is injected locally via Eye options.

### `eye_watch` and `eye_act` settle semantics

Waiters are event-driven timers resolved by state revision notifications; no device polling.

For `eye_act`: the base state, `baseRevision`, and `baseSeq` are captured before the action is executed. The action is sent through the existing serialized session action queue and must succeed (`action.result ok`); action failures reject with `action_failed` and skip settling. After `action.result`, Eye waits up to `settleTimeoutMs` for a meaningful materialized change with `revision > baseRevision`. Once observed, it waits for a quiet period `quietMs` (default 100 ms, bounded 5-500 ms; configurable on the daemon) with no further meaningful revision, using the same overall deadline. `settled: true` means a change was observed and the quiet period completed (`timedOut: false`, `changed: true`, `diff` cumulative from base to final, `state` final). If no change occurs before the deadline, `settled: false`, `timedOut: true`, `changed: false`, `diff: null`. If changes are still arriving at the deadline, `settled: false`, `timedOut: true`, `changed: true`, with the partial cumulative `diff`. Action timeline entries record success/failure summaries; typed text content is never recorded (only byte count and `text redacted`).

For `eye_watch`, wait conditions are evaluated immediately before waiting and on every revision notification; a timeout returns `changed: false`, `timedOut: true`, `diff: null`, current `state`, and the latest `seq`/`revision`. Stopping the daemon or closing the session rejects pending watches and settles with `eye_not_started` or `connection_closed`.

### Clip, video, and local ask details

- **Clip:** selects distinct consecutive frame hashes in the window, keeps the newest frame per run, evenly samples down to `maxKeyframes` (first and last included), and caps embedded keyframe bytes at 4 MiB. Merged timeline entries are sorted by PC receive time, capped at 200 (latest kept), with `truncated` reporting timeline/keyframe/OCR truncation. Transcript lines are `[+offset] kind: summary`. `state` is the current materialized state.
- **Video:** samples `seconds * fps` ticks using the newest frame at or before each tick (earliest frame before the first arrival). The default FFmpeg encoder writes frames to a private temp dir (`mkdtemp`), runs `ffmpeg` without a shell with libx264 (falling back to mpeg4), enforces a 20 s timeout, and deletes temp files. Exports are written only to the configured output directory (`CLOPSIE_EYE_OUTPUT_DIR` or OS temp `clopsie-eye-exports`), with generated names `eye-<sanitized-device>-<timestamp>-<random>.mp4`; generated paths are verified to stay inside that directory. Output is validated for non-empty size <= 32 MiB and an `ftyp` box; mode 0600 is applied where supported; old generated exports are pruned to the newest 8. No phone-supplied path or device string is used as a path.
- **Ask:** the built-in provider is deterministic and local; the optional OpenAI-compatible provider validates loopback URL and model name, sends a compact bounded state summary (<= 12,000 chars) and question, limits responses to 512 KiB, never logs API keys, and maps errors to `model_unavailable` or `timeout`. Questions are trimmed and capped at 2000 chars; answers at 4000 chars.

### Lifecycle and errors

`bridge_connect` must precede `eye_start`; `eye_start` is idempotent while the daemon is running for the same session. `eye_stop`, `bridge_disconnect`, reconnect, session drop, and bridge close stop the daemon, clear buffers, and reject pending waiters. New actionable error codes: `eye_not_started` (call bridge_connect/eye_start), `no_frames` (stream screenshots or widen the window), `video_unavailable` (FFmpeg 6+ or injected encoder), `model_unavailable` (configured local ask provider).

Security limits: no new third-party npm dependencies; no telemetry/ads/hosted calls; frames are untrusted bounded JPEGs (existing 1 MiB validation plus ring byte cap); OCR/ask providers are local seams with bounded outputs; typed action text and secret-looking event keys are redacted from timelines; video output paths are generated inside a fixed directory; FFmpeg is spawned without a shell with bounded timeout/input/output; no phone-supplied paths or commands are executed.

### Performance targets and measurement

Targets with the loopback mock bridge: local materialized query under 10 ms; action round trip 100-300 ms on loopback (default 100 ms settle quiet window); one to two model turns per instruction (turn 1 `eye_state`, turn 2 `eye_act` returning settled diff/state; a direct `eye_act` with a known stable ref is one turn). `test/eye-perf.test.ts` measures 25 warmups + 250 synchronous `eye_state` calls, 5 warmups + 50 local extractive `eye_ask` calls, 8 `eye_act` taps against a mock that pushes a diff on tap, and a scripted "change Save to Done" policy counting Eye tool calls, and prints a `EYE_PERF {...}` JSON line in CI.

Loopback CI run `50458662920` (GitHub Actions `ubuntu-latest`, Node v24.24.0, mock TLS 1.3): `eye_state` avg 0.003 ms / p95 0.004 ms; local extractive `eye_ask` avg 0.011 ms / p95 0.028 ms; `eye_act` avg 106.27 ms / p95 143.56 ms over 8 taps with the default 100 ms quiet window; scripted instruction 2 turns (discover + act) and 1 turn with a known stable ref. These figures are mock-derived and measure the configured quiet window and loopback mocks, not an Android device. There is no on-device latency or fps evidence yet; device measurements belong to issues #58 and #68.

### Android accessibility service additions for Eye v1

1. Accept repeat `subscribe` messages on an active connection, apply `includeScreenshots`/`maxFps`/`maxEvents`, and answer with a full snapshot using the next sequence number.
2. Stream JPEG screenshots when `includeScreenshots` is true (on change, at most `maxFps`) and answer `capture`; this feeds the PC 60-second frame ring, OCR, clips, and video export.
3. Keep emitting coalesced snapshots/diffs and events per v1 with accurate roles, flags (`clickable`, `editable`, `focusable`, `scrollable`, `checkable`, `enabled`, `focused`, hidden/offscreen flags), screen-pixel bounds, valid parent refs, labels/text, and monotonic sequences. Eye stable refs do not require wire refs to survive full snapshots, but diffs with stable wire refs are cheapest.
4. Emit `focus` events with `detail: { ref: "<wire-ref>" }` or `{ ref: null }` on focus/blur, and `window` events with `detail: { title }` on title changes. Emit `content`/`text`/`scroll` events with compact detail.
5. Keep security rules: no new wire message types are required; phone remains TLS server on port 47924 with mutual certificates and paired-PC fingerprint checks; no paths/commands from the PC besides validated v1 actions.
