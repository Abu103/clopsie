# Clopsie Agent Bridge Android spec (issue #37)

Scope: Android half of the Agent Bridge only (`android/**` implementation, later sessions).
This document changes no code. It is the contract a later Android session builds against
without redesign. The PC side already shipped (`packages/agent-bridge`, issue #8) and the
Eye v1 layer (#25) defines `eye_state`/`eye_act` semantics. The parent session owns
`docs/contracts/agent-bridge-v1.md`, root files, and code outside this file; the v1.1
additions in section 1.3 are proposals for the parent to fold into that contract.

Ground truth read for this spec:

- `docs/contracts/agent-bridge-v1.md`: wire v1 frames, messages, Eye v1 additions
  (repeat `subscribe`, screenshot streaming, focus/window events, no new wire types).
- `packages/agent-bridge/src/protocol.ts`, `validation.ts`, `session.ts`, `state.ts`,
  `mock-bridge.ts`: the exact shapes the phone must emit and accept. Validators reject
  unknown keys, so every field below is checked against those allow-lists.
- `packages/agent-bridge/src/eye-state.ts`, `eye-actions.ts`, `eye-service.ts`: stable
  `e*` refs are PC-side; `eye_act` resolves a stable ref to the current wire ref, then
  the session validates ref and geometry before sending `action`.
- `android/.../interactions/InteractionAccessibilityService.kt`,
  `AccessibilityEventAdapter.kt`, `AccessibilitySignalMapper.kt`,
  `InteractionCaptureRuntime.kt`, `InteractionModels.kt`: the existing accessibility
  service, its capture-only gate (issue #33 fix: the session gate is checked before any
  node metadata is read), and its redaction rules.
- `android/.../link/LinkServer.kt`, `LinkCrypto.kt`, `LinkProtocol.kt`, `LinkRuntime.kt`,
  `LinkService.kt`, `AppGraph.kt`, `settings/SettingsStore.kt`, `ui/SettingsScreen.kt`:
  the TLS identity, paired-peer store, J-frame codec pattern, foreground-service pattern,
  and settings UI this design reuses.
- `android/app/src/main/res/xml/accessibility_service_config.xml` and
  `AndroidManifest.xml`: current service config (`canRetrieveWindowContent="true"`,
  `notificationTimeout="100"`, event types for capture only) and permissions.

Non-goals: no second accessibility service, no MediaProjection screenshots, no clipboard
typing fallback, no new dependencies, no persistence of snapshots/text/screenshots, no
root/Shizuku requirement (the bridge is unprivileged accessibility only), no Windows/iOS
phone side.

## 1. Contract alignment

### 1.1 Wire v1 messages: phone duties

Transport is unchanged: TLS 1.3 mutual certificates with pinned fingerprints, port
`47924`, frames `kind:u8 | length:u32be | payload`, kind `J` (0x4A) only, max JSON
payload 1 MiB. The phone is the TLS server; the PC bridge is the client. Sequence
numbers are per-connection, shared across `snapshot`/`event`/`screenshot`, allocated
at enqueue time in wire order, starting at 1 on each new connection.

| Message | Direction | Phone duty |
|---|---|---|
| `hello` | both | Send phone `hello` right after the TLS pair check passes (mirrors `MockBridge`): `protocol: 1`, `device{id,name,platform:"android",version}`, capabilities (section 1.3). Require the PC `hello` as the first inbound frame; its `device.id` must match the paired peer record for the client fingerprint, else `error device_mismatch` and close (mirrors `LinkServer`). |
| `ping`/`pong` | both | Echo `nonce` in `pong`. Also send `ping` every 30 s once subscribed; close the session if no `pong` within 10 s. The PC handshake itself is one `ping`/`pong` (see `exchangeBridgeHello`). |
| `subscribe` | PC to phone | Validate ranges (fps 1 to 60, events 1 to 5000). Accept repeat `subscribe` on a live connection (`eye_start` depends on it): apply new values, reset diff state, answer with a fresh **full** snapshot using the next sequence number. |
| `snapshot` | phone to PC | Full tree or diff `{baseSeq, removed[]}` plus upserted `nodes[]`, exactly as `state.ts` applies them: diff base must equal the last snapshot `seq` the PC holds. Node shape in section 2.2. |
| `event` | phone to PC | Coalesced `window`, `focus`, `text`, `scroll` events only (section 2.5). No raw event text arrays are forwarded. |
| `screenshot` | phone to PC | JPEG base64, `width`/`height` of the encoded image. Sent on change when subscribed at the effective fps (section 4), or in answer to `capture`. |
| `capture` | PC to phone | Answer with exactly one `screenshot` (rate-limited, section 5). |
| `action` | PC to phone | Execute one validated action serially, then reply `action.result` with the same `id`. Section 2.4. |
| `action.result` | phone to PC | `ok:true`, or `ok:false` with `error` plus v1.1 `code`/`elapsedMs` (section 1.3). |
| `error` | both | Recoverable errors (`unpaired`, `permission_denied`, `busy`, `secure_window`, `unavailable`). Framing or validation violations are fatal: send `error protocol_error` if the socket still works, then close. The PC treats invalid frames from the phone the same way. |

### 1.2 MCP tools: phone side versus PC only

All 22 tools stay on the PC MCP server. The phone never sees tool names; it sees wire
messages. The mapping below is the full extent of phone work per tool.

Bridge tools (13): `bridge_devices`, `bridge_status`, `bridge_disconnect` are PC-only
(discovery, lifecycle, counters). `bridge_connect` needs phone `hello` plus the first
full snapshot after `subscribe`. `screen_snapshot` and `wait_for_change` need phone
`snapshots`/`events` only. `tap`, `long_press`, `swipe`, `type_text`, `press_key` map
one-to-one to wire `action` values `tap`, `longPress`, `swipe`, `type`, `back`, `home`,
`recents`. `screenshot` needs phone `capture` handling. `events_since` is PC cache only.

Eye tools (9): `eye_state`, `eye_watch`, `eye_act` need phone snapshots, events, and
actions (stable `e*` refs are resolved to wire refs on the PC before sending, so the
phone only ever receives current wire refs). `eye_clip` and `eye_video` need phone
screenshot streaming plus `capture`. `eye_start` needs repeat-`subscribe` acceptance
plus streaming. `eye_stop` is PC-only (the bridge connection stays open). `eye_status`
is PC-only. `eye_ask` is PC-only (local provider over materialized state; no phone
involvement beyond snapshots).

Stays PC-only, nothing to build on Android: Eye materializer and stable-ref allocation,
Eye diffs/settle waits, the 5-minute event log, the 60-second frame ring, OCR cache and
providers, `eye_ask` providers, FFmpeg video export, transport scoring and ADB forward
management, both endpoint probes (the phone only has to tolerate them, section 3).

### 1.3 Proposed v1.1 additions (exact fields, parent owns the contract edit)

v1.1 is additive and backward compatible: `hello.protocol` stays `1` (the PC validator
rejects any other value), and new capabilities are advertised in `hello.capabilities`.
The PC must not send `scroll`/`focus` actions unless the phone advertised them, and the
phone must not send v1.1 fields unless the PC advertised receiving them (section 5).
Base v1 capabilities remain `snapshot`, `diff`, `events`, `screenshot`, `actions`.

New actions (phone must implement; PC `eye_act` gains them in roadmap phase 3):

```json
{"type":"action","id":"a1","action":"scroll","ref":"n12","direction":"forward"}
{"type":"action","id":"a2","action":"scroll","x":360,"y":900,"direction":"backward"}
{"type":"action","id":"a3","action":"focus","ref":"n9"}
```

- `scroll`: `direction` required, one of `forward`, `backward`, `left`, `right`.
  Target is `ref` xor (`x`,`y`) anchor, both optional (falls back to the focused
  scrollable node). No `text`, no `durationMs`.
- `focus`: `ref` required. No coordinates, `text`, or `durationMs`.

New optional fields:

```json
{"type":"screenshot","seq":9,"timestamp":1760000000300,"format":"jpeg","width":720,"height":1600,"data":"...","captureId":"capture-1"}
{"type":"snapshot","seq":10,"timestamp":1760000000400,"package":"com.example.app","screen":{"width":720,"height":1600},"truncated":true,"nodes":[...]}
{"type":"action.result","id":"a1","ok":false,"error":"ref n12 is stale","code":"stale_ref","elapsedMs":12}
```

- `screenshot.captureId`: echoes the `capture.id` this frame answers. Streamed frames
  omit it. Today the PC resolves `capture` FIFO, so a streamed frame can satisfy a
  pending capture; with this field the PC prefers the matching frame and falls back to
  FIFO when absent.
- `snapshot.truncated`: `true` when the phone cap (section 2.2) dropped nodes. The PC
  Eye `truncated` flag covers its own clipping; this field reports phone-side loss.
- Node `package` (optional, max 256 chars): the window package owning the node. Needed
  because one snapshot can merge an app window with a same-screen dialog window.
- `action.result.code` (optional string) and `elapsedMs` (optional non-negative int):
  machine-readable failure reason from this closed set: `stale_ref`, `not_actionable`,
  `password_refused`, `secure_window`, `own_app_refused`, `locked`, `out_of_bounds`,
  `unsupported`, `permission_denied`, `busy`, `timeout`. `error` stays human-readable.
- New capability strings, advertised only when implemented: `scroll`, `focus`,
  `capture-id`, `node-package`, `snapshot-truncated`, `action-error-code`.

PC-side changes these require (parent-owned, listed so the Android phases can depend on
them): `protocol.ts` action names and types; `validation.ts` allow-lists for `scroll`/
`focus` actions, `screenshot.captureId`, `snapshot.truncated`, node `package`,
`action.result.code`/`elapsedMs`; `state.ts` `cloneNode` must preserve `package`;
`session.ts` capture matching prefers `captureId`; `eye-actions.ts` parses `scroll`/
`focus` for `eye_act`.

Considered and rejected: a `subscribe.screenshotMaxWidth` field (the phone adapts JPEG
quality/size itself, section 4), a protocol bump to 2 (breaks the PC hello check for no
gain), per-node `className`/`viewId` on the wire (only the derived `role` crosses).

## 2. AccessibilityService design

### 2.1 Reuse the existing service, extend its config

Extend `InteractionAccessibilityService`. Do not add a second accessibility service:
the user would have to enable two entries, and window/content access would be
duplicated. The service gains a second consumer (the bridge runtime, section 3)
alongside the existing recording-capture consumer. Fan-out rule, preserving the
issue #33 invariant: `onAccessibilityEvent` first checks cheap volatile flags
(bridge consumer enabled? active capture session with `accessibilityActive`?). If
neither consumer is active it returns before touching `event.source` or any window.
Each consumer then reads what it needs; the capture path (`AccessibilityEventAdapter`)
stays byte-for-byte behaviourally identical.

Config changes in `res/xml/accessibility_service_config.xml`:

- Add event types `typeWindowContentChanged|typeWindowsChanged` (snapshot dirtiness
  and dialog/pop-up tracking). Keep the existing capture types so recording capture is
  unchanged: final list is
  `typeViewClicked|typeViewLongClicked|typeViewScrolled|typeViewTextChanged|typeWindowStateChanged|typeViewFocused|typeWindowContentChanged|typeWindowsChanged|typeTouchInteractionStart|typeTouchInteractionEnd`.
- Add `android:canPerformGestures="true"` (required for `dispatchGesture`).
- Keep `notificationTimeout="100"`: it already matches the 100 ms coalescing window.
- `canRetrieveWindowContent` is already `true`. If `windows` comes back empty for
  non-system windows on the proof device, add `flagRetrieveInteractiveWindows` to
  `accessibilityFlags` and re-verify (section 10).

`onInterrupt()` must mark the bridge consumer degraded (no snapshot builds, actions
fail with `permission_denied` until `onServiceConnected` runs again), never crash.

### 2.2 Snapshot format

One snapshot is one merged tree for the visible screen:

1. Enumerate `windows`. Include `TYPE_APPLICATION` windows (including popup/menu
   surfaces the platform reports as application windows) owned by the same package as
   the primary application window. Exclude input-method (keyboard),
   system, and accessibility-overlay windows, and any window whose package is
   `org.clopsie.app` (own-app exclusion, section 5).
2. Primary window: the focused application window, else the active one, else
   `rootInActiveWindow`. `snapshot.package` is the primary window root package.
   If the primary window is the Clopsie app itself, or the keyguard is locked and
   secure, emit a synthetic root only (section 5).
3. If exactly one window is included, its root is the tree root with `role:"window"`.
   If more than one is included, synthesize root `role:"window"` (bounds = screen,
   flags `["enabled"]`) and attach each window root as a child in window order.
4. Traverse depth-first pre-order (parents before children, Eye order is preserved).
   Depth cap 64. Copy primitive fields per node, then `recycle()` in a `finally`
   (matching the existing adapter pattern); never retain an
   `AccessibilityNodeInfo` across events or threads.
5. Node cap: 2000 phone-side (PC allows 10000; 2000 is the A03 performance budget,
   section 4). Truncation is prefix-closed: when the cap is hit, drop whole remaining
   subtrees, never emit a node whose `parent` was dropped, and set
   `snapshot.truncated:true` (v1.1).
6. Serialization guard: if the encoded snapshot would exceed the 1 MiB frame limit,
   rebuild once without `text` fields; if still too big, truncate subtrees until it
   fits. A snapshot that still does not fit is skipped and replaced by the next build.

Node field mapping (wire shape is frozen by the PC validator):

| Wire field | Source |
|---|---|
| `ref` | Wire ref allocator, section 2.3. Pattern `n<counter>`, never reused per connection. |
| `role` | `window` for roots. Otherwise simple class name with first letter lowercased (`RecyclerView` to `recyclerview`), with fixed exceptions: `Button`/`ImageButton` to `button`, `EditText`/`AutoCompleteTextView` to `edit`, `TextView` to `text`, `ImageView` to `image`, checkable compounds (`CheckBox`, `Switch`, `RadioButton`, `ToggleButton`) to `checkbox`. |
| `label` | `contentDescription`, else `hintText` (editable), else node `text` for non-editable nodes. Sanitized (whitespace/control collapse, same helper rules as `AccessibilityEventMapper.sanitizeLabel`), capped at 512 chars phone-side (PC Eye cap; wire allows 4096). Omitted for password nodes; for editable nodes the current field value is never used (section 5). |
| `text` | Node `text` for non-editable, non-password nodes only, sanitized, capped at 1024 chars. Omitted for editable nodes (the value being typed never leaves the phone as node text) and password nodes. |
| `bounds` | `getBoundsInScreen` as `[left, top, right, bottom]` ints, unclamped (off-screen nodes keep real bounds; PC visibility rules hide them). |
| `parent` | Wire ref of the traversal parent; absent for the root. |
| `flags` | Exact strings: `clickable`, `long-clickable`, `editable`, `focusable`, `scrollable`, `checkable`, `checked` (only when checkable and checked), `enabled`, `focused` (`isFocused`), `accessibilityFocused`, `selected`, `password`, `invisible` when not visible-to-user. No other strings. PC Eye interactive detection needs the first group; its hidden detection needs `invisible`. |
| `package` (v1.1) | Owning window package. |

`screen` is `{width, height}` from the existing `AndroidScreenMetrics.read` (real
display metrics, so bounds and screen share one coordinate space after rotation).

Diff emission: compare against the last snapshot **enqueued** on this connection
(section 3). Emit a diff `{baseSeq, removed[], nodes: upserts[]}` when the package and
screen are unchanged, the base is the immediately preceding snapshot `seq`, upserts are
at most 50 percent of the new tree node count, and the payload stays under 256 KiB.
Otherwise emit a
full snapshot. Removed refs are sorted by numeric suffix. If the new tree is identical
(role/label/text/bounds/flags/parent/package per ref), emit nothing: no seq spent, no
Eye revision wake. This identical-tree skip is also the main CPU saver on idle screens.

### 2.3 Wire refs and stability

Wire refs (`n1`, `n2`, ...) are connection-scoped and never reused after removal, so a
PC diff upsert can never resurrect a dead ref onto a different node. The allocator
keeps the previous emitted tree (wire copies only, no live nodes) and matches each new
traversal against it, mirroring the PC `EyeMaterializer` rules so behaviour is
predictable on both sides:

1. Same-path match: same child-index path from the root (per merged window), same
   `role`, same package namespace. Inherits the previous ref.
2. Structural match: same key `(package, matched parent ref, role, bounds)`, preferring
   equal `label`/`text`. Inherits the previous ref.
3. Otherwise allocate the next counter value.

Matching only happens within the same `snapshot.package` namespace; a package or
screen-size change forces a full snapshot (refs may still be inherited by rule 1 when
the path and role match, which is harmless because the PC treats a full snapshot as a
new tree).

The phone also keeps a ref index for the last emitted tree:
`ref -> {role, package, bounds, flags, label?, path, snapshotSeq}`. This index is the
only thing action resolution trusts (next section). It is bounded by the 2000-node cap.

### 2.4 Actions: resolution, staleness, execution

All actions run serially on one bridge action thread. The read loop only enqueues.
Every action ends with exactly one `action.result` for its `id`.

Resolution steps for any action carrying `ref`:

1. Look the ref up in the last emitted tree index. Absent: fail `stale_ref`
   ("ref not in latest snapshot seq N; refresh with eye_state").
2. Re-traverse the current windows (bounded by the node cap and a 250 ms budget; on
   timeout fail `timeout`) and run the same matcher as section 2.3. If the stored
   node gets no live match, fail
   `stale_ref`. The phone never searches by label text as a fallback: a wrong tap is
   worse than a stale-ref error, and the PC already does stable matching before sending.
3. Verify the live match: package unchanged (when both sides carry `package`);
   `role` unchanged; for tap/long-press/scroll/focus the bounds have positive area and
   the centre is inside the screen, or the node itself is actionable (below). Small
   moves and label/text changes are fine when the path+role match held (a button
   renamed Save to Done is still that button): the tap lands on the live centre, which
   is the point of re-resolving. A package change since the snapshot the PC validated
   against means `stale_ref`.
4. Protection checks (section 5): password target, own-app foreground, locked keyguard.
   Fail with the matching v1.1 `code`.

Execution per action (`durationMs` wire range 1 to 60000; phone rejects over 10000
with `not_actionable` rather than clamping silently):

| Action | Execution |
|---|---|
| `tap` | `ACTION_CLICK` when the live node is clickable; else `dispatchGesture` tap (100 ms stroke) at the live bounds centre. Prefer the node action: it is faster and does not depend on gesture injection. |
| `longPress` | `ACTION_LONG_CLICK` when available; else gesture stroke of `durationMs` (default 500) at the centre. Gesture completion callback is awaited (timeout 2000 ms past the stroke duration); `onCancelled` fails as `not_actionable`. |
| `swipe` | `dispatchGesture` one stroke from `(x[0],y[0])` to `(x[1],y[1])`, `durationMs` default 300. Coordinates re-validated inside the current screen on the phone, not only on the PC. |
| `type` | With `ref`: focus that node (`ACTION_FOCUS`), then `ACTION_SET_TEXT` (replace semantics; agents wanting append send the full new text). Without `ref`: the currently focused editable node. Refused when the target `isPassword` (`password_refused`), when the target is not editable (`not_actionable`), or when no editable target exists. Text max 16 KiB UTF-8 (wire limit, re-checked phone-side in bytes). |
| `scroll` (v1.1) | Resolve target node (by `ref`; else deepest node containing the anchor point; else focused node), walk up ancestors to the first node advertising `ACTION_SCROLL_FORWARD/BACKWARD/LEFT/RIGHT` matching `direction`, perform it. No scrollable ancestor: fail `not_actionable` (no swipe fallback, deterministic). |
| `focus` (v1.1) | `ACTION_FOCUS` on the resolved node; fail `not_actionable` when the action is not offered. |
| `back`/`home`/`recents` | `performGlobalAction(GLOBAL_ACTION_BACK/HOME/RECENTS)`. |

After a successful action, enqueue `action.result` first, then mark the snapshot dirty
with an immediate (non-coalesced) rebuild flag, so `eye_act` settle sees the change as
early as the tree allows. Action failures never trigger a rebuild.

Coordinate-only `tap`/`longPress`/`swipe` need no ref resolution, but still pass the
locked/own-app protection checks and the inside-screen re-validation.

### 2.5 Events

Derived from coalesced snapshots wherever possible, so an event never references a ref
the PC has not seen yet (snapshot-then-event ordering, seq allocated in that order):

- `window`: from `TYPE_WINDOW_STATE_CHANGED` and from snapshot package/title changes.
  `detail: {title}` with the sanitized window label (max 256 chars, same source rules
  as the capture adapter: event text, else content description, else class name).
  A package change always forces a full snapshot and a `window` event.
- `focus`: emitted after a snapshot when the focused wire ref changed versus the last
  emitted snapshot. `detail: {ref}` with the new focused wire ref, or `{ref: null}`
  when the new tree has no focused node and the old one did. (The PC accepts wire or
  stable refs here; wire is what the phone has.)
- `scroll`: from `TYPE_VIEW_SCROLLED`, throttled to at most 10 per second (latest
  wins). `detail: {dx, dy}` using the sanitized scroll deltas (sentinel `-1,-1` becomes
  0, existing rule). `ref` is included only when the event source shallow-matches a
  node in the last tree by bounds and class; otherwise omitted. Never blocks dirtiness.
- `text`: from `TYPE_VIEW_TEXT_CHANGED`, `detail: {changed: true}` only, at most 10
  per second, suppressed entirely for password sources. The typed content is never
  included (this is stricter than the recording sidecar, which at least stores
  `[redacted]`; on the wire there is nothing to redact because nothing is sent).
- Content/click/long-click/touch events emit **no** wire event. They only mark the
  snapshot dirty. The PC Eye revision advances on the resulting snapshot diff, which is
  what `eye_watch`/`eye_act` wait on.

## 3. Runtime, lifecycle, threading, backpressure

### 3.1 Foreground service owns the listener; accessibility service is only a sensor

Decision: a new foreground service, `AgentBridgeService` (type `dataSync`, same
permission already declared for `LinkService`), owns the TLS listener on 47924 and the
protocol sessions. The accessibility service stays a pure event/window/action sensor
registered into the bridge runtime on `onServiceConnected` and cleared on unbind.

| Option | Verdict |
|---|---|
| Listener inside the accessibility service | Rejected: no persistent notification or Stop control, lifecycle tied to the accessibility toggle, snapshot/gesture work would sit on binder callback threads. |
| Piggyback on `LinkService` | Rejected for now: `LinkService`/`LinkRuntime` is a hot path (issue #33 hardened it); starting one listener must not start the other. Revisit only if two FGS notifications prove confusing in use. |
| Separate `AgentBridgeService` mirroring the `LinkService` pattern (notification with Stop action, `START_NOT_STICKY`, no silent resume after OS kill or the Android 15+ ~6 h `dataSync` limit) | **Chosen.** |

Start conditions, all required: Settings `agentBridgeEnabled` on (new setting,
section 6) **and** the accessibility service enabled at start time. Starting the FGS
never enables accessibility by itself, and enabling accessibility never starts the
listener by itself. Revocation is immediate: turning the setting off, disabling the
accessibility service, or `onInterrupt` stops streaming and actions; an active session
receives `error permission_denied` and is closed. `LinkRuntime.forgetPeer` must also
close bridge sessions for that fingerprint (one new call site, section 8).

One subscribed session at a time, but up to 4 simultaneous TLS sockets (bound at accept
time, per-source 2, in the `LinkServer` admission style with bridge-sized numbers).
This tolerance matters:
the PC connect flow opens the ADB candidate, keeps it live, then probes LAN, and only
then picks one and subscribes (`bridge.ts`). A second `subscribe` while one session is
subscribed is rejected with `error busy` and that socket closed; the first subscribed
session wins. Unsubscribed probe sockets that send nothing within the 10 s handshake
read timeout are dropped.

### 3.2 Threading

- Accessibility callback thread: primitives-only fan-out (section 2.1). No window
  traversal, no socket I/O, no JSON.
- Accept thread (daemon, `clopsie-bridge-accept`): TLS accept + pair check only.
- Per-connection read thread: frame decode, strict validation, enqueue actions and
  control replies. Cap frame length before reading the body (1 MiB), fatal UTF-8.
- Per-connection sender thread: the single writer. Owns the FIFO outbound queue
  (capacity 64 messages) and seq allocation at enqueue time under the connection lock,
  so wire order equals seq order equals diff-base order.
- Snapshot worker (one, app-wide): coalesces dirty flags (100 ms window after the
  first dirty event, 250 ms max wait), builds trees off all callback threads, diffs
  against the last enqueued snapshot, enqueues at snapshot rate (section 4).
- Action thread (one, app-wide): the serial executor of section 2.4, gesture callbacks
  awaited here with timeouts.
- Screenshot worker (one): sequential `takeScreenshot` (API 30+) + JPEG encode.
  Capture requests queue in arrival order (bounded 8) and are answered before stream
  frames; streamed frames that miss their fps slot are dropped, never queued. A capture
  whose platform grab stays throttled (error 3) past a 2 s deadline is answered `busy`
  with its capture id and the queue advances.

All workers are daemon threads with `clopsie-bridge-*` names, matching repo style.
`takeScreenshot` and `dispatchGesture` thread requirements are a device-proof item
(section 10): if either misbehaves off the service's own thread, both move behind the
single sensor handler the accessibility service registers, with the same interface.

### 3.3 Backpressure when the PC is slow

Invariant: a snapshot once enqueued is never dropped and never reordered. Dropping an
intermediate diff would break the PC `baseSeq` chain (`snapshot_diff_mismatch` closes
the connection PC-side), so backpressure is applied at **build** time, not queue time:

- The snapshot worker builds the next snapshot only when the outbound queue has room
  (below 32 of 64). While blocked, dirty flags keep coalescing; when the sender drains,
  the worker builds one fresh snapshot (diff against last enqueued, or full when the
  rules in section 2.2 say so) instead of replaying stale builds. Latest state is never
  dropped; intermediate states are expendable by design.
- Events: `scroll`/`text` events are producer-dropped (counted) when queue depth
  exceeds 48 instead of enqueueing. `window` events are never dropped (they are rare
  and ride with a full snapshot). A `focus` event that cannot enqueue is simply
  skipped: the snapshot that precedes it already carries the `focused` flag, which the
  PC materializer prefers. Control messages (`action.result`, `pong`, `error`) are
  never dropped at the producer; the read thread blocks briefly instead, bounded by
  the write-stall close below.
- Screenshots: correlated capture answers use a bounded ordered queue (max 8) and are
  taken before stream frames; uncorrelated stream frames use a latest-wins single slot
  outside the FIFO. The sender takes either only when the FIFO is empty (its `seq` is
  allocated at that moment, keeping wire order monotonic). Captures and the stream share
  one 400 ms monotonic-clock grab spacing (platform floor 333 ms, stamped after the
  platform call); a capture arriving during a stream grab wins the next allowed grab.
  A slow PC drops stream frames (counted). One screenshot frame is at most ~900 KiB of
  JSON, so one blocked write is bounded. Write stall over 10 s closes the connection.
- Actions: bounded queue 8 pending. Beyond that, fail fast with `code busy` instead of
  queueing unboundedly. `ping`/`pong` and `action.result` share the FIFO; the 64-deep
  queue is ample because action results are produced at most at the action rate limit
  (section 5).
- The sender thread is the only socket writer; partial frames never interleave, which
  the PC decoder requires (any invalid frame closes the connection).

## 4. Performance budget (A03 class)

Reference device: Samsung Galaxy A03 class (Unisoc T606-class octa-core, 3 to 4 GB RAM,
720x1600 display, Android 12/13). The PC targets stay as measured for loopback mock
(`eye_state` local query under 10 ms is PC-cache-only and unaffected by the phone;
`eye_act` 100 to 300 ms is a **loopback mock** number). Honest phone-side budget:

| Operation | Budget (p50 / p95) | Notes |
|---|---|---|
| Full snapshot build (traversal + copy + serialize), typical app 100 to 500 nodes | 80 ms / 200 ms | Node reads are per-node binder IPC; this is the dominant cost. WebView-heavy screens at the 2000 cap may exceed p95; truncation flag reports it. |
| Diff snapshot build + serialize | 30 ms / 100 ms | Traversal still happens; the saving is payload (typical diff under 10 KiB vs 50 to 200 KiB full). Phase 4 may skip `text` reads for unchanged subtrees if profiling shows traversal dominates. |
| Snapshot emission rate | coalesce 100 ms, sustained max 5 builds/s after bursts of 10/s | Identical-tree skip (section 2.2) makes idle screens free. |
| `action.result` for tap via `ACTION_CLICK` | 20 ms / 150 ms incl. LAN RTT | Gesture taps add the stroke duration (~100 ms) before the result. |
| `eye_act` total (dispatch + phone snapshot + PC 100 ms quiet) | 250 ms / 600 ms | **Miss vs the 100 to 300 ms loopback target on real hardware is expected and must be reported, not hidden.** ADB loopback transport removes Wi-Fi RTT but not traversal/gesture time. |
| Screenshot (capture or stream) | 150 ms / 400 ms | `takeScreenshot` hardware bitmap + JPEG encode on A03. Stream is capped at `min(subscribe.maxFps, 5)` fps, but the platform `takeScreenshot` interval floor (333 ms) and the shared 400 ms grab spacing cap sustained phone output near 2.5 fps (measured ~1.5 fps on A03); 5 fps is a PC-side pipeline ceiling, not an achievable phone output rate. On-demand `capture` takes priority over stream frames and is rate-limited to 2/s. |
| JPEG size | JSON frame at most 900 KiB | Encode ladder: quality 80, 65, 50, 35, then downscale width (native, 540, 360) until the base64 JSON fits. `width`/`height` report encoded dims; node bounds stay native-screen coords. |
| Memory retained | under 4 MiB | Two tree copies (last emitted + ref index) at the 2000 cap, one screenshot slot, bounded queues. No frame ring on the phone; the 60 s ring is PC-side. |

Battery/heat guardrails are part of the budget, not afterthoughts: no snapshot builds
while no session is subscribed, no screenshot streaming below `maxFps` agreement, and
the stream fps cap above (which the platform throttle keeps below 5 fps in practice). The device proof (section 7) measures against this table
and reports misses verbatim.

## 5. Security pass

Trust model in one line: the paired PC is the operator (it can tap and type like the
user, same trust as `adb`), an unpaired LAN peer is the attacker, and phone apps are
untrusted input generators (huge trees, event floods). Residual risk accepted openly:
a compromised paired PC can drive the phone UI. The limits below bound accidents and
non-PC attackers; they do not defend against the paired PC itself, and the UI copy says
so plainly (section 6).

- **Pairing/TLS reuse, no new trust root.** Same `LinkIdentity` from
  `LinkIdentityStore` and the same `LinkPeerStore` paired-peer records as Link (access
  via new read-only accessors on `LinkRuntime`, section 8; identity files are never
  copied or read directly by bridge code). Port 47924 `SSLServerSocket`,
  `needClientAuth = true`, TLS 1.3 via `LinkCrypto.newTlsContext`, then an application
  layer check that the client certificate fingerprint is a currently paired peer,
  before any snapshot/action data flows. Unpaired: `error unpaired`, close. There is
  no SPAKE2 on this port (pairing happens only through Link on 47923), no plaintext
  fallback, and no unpinned mode on either side.
- **Node text never leaves the device except over this channel.** Snapshots/events are
  sent only to the connected paired fingerprint over TLS, never written to disk, never
  put in logcat (logs carry counts, codes, seqs only, matching the existing
  interactions log discipline), and never included in crash-style error strings.
- **Redaction (phone is authoritative; the PC redacts again for timelines):**
  password nodes: no `label`, no `text`, `password` flag only, `type` refused,
  text-change events suppressed; editable nodes: current value never sent as `text`,
  label is hint/content-description only; `text` wire events carry `{changed:true}`
  and nothing else; window titles sanitized to 256 chars; clipboard APIs never used
  (no config flag, no calls); typed `action` text is never logged (byte count only).
- **Own-app and system exclusions.** Clopsie windows are excluded from snapshots, and
  when Clopsie itself is foreground the snapshot is a synthetic root only and actions
  (except none; including `back`) fail `own_app_refused`. Input-method and system
  windows are excluded (keyboard text is never snapshot content). A locked secure
  keyguard yields a root-only snapshot and all actions fail `locked`. `FLAG_SECURE`
  content: `takeScreenshot` failure is reported as `secure_window` (streamed frames
  skipped and counted; `capture` answered with a v1.1-coded error frame once
  `capture-id` lands, otherwise an `error` message and no frame).
- **Abuse limits (phone-side, mirroring PC validator values):** frame 1 MiB reject
  before body read; nodes 2000 with `truncated`; label 512 / text 1024 chars; action
  text 16 KiB; tree depth 64; actions max 10/s with queue 8 then `busy`; `capture`
  max 2/s; repeat `subscribe` max 1/s; sockets 4 total / 2 per source / 1 subscribed;
  handshake read timeout 10 s; ping every 30 s, dead after 10 s without `pong`;
  snapshot builds rate-limited per section 4. Strict inbound validation: unknown keys
  per message type (same allow-lists as `validation.ts`). Capability negotiation is
  duplex: the phone advertises in its `hello` which actions it accepts (`scroll`,
  `focus`) and the PC must only send those when advertised; the PC advertises in its
  `hello` which v1.1 fields it can receive (`node-package`, `capture-id`,
  `snapshot-truncated`, `action-error-code`), and the phone must only send those fields
  when advertised, because a v1.0 PC validator rejects unknown keys. Inbound v1.1
  actions from the authenticated paired peer are accepted on their own validity; the
  advertisement binds the sender, not the receiver.
- **Secrets handling:** no new stored secrets; the setting `agentBridgeEnabled` is a
  plain preference. No API keys, no path or command execution from wire input (actions
  are a closed enum; coordinates/durations/text are bounded numbers/strings), no
  phone-supplied paths anywhere.
- **Dependency/CVE pass:** zero new dependencies. Everything reuses in-repo code
  (`LinkCrypto`, `core/Json`, `LinkFrameCodec` patterns, `AndroidScreenMetrics`,
  `sanitizeLabel` rules). Nothing to update in `THIRD_PARTY_NOTICES.md` unless a later
  phase changes that, in which case the parent owns the entry.

## 6. Enablement UX (Settings)

New Settings card `Agent Bridge`, directly below the existing Interaction capture card,
reusing `SectionCard`/`SettingSwitchRow`/`StatusPill` and the existing
`openAccessibilitySettings` helper. One system, Material tokens, no new visual language
(design-taste bar applied as principles: hierarchy, plain copy, real status, no slop).
Off by default; this setting is independent of `interactionCapture` (recording capture
consent does not imply remote-control consent, and vice versa).

Exact behaviour:

- Switch row: title `Agent Bridge`, subtitle `Let a paired PC see and control this
  screen for AI agents. Only PCs paired in Link can connect.`
- Turning it on while the accessibility service is off opens Accessibility settings
  (existing behaviour pattern) and keeps an inline message: `Turn on "Clopsie
  interaction capture" in Android Accessibility, then return here.` (The service label
  stays singular because there is one service, section 2.1.)
- Status pill plus sentence, four states (text is the signal, color is redundant):

  | Setting | A11y service | Pill | Sentence |
  |---|---|---|---|
  | on | on, session subscribed | `CONNECTED` | `Listening for a paired PC. Connected: <pc name>.` plus a Stop button |
  | on | on, no session | `LISTENING` | `Only paired PCs can connect on port 47924. Passwords are never typed by the bridge, and Clopsie excludes its own screen.` plus a Stop button |
  | on | off | `NEEDS SYSTEM ACCESS` (error tone) | `Open Accessibility settings and turn on "Clopsie interaction capture".` plus Open/Refresh buttons |
  | off | either | `OFF` | `No listener is running. Nothing leaves this phone.` |

- Serialization of the switch respects the settings store pattern (in-memory value
  first, persist on IO, no lost updates while loading, per `SettingsStore`).
- While listening, the FGS notification mirrors `LinkService`: ongoing, title
  `Clopsie Agent Bridge is listening`, text naming the paired-PC-only rule, Stop action.
  Touch targets at least 48dp, switch row carries a `contentDescription`, status text is
  live-region friendly (Compose semantics), nothing animates on a loop (reduced-motion
  safe by construction).

`ui-ux-pro-max` searches were run for this flow (`permission consent accessibility
settings`, `accessible authentication permission`, `error summary validation focus`):
the usable guidance is the standard outcome set applied above (descriptive labels,
errors announced as text not color alone, focusable status with a clear action), and the
Jetpack Compose content-description rule. No database match specific to Android
accessibility-service consent was found, so the flow follows the existing in-app
Interaction capture pattern, which is already the local convention.

## 7. Test and device-proof plan

All builds/tests run in CI only (repo rule: no heavy local builds on this laptop).

Unit tests (JVM, `android/app/src/test/java/org/clopsie/app/agentbridge/`, new):

- **Frames/validation**: round-trip J frames; oversize length rejected before body
  read; unknown kind, truncated payload, invalid UTF-8, invalid JSON (the five
  `invalidFrames` cases from `packages/agent-bridge/test/fixtures/agent-bridge-v1.json`);
  per-type unknown-key rejection; action variants (tap ref xor x/y, swipe pairs,
  type byte cap, back/home/recents fieldless, `scroll` direction enum, `focus`
  ref-only); subscribe ranges; `action.result` codes round-trip. Fixtures: embed the
  JSON values (mock `n1` window / `n2` Save button / `n3` Search edit) in test code
  rather than reading across packages from the module test runtime; add a comment
  naming the fixture file as the source. (A resource-sync check between the two copies
  is a parent-owned PC-side test if wanted later; do not build it in the Android phase.)
- **Snapshot builder** (framework-free `RawNode` inputs, the same pattern as
  `AccessibilitySignal` so it runs on the JVM): role mapping table; flags mapping;
  password/editable redaction; label/text caps; multi-window merge with synthetic root;
  own-app exclusion and root-only own-app foreground; node cap truncation is
  prefix-closed and sets `truncated`; depth cap; bounds passthrough.
- **Ref allocator + differ**: path-stable inheritance; structural-key inheritance when
  a sibling is inserted; no reuse after removal; package change forces full; diff
  upserts/removed correctness; identical-tree skip emits nothing; oversize-diff and
  over-50-percent rules force full.
- **Action resolver** (fake window source, fake keyguard/clock): stale ref (absent,
  package changed, role changed), label-changed same-path node still resolves, password
  `type` refused, non-editable `type` refused, own-app refused, locked refused,
  scroll ancestor walk, focus on non-focusable refused, coordinate bounds re-check.
- **Event derivation**: focus change emitted after its snapshot, blur as `{ref:null}`,
  window title on package change, scroll/text throttle and content-free details.
- **Gating regression**: bridge consumer inert when `agentBridgeEnabled` is false even
  with the service enabled (no `event.source` reads; assert via the fake source call
  count); capture consumer behaviour unchanged (existing `InteractionsTest` must pass
  untouched).
- **Session loopback (fake-node)**: an in-memory transport pair (pipe streams behind
  the same `readFrame/writeFrame` interface the socket connection uses) with a scripted
  fake PC: hello exchange, pair-check failure path, subscribe then full snapshot seq 1,
  repeat subscribe then full snapshot with next seq, diff publish, serialized actions
  with result correlation, slow-consumer coalescing (build-time backpressure),
  second-subscribe `busy`, reconnect seq restart at 1. TLS itself is covered only by
  the device proof (no instrumented test source set exists in the app today; do not add
  one in these phases).

CI commands for the parent/Android session (run in GitHub Actions):
`./gradlew :app:testDebugUnitTest` (existing Android workflow), plus the PC suite
unchanged: `pnpm --filter @clopsie/agent-bridge test`.

Device proof script (Samsung A03, `android:192.168.1.2:5555`, main display allowed on
this idle device per repo device rules; stop using the phone as soon as proof ends):

1. Build a proof variant with `applicationIdSuffix ".proof"` (debug clone, so uninstall
   never touches a real install or its pairing data; one `build.gradle.kts` line in
   phase 4). Install the CI debug APK clone (`adb -s <serial> install`). Note in the
   proof report if only the base applicationId build was available.
2. Pair the PC with Link if not already paired (existing flow). Enable the accessibility
   service and the Agent Bridge setting through the UI (phonedriver taps; never the
   `settings put secure` shortcut, the consent UX is part of what is being proven).
3. PC: `bridge_devices`, then `bridge_connect` (prefer ADB). Expect `hello` capabilities
   including `snapshot/diff/events/screenshot/actions`, first snapshot seq 1, nodes for
   the foreground app.
4. `eye_start`, `eye_state`: expect `app.package` = foreground app, `interactive`
   non-empty with stable `e*` refs. Open Calculator. `eye_act tap` the `5` button by
   stable ref; `eye_state` again: `visibleText` contains `5` (type-target text is
   omitted by design for editable fields, so Calculator is the deterministic proof).
5. `eye_act swipe` on the list, then `press_key back`, `home`, `recents` once each.
   Type proof: open Settings search, `eye_act type` a short query, confirm via the
   `screenshot` image content returned to the operator (visual evidence only; query
   text is not asserted from node text, by design).
6. `screenshot` and `eye_clip` (3 s while scrolling): expect JPEG frames, no
   `protocol_error`. Optional manual check, operator caution: open a Wi-Fi password
   dialog and attempt `type` into the password field; expect `action_failed` with
   `password_refused` (v1.1) and the dialog unchanged.
7. Revoke: forget the PC pairing on the phone mid-session; expect the PC session to end
   (`bridge_status` disconnected) without a PC-side crash.
8. Perf capture: record `bridge_connect` latency, 10x `eye_act tap` elapsed (avg/p95
   from result `elapsedMs`), snapshot seq advance rate during idle (expect no growth),
   and screenshot round trips. Compare against section 4 verbatim, misses included.
9. Teardown: stop the Agent Bridge setting, disable the accessibility service,
   uninstall the proof clone (`adb -s <serial> uninstall org.clopsie.app.proof`),
   confirm the phone is idle. Retain only redacted MCP outputs (Calculator digits and
   Settings labels are fine; no personal app content) and the perf numbers.

## 8. Phased roadmap

Sizes are for one Android session with CI-only builds (wall-clock includes CI runs).

### Phase 1: protocol core, no listener (M, about 3 to 4 days)

New package `android/app/src/main/java/org/clopsie/app/agentbridge/`:

- `BridgeProtocol.kt`: message models, limits mirroring `protocol.ts` values
  (1 MiB frame, 2000 phone node cap separate constant, label 512 / text 1024 caps).
- `BridgeFrames.kt`: J-frame encode/decode over streams (pattern from
  `LinkFrameCodec`: read length first, reject oversize before body, strict UTF-8),
  using `core/Json`.
- `BridgeValidation.kt`: inbound validators with PC-identical allow-lists.
- `NodeSnapshot.kt`: framework-free `RawNode`/`RawWindow`, `SnapshotBuilder`
  (section 2.2 rules), `RefAllocator`, `SnapshotDiffer`, ref index.
- `AccessibilityNodeSource.kt`: `AccessibilityNodeInfo` tree to `RawWindow` copy
  (includes `recycle()` discipline), window filtering, screen metrics reuse.

Touch: `res/xml/accessibility_service_config.xml` (event types + `canPerformGestures`);
`interactions/InteractionAccessibilityService.kt` (register/unregister a bridge event
sink; capture path untouched).

Gate: unit tests for frames, validation, builder, allocator, differ green in CI.

### Phase 2: transport, session, actions, screenshots, FGS, settings (L, about 4 to 6 days)

New in `agentbridge/`:

- `BridgeServer.kt`: TLS accept loop on 47924 reusing Link identity/pair store;
  admission bounds; pair check; `closePeerConnections(fingerprint)` for revocation.
- `BridgeSession.kt`: per-connection read/sender threads, subscribe handling (incl.
  repeat), snapshot sender wiring, `ping` watchdog, outbound FIFO + seq allocation.
- `BridgeActions.kt`: section 2.4 resolution/execution, gesture awaiting, rate limits.
- `BridgeScreenshots.kt`: `takeScreenshot` (API 30+ runtime branch; below 30 the
  capability is not advertised and `capture` fails `unsupported`), JPEG ladder, stream
  fps clamp, latest-wins slot.
- `AgentBridgeService.kt`: FGS mirroring `LinkService` lifecycle (own small lifecycle
  helper; do not refactor `LinkService` in this phase).
- `BridgeRuntime.kt`: process-wide coordinator in the `LinkRuntime`/`AppGraph` style;
  holds server, subscribed session state, counters for the settings UI; registers as
  the accessibility sensor consumer.

Touch: `AppGraph.kt` (lazy `agentBridge` runtime), `link/LinkRuntime.kt` (read-only
identity/peer accessors + `forgetPeer` closes bridge sessions),
`settings/SettingsStore.kt` (`agentBridgeEnabled` default false),
`ui/SettingsScreen.kt` (section 6 card), `AndroidManifest.xml` (FGS entry, `dataSync`
type, `stopWithTask="false"`), `res/values/strings.xml` if new labels need resources.

Gate: loopback fake-session unit tests green; CI compiles; manual smoke deferred to
phase 4 proof.

### Phase 3: events polish + v1.1 actions (M, about 3 days)

- Focus/window snapshot-derived events, scroll/text throttled events (section 2.5).
- Phone `scroll`/`focus` actions, `screenshot.captureId`, `snapshot.truncated`,
  node `package`, `action.result.code`/`elapsedMs`; capabilities advertised per
  section 1.3.
- Parent-owned PC changes land first or together: validators/types in
  `protocol.ts`/`validation.ts`, `state.ts` clone, `session.ts` capture matching,
  `eye-actions.ts` + MCP `eye_act` schema for `scroll`/`focus`, and the PC `hello`
  must advertise the v1.1 field capabilities it can receive (`node-package`,
  `capture-id`, `snapshot-truncated`, `action-error-code`). Android gates each outbound
  v1.1 field on those PC-hello capabilities (section 5): a v1.0 PC validator rejects
  unknown keys, so unadvertised fields are simply omitted.

Gate: unit tests incl. resolver/event derivation; PC suite green with new validators.

### Phase 4: performance pass + device proof + docs (M, about 2 to 3 days)

- A03 profiling against section 4: traversal cost, payload sizes, screenshot encode
  times; tune node cap/coalesce/fps clamp from measurements, not guesses.
- `applicationIdSuffix ".proof"` debug build type line for the proof clone.
- Run section 7 device proof; publish numbers (including misses) in the session report.
- Parent folds section 1.3 into `docs/contracts/agent-bridge-v1.md` ("Eye v1 Android
  additions" becomes the v1.1 record) and updates `packages/agent-bridge/README.md`
  phone-side section. Android session supplies only the measured values.

## 9. Self-audit (ponytail pass over this spec)

Audit method: every design element above was checked for a concrete failure it
prevents; speculative generality was deleted. Findings applied to the spec itself:

1. **Second accessibility service deleted.** One service serves capture and bridge;
   a second toggle/entry would be pure cost. (Phase 1.)
2. **MediaProjection screenshots deleted.** `takeScreenshot` (API 30+) with an
   `unsupported` answer below that; no permission prompt, no conflict with recording.
   Risk logged in section 10 if A03/One UI misbehaves.
3. **Clipboard typing fallback deleted.** `ACTION_SET_TEXT` only; clipboard paste
   would read/write user clipboard content, which the existing service already treats
   as untouchable.
4. **Live-node retention deleted.** Copy-then-recycle; re-resolve at act time. Any
   design holding `AccessibilityNodeInfo` across events is a stale-node crash farm.
5. **Label-search fallback at act time deleted.** Unmatched ref is `stale_ref`, full
   stop. Guessing by text is how an agent taps the wrong "Delete".
6. **Diff-dropping backpressure deleted.** It silently breaks `baseSeq` chains and
   closes the PC connection; build-time coalescing (section 3.3) replaces it.
7. **`subscribe.screenshotMaxWidth` deleted** (section 1.3): phone-side JPEG ladder
   covers the 1 MiB frame limit with zero wire change.
8. **Piggybacking `LinkService` deleted for now:** two independent opt-ins, two
   lifecycles; revisit only on evidence of user confusion.
9. **Events trimmed to window/focus/scroll/text.** Click/content events would double
   seq churn and wake PC waiters without adding information beyond the diff.
10. **Oversize snapshot two-pass build kept** (only non-trivial mechanism retained):
    without it, one huge WebView tree emits an invalid oversize frame and kills the
    session PC-side. Concrete case, sized 30 lines, justified.

Not checked in this audit: runtime behaviour (no device run yet; section 7 is the
plan), PC connect internals beyond `bridge.ts` probing (read, lines 790 to 899),
`eye-daemon` settle internals beyond the contract text, and Samsung One UI quirks
(section 10). No code was changed by the audit; it reviewed this document only.

## 10. Risks and decisions for the parent

1. **`takeScreenshot` on the A03 (Android 12/13, One UI).** API 30+ exists, but
   hardware-bitmap capture can fail on some Samsung builds/secure surfaces. Mitigation
   in spec: capability advertised only on API 30+, per-frame `secure_window` failure,
   no MediaProjection fallback in MVP. Device proof step 6 is the gate; if it fails on
   the A03, screenshots become a phase-4 decision (MediaProjection opt-in) for the
   parent, not a silent Android-side pivot.
2. **`dispatchGesture`/`takeScreenshot` threading.** Spec allows calling from bridge
   threads; if One UI requires the service's own thread, both move behind the sensor
   handler (interface unchanged, phase 2 task). Verify in proof step 5/6.
3. **`ACTION_SET_TEXT` reliability.** Some Samsung keyboards/apps ignore it. No
   clipboard fallback by design (section 9). If the proof shows a common app class
   failing, the fallback decision (per-character gesture typing is not viable; leave
   `not_actionable`) goes to the parent with evidence.
4. **`windows` visibility.** If non-primary windows are invisible without
   `flagRetrieveInteractiveWindows`, merged dialog trees degrade to active-window-only.
   Spec names the flag as a proof-gated config addition (section 2.1), not a default.
5. **PC probe concurrency.** Verified in `bridge.ts`: ADB and LAN candidates are both
   opened and held until selection. The phone therefore allows 4 sockets / 1 subscribed
   session (section 3.1). If a future PC change probes in parallel beyond 4 sockets,
   revisit the admission numbers with the parent.
6. **FGS `dataSync` limits.** Android 15+ stops `dataSync` foreground services after
   about 6 hours; `AgentBridgeService` stops cleanly with the same user-facing message
   pattern as Link. Long-running agent sessions over 6 hours need a manual restart;
   accepted, mirrors Link.
7. **v1.1 sequencing.** Phone fields (`node.package`, `captureId`, `code`) break a
   v1.0 PC validator if sent unconditionally. Phase 3 gates each on negotiated
   capabilities; the parent should land PC validator support first or in the same
   change window. This spec proposes; the contract edit and PC changes are parent-owned.
8. **Performance honesty.** The 100 to 300 ms `eye_act` target is a loopback-mock PC
   number. Section 4 budgets 250/600 ms p50/p95 on A03 hardware and requires reporting
   measured values in the proof. Do not let the contract text imply the phone-side
   round trip meets the mock number.
