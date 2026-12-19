# Clopsie live stream Android spec (issue #38)

Status: implementation-ready spec for a later Android session. This document changes no code.

Scope: the Android half of live stream, meaning the phone-side frame sender that feeds the
merged PC live-vision pipeline in `packages/agent-vision` (issue #26). The PC consumer, contract
edits, root files, and `android/**` implementation are owned by other sessions. This file is the
only file this session owns.

The phone already has the pieces this design reuses:

- Link TLS identity, paired-peer pinning, and the server pattern in
  `android/app/src/main/java/org/clopsie/app/link/` (`LinkIdentityStore`, `LinkPeerStore`,
  `LinkCrypto`, `LinkServer`, `LinkService`, `LinkRuntime`).
- MediaProjection recording, consent flow, `mediaProjection` foreground service, notification,
  rotation handling, and finalization in
  `android/app/src/main/java/org/clopsie/app/recording/ScreenRecordingService.kt`.
- Privileged `screenrecord` segment capture in `PrivilegedRecordingService.kt`, used as a
  comparison only, not as the MVP source.
- Interaction capture and the accessibility sensor in
  `android/app/src/main/java/org/clopsie/app/interactions/`.
- The Agent Bridge Android spec (`docs/design/agent-bridge-android.md`, issue #37): port 47924,
  TLS 1.3 mutual certificates, J frames, `hello`/`subscribe`/`snapshot`/`event`/`screenshot`/
  `capture` messages, seq rules, build-time snapshot backpressure, latest-wins screenshot slot,
  `captureId` proposal, capability gating, and the A03 performance budget.
- The PC ingest contract in `packages/agent-vision/src/live-ingest.ts`: `snapshot`, `event`, and
  `screenshot` bridge messages are accepted; screenshots must be JPEG, base64, dimensions must
  match the decoded image, frames are capped at 500 per `LiveIngest` by default, and bridge
  timestamps are normalized to session-relative milliseconds.
- The keyframe gate, episode segmentation, and event graph in `packages/agent-vision/src/gate.ts`,
  `episodes.ts`, and `graph.ts`. The phone does not run those; it must feed them correctly.

Non-goals:

- No PC live consumer in this change. The parent owns the consumer that connects, subscribes, and
  calls `LiveVisionSession.pushBridgeMessage`.
- No new wire message types in the MVP. The existing Agent Bridge v1 messages are sufficient for
  frames, package context, and event-graph sources.
- No audio in the MVP. Section 3.6 proposes the contract extension honestly but does not rely on it.
- No H.264 live path in the MVP. Section 5 compares it and explains why JPEG wins first.
- No privileged capture, root, or Shizuku requirement.
- No frame storage on the phone, no frame ring, no MediaStore writes, no frame bytes in logs.
- No second accessibility service, no change to the recording interaction-capture flow, and no
  silent background capture. Every live session is user-started and visibly indicated.

## 0. Decisions at a glance

| Decision | Choice | Why |
|---|---|---|
| Frame source | MediaProjection + `ImageReader` + JPEG | Explicit per-session system consent, independent of the interaction-capture setting, existing service pattern, produces a surface for a later H.264 phase. Pixels do not need the accessibility tree, but the bridge session still needs the #37 accessibility prerequisites. It shares the #37 screenshot capability gate (API 30+). |
| Transport | Agent Bridge channel on port 47924 | Already has the framed TLS protocol, pairing reuse, capabilities, screenshot streaming, `capture`, and the only PC ingest that consumes it. No new port, listener, identity, ADB tunnel, or firewall rule. |
| Wire shape | Existing `snapshot`, `event`, `screenshot`, `capture` | `LiveIngest` consumes exactly these. No contract change for the frame MVP. `captureId` is used only when the PC advertises `capture-id` (the #37 v1.1 gate). |
| Audio | Out of MVP | No audio message exists in the v1 contract and the PC validator rejects unknown message types and keys. Adding it needs a parent-owned contract and validator change; the phone ships no fake audio path. |
| Cadence | 3 fps nominal, 5 fps ceiling, 1 fps idle heartbeat | 3 fps keeps A03 encode work below one 333 ms tick with headroom; 5 fps is the existing #37 phone clamp and is available when the PC asks and the phone is healthy; the pipeline's keyframe gate needs at least 2 fps around changes. |
| Resolution ladder | 720-wide native cap, 540, 360, even dimensions | All rungs still produce a 768 px pipeline thumbnail; smaller rungs cut CPU and bandwidth when warm, low on battery, or on a slow PC. |
| Lifecycle | New `LiveStreamService` mediaProjection foreground service, listener stays in `AgentBridgeService` | One service owns one job. `AgentBridgeService` and `LinkService` keep their jobs and notifications. |
| Security | Paired PCs only, no frames to unpaired peers, own-app/locked/screen-off suppression | Reuses Link trust. The projection consent dialog and the persistent notification are the user-visible gates. |

## 1. Frame source

### 1.1 Options compared

| Option | Consent and dependency | Cadence on A03 | Cost and risk | Verdict |
|---|---|---|---|---|
| MediaProjection + `ImageReader` + JPEG | Per-session Android screen capture dialog; `mediaProjection` FGS; ships on API 30+ where #37 advertises screenshots; does not need accessibility for pixels itself | 3 fps nominal, 5 fps ceiling with JPEG | CPU JPEG encode; projection/ImageReader lifecycle and rotation handling | **Chosen** |
| Accessibility `takeScreenshot` (the #37 screenshot worker) | Accessibility service plus Agent Bridge setting; API 30+ only | #37 clamps the stream to 5 fps; one `takeScreenshot` call per frame | #37 budgets 150/400 ms p50/p95 on A03; hardware bitmap plus encode per call; Samsung One UI risk; no surface for a later encoder | Keep for #37 on-demand capture and for sessions where live stream is off. Not the live source. |
| Privileged `screenrecord` segments (Shizuku/root) | Shizuku or root; no per-session projection dialog | File segments, often 60 s per invocation with chaining | Not a live frame stream, segment chaining delay, no microphone track, privileged requirement | Rejected for MVP |
| MediaCodec H.264 on the projection surface | Same MediaProjection dialog | 15 to 30 fps possible, 1 to 2 Mbps | `LiveIngest` accepts JPEG screenshots only; H.264 needs a PC decoder, IDR/keyframe handling, and a contract extension | Deferred, see section 5 |

This does not reverse #37's "no MediaProjection screenshots" scope for the bridge itself: when a
live session is not active, #37's screenshot worker keeps `takeScreenshot`; the projection source
exists only inside a user-started live session.

The issue text names "Link TLS (47925)" as a candidate. The contracts and code say Link is port
47923 (`docs/contracts/link-v1.md`, `LinkProtocol.DEFAULT_PORT`), and 47925 is the distinct ADB
reverse port introduced by issue #29, not a phone Link listener. Port 47924 is the only existing
channel with streaming and ingest support, so this spec uses 47924 and does not claim 47925.

### 1.2 Why MediaProjection for the MVP

1. **Consent matches the feature.** Android shows a screen capture dialog naming the app and the
   session. The user can stop sharing from the system UI. That is a better privacy gate than
   quietly reusing an accessibility toggle that was enabled for recordings.
2. **It is independent of the toggles this issue must not disturb.** Live stream does not read or
   change `interactionCapture` or `interactionTextCapture`, does not start an
   `InteractionCaptureSession`, and does not conflict with the recording capture consumer. It does
   use the Agent Bridge accessibility sensor for snapshots and events (section 3), which is a
   separate #37 consumer gated on `agentBridgeEnabled`.
3. **The code and permission already exist.** `ScreenRecordingService.startRecording()` proves the
   consent-result flow, the `mediaProjection` foreground type, and `VirtualDisplay` creation on the
   A03. Live stream reuses the pattern with its own service, notification, and projection token.
4. **It adds no new capability matrix.** The #37 screenshot capability is advertised on API 30+,
   where `takeScreenshot` exists, and A03 is Android 12/13. Live stream ships behind that same
   capability rather than inventing a second lower-API screenshot mode. MediaProjection itself is
   older, but the feature scope is API 30+.
5. **It produces a surface.** JPEG goes out today. If measurements show JPEG cannot hold 3 fps,
   the same virtual display can feed a `MediaCodec` H.264 encoder later without reworking consent.
6. **Pixels complement the accessibility tree.** Games, video, WebViews, and custom canvases have
   poor tree coverage. The live vision pipeline needs pixels, not more node text.

MediaProjection cannot expose per-window secure flags. `FLAG_SECURE` surfaces are system-blanked
(usually black) without an error. This is stated again in the security section and is not treated
as an error frame.

### 1.3 Capture pipeline

The service mirrors the proven flow in `ScreenRecordingService.startRecording()`:

1. Settings card launches `MediaProjectionManager.createScreenCaptureIntent()` through an
   `ActivityResultContracts.StartActivityForResult` launcher, exactly as `RecordScreen.kt` does.
2. `RESULT_OK` plus the result `Intent` starts `LiveStreamService`. A declined dialog returns to
   `Off` with the message `Screen capture permission was declined.` No service starts, no
   foreground notification appears, and no setting changes.
3. The service calls `startForeground()` with `ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`
   before `getMediaProjection(resultCode, data)`. It registers a `MediaProjection.Callback` before
   `createVirtualDisplay`, which Android 14+ requires.
4. The projection result token lives in service memory only. It is never persisted, logged, or
   copied to preferences.
5. On Android 14 and later the system dialog may offer single-app sharing. The phone captures
   exactly the region the user grants and does not request a broader mode on its own.
6. `VirtualDisplay` is created at the selected ladder rung with
   `DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR` and an `ImageReader` surface.
7. One frame worker thread, named `clopsie-live-frame`, owns the `ImageReader` listener, JPEG
   encoding, and handing bytes to the bridge screenshot source. There is exactly one encoder in the
   app. No second encode runs concurrently with it.
8. `ImageReader` uses `PixelFormat.RGBA_8888`, `maxImages = 2`, and `acquireLatestImage()`. Every
   acquired image is closed in a `finally`. A row-stride copy into an `ARGB_8888` bitmap handles
   padded rows; the fast path uses `copyPixelsFromBuffer` only when
   `rowStride == width * 4`. Holding an `Image` across ticks would stall the virtual display, so
   that is forbidden.
9. JPEG uses `Bitmap.compress(Bitmap.CompressFormat.JPEG, quality, ByteArrayOutputStream)` with
   the quality ladder in section 1.4. Base64 and JSON assembly use the Android platform and the
   existing `core/Json` helpers, not a new dependency.
10. Rotation: read display rotation from `DisplayManager`. On a rotation, pause acquisition, release
   the old `ImageReader`, create one for the swapped dimensions, call `VirtualDisplay.resize()` and
   `setSurface()` on the same virtual display, then resume. If a device rejects `resize()` or
   `setSurface()`, rotate the bitmap 90/270 degrees before encoding and keep the display size. The
   proof records which path the A03 takes. Either way, each frame reports its actual encoded
   `width`/`height`, and snapshot `screen` dimensions follow #37.
11. The first frame after start is encoded only when a subscribed paired PC exists. There is no
    capture or encode while no session is subscribed, which keeps the idle battery cost near zero
    except for the live virtual display itself.

`ImageReader` with `RGBA_8888` is the primary plan. If the A03/One UI combination delivers black
or unsupported buffers, the proof-gated fallback is `YUV_420_888` plus `YuvImage` conversion to
JPEG, still inside MediaProjection. The phase-4 proof decides with evidence; the live feature does
not silently switch to the accessibility screenshot path.

### 1.4 Cadence, resolution ladder, and adaptive policy

All numbers below are design targets to verify on the A03, not measured claims.

The PC controls the ceiling with the existing `subscribe.maxFps` field. The phone clips it to
1 to 5 fps for live mode, matching the #37 phone clamp. The nominal target is 3 fps because a
333 ms tick leaves room for the ~120 ms p95 frame pipeline plus the #37 snapshot worker. The PC
live consumer should subscribe with `maxFps: 3` by default and raise it to 5 only for short,
high-motion needs.

Rungs are computed from the native display, preserving aspect ratio and rounding down to even
dimensions, the same rule as `RecordingProfile.scaledSize()`. On the A03 (720x1600):

| Rung | Encoded size | JPEG quality | Target JPEG p50/p95 | Live JSON soft cap | Wire bytes p50/p95 (base64) | Wire at 3 fps p50/p95 | Wire at 5 fps p50/p95 |
|---|---|---|---|---|---|---|---|
| R0 native width cap 720 | 720x1600 | 65 | 70 / 140 KiB | 256 KiB | 94 / 187 KiB | 2.2 / 4.5 Mbps | 3.7 / 7.5 Mbps |
| R1 540 wide | 540x1200 | 60 | 40 / 85 KiB | 192 KiB | 54 / 114 KiB | 1.3 / 2.7 Mbps | 2.1 / 4.6 Mbps |
| R2 360 wide | 360x800 | 55 | 22 / 48 KiB | 128 KiB | 30 / 65 KiB | 0.7 / 1.6 Mbps | 1.2 / 2.6 Mbps |

The wire numbers are estimates from the target JPEG sizes plus the 4/3 base64 expansion and about
300 bytes of metadata. Real UI, photo, video, and dark-theme content will differ; the device proof
records the real p50/p95. The live soft cap is per frame and leaves the hard 1 MiB J-frame limit
untouched. `capture` answers use the #37 ladder (quality 80, 65, 50, 35, then downscale) with its
900 KiB JSON cap, because a requested still may legitimately be larger than a live frame.

Frame policy:

- `fpsCeiling = clip(subscribe.maxFps, 1, 5)`.
- `policyFps` starts at 3 on A03-class hardware. It may promote to 4 or 5 only when `fpsCeiling`
  is at least that value and the phone has been healthy for 30 seconds (encode p90 <= 50 ms,
  thermal NONE or LIGHT). It steps down with the thermal, battery, power-save, and encode-lag rules
  below.
- `effectiveFps = min(fpsCeiling, policyFps)`, then further capped by the thermal and battery
  policy. A PC that subscribes 5 gets 3 first and can reach 5 only after the health window; a PC
  that subscribes 2 gets 2.
- Idle heartbeat: if no frame has been sent for 1000 ms and the source is not gated, resend the last
  encoded JPEG (dims and bytes are reused, no re-encode). The PC keyframe gate drops duplicates.
  This guarantees the PC ring and `eye_clip` have a recent frame on static screens.
- No heartbeat while the screen is off, the keyguard is locked, Clopsie is foreground, no paired PC
  is subscribed, or the source is stopping. Entering any gated state discards the cached JPEG;
  after the gate clears, the phone waits for a fresh ImageReader frame before the heartbeat can
  run again. A pre-pause private screen is never retransmitted.
- On a package change, pause frames until the window event and the full snapshot for the new
  package are enqueued (bounded by the #37 100 to 250 ms coalescing window). This keeps the
  `LiveIngest` frame `packageName` and the event-graph `sameApp` edges accurate.
- On rotation, allow at most two dropped frames, then resume at the new dimensions.

Adaptive policy:

| Condition | Action |
|---|---|
| `ThermalStatus.NONE` or `LIGHT` | Normal ladder and nominal fps |
| `ThermalStatus.MODERATE` | Step down one rung (minimum R2), cap 2 fps |
| `ThermalStatus.SEVERE` | R2 and 1 fps |
| `ThermalStatus.CRITICAL` or worse | Stop live stream, release the projection, tell the user the phone is too hot |
| Encode p90 > 80 ms for 3 s | Lower fps one step (minimum 1), then lower a rung if still over budget |
| Healthy for 30 s (encode p90 <= 50 ms, no thermal warning) | Promote one step at a time, no faster than once per 30 s |
| Battery <= 20% and not charging | Cap 2 fps and R1 |
| Battery <= 10% and not charging | Stop with `Live stream stopped to save battery. Charge the phone and start again.` |
| System power save mode | Cap 1 fps and R1 |
| Screen off or keyguard locked | Pause encode and heartbeat; resume on unlock |
| No subscribed PC for 5 minutes | Stop live stream and remove the notification |

The current rung, fps, and drop counters are visible in the Settings status detail and in local
logcat counters. Frame bytes are never logged.

Keyframe gate inputs the phone must provide:

- JPEG frames at the effective cadence, dimensions matching the encoded image, with monotonic
  timestamps and wire order.
- `package` context through the #37 `snapshot` message, updated before frames after a package
  change, plus `window`/`focus` events.
- Visible text through `snapshot` node `text`/`label` and content-free `event` details. Editable
  values, password text, and keyboard content are never sent (the #37 rules already enforce this).
- Event timing near visual changes: the PC gate forces a keyframe for a frame within 300 ms of an
  accessibility event (`a11yWindowMs`). 3 fps puts at least one frame in or near that window for
  most events; 5 fps leaves more margin, and the gate also keeps a pending change peak.
- No phone-side dHash, OCR, or keyframe selection. The PC gate owns duplicates, change peaks,
  periodic anchors, and backpressure.

### 1.5 Capture requests and `captureId`

One encoder worker serves both streams and stills:

- Streamed frames use a latest-wins slot outside the #37 FIFO, exactly as #37 section 3.3 describes.
  A streamed `screenshot` never carries `captureId`.
- A `capture {id}` request sets a pending capture. It takes priority over live frames: any pending
  live JPEG slot is discarded, the current encode (at most ~90 ms) is allowed to finish, then the
  capture frame is encoded with the #37 capture ladder and enqueued with `captureId: "<id>"`. While
  a capture frame is in the slot, live frames may not replace it; live ticks are skipped until the
  sender takes the capture. A capture is therefore answered with exactly one matching frame.
- Capture answers are rate-limited to 2/s, matching #37. Excess requests are answered with the
  existing recoverable `error` mechanism (`busy`) rather than queued without bound.
- `captureId` is sent only when the PC `hello.capabilities` contains `capture-id`. The current PC
  validator in `packages/agent-bridge/src/validation.ts` rejects unknown keys, so an unconditional
  field would close the connection. Until the parent lands the #37 v1.1 validator, live capture
  answers omit the field and the PC's FIFO matching applies.
- When the source is gated (screen off, locked, Clopsie foreground), a capture request fails with a
  recoverable `error` (`unavailable`) after a short wait. The phone never answers with a stale frame
  from a paused private screen.

### 1.6 Audio scope

Audio is not in the MVP, honestly:

- The Agent Bridge v1 contract has no audio message. `packages/agent-bridge/src/validation.ts`
  rejects unknown message types and unknown keys, so the phone cannot send audio today without
  breaking a v1 PC.
- `LiveIngest` can accept 16 kHz mono PCM16 (`pushAudio`, 1 MiB per chunk, 10 minutes total), and
  `enrichAudio` runs VAD and an ASR provider seam. Those are ready for a later wire extension; they
  are not a reason to fake audio now.
- MediaProjection recording can capture microphone audio only through a separate recording path
  (`MediaRecorder` or `AudioRecord`), and `ScreenRecordingService` uses 48 kHz AAC, not the
  pipeline's 16 kHz PCM16. Privileged `screenrecord` has no microphone track at all.
- A speakerphone or microphone stream is a distinct privacy consent (microphone permission) and a
  distinct user-facing indicator. It should not ride silently on a screen-sharing session.

The proposed later extension is in section 3.6. Until the parent adds the message, the live
pipeline runs pixels plus accessibility events only, and the UI says so.

## 2. Transport

### 2.1 Port and channel decision

| Candidate | State | Verdict |
|---|---|---|
| 47923 (Link) | TLS 1.3 Link server in `LinkServer.kt`; only pairing, text, offers, file/bundle transfer messages are defined in `docs/contracts/link-v1.md` | Rejected. It has no frame or screenshot message, and adding ones to Link v1 breaks every existing peer and mixes live data into the hardened Link transfer path. |
| 47925 | Not a Link listener. It is the distinct ADB reverse port from issue #29/#39 used for the phone-to-PC direction | Rejected. It is already claimed by Link reverse behavior and is not a phone-side TLS listener. |
| 47924 (Agent Bridge) | TLS 1.3 mutual certificates with Link identity and paired peers, J-frame codec, `hello`/`subscribe`/`snapshot`/`event`/`screenshot`/`capture`, one subscribed session, PC client and `LiveIngest` | **Chosen.** It already carries every message the live pipeline needs. |
| Third port | Would need another listener, identity, pair check, framing, PC client, ADB forward, and firewall documentation | Rejected. Pure duplicate cost. |

### 2.2 Reused Agent Bridge invariants

Live stream adds a frame source, not a new protocol:

- TLS 1.3, mutual certificates, pinned peer fingerprints from the Link peer store. The phone is the
  TLS server on 47924; the PC bridge is the client.
- `kind:u8 | length:u32be | payload`, kind `J` (0x4A) only, maximum JSON payload 1 MiB.
- `hello` first in both directions, `device.id` matched against the paired certificate, capabilities
  negotiated in `hello`.
- One subscribed session at a time, up to four sockets in the #37 admission bounds, second
  `subscribe` rejected with `busy`.
- Sequence numbers are per connection and shared by `snapshot`, `event`, and `screenshot`. They
  restart at 1 on a new connection. Snapshots allocate at enqueue; the screenshot slot allocates
  when the sender takes it, which keeps wire order and seq order monotonic.
- `subscribe` accepts `includeScreenshots`, `maxFps`, `maxEvents`, including repeat subscribes.
  Live mode requires `includeScreenshots: true`; the existing PC `eye_start` and live consumer both
  set it.
- `ping` every 30 s, dead after 10 s without `pong`; write stall over 10 s closes the connection.
- The accessibility sensor remains the #37 snapshot/event source. Live stream does not build a
  second tree.

Live mode adds no new capability that the PC must understand. It changes the phone-side screenshot
source from `takeScreenshot` to the projection frame source while a live session is active. The
wire behavior is otherwise identical, so a PC that knows only #37 still receives valid frames. An
optional informational `live-source` capability may be advertised by a later phase, but nothing
depends on it.

### 2.3 Where the live source plugs in

`BridgeRuntime` (the #37 process-wide coordinator) owns the subscribed session and the screenshot
worker. Live phase 2 adds a small source interface behind that worker:

- Default source: the #37 `takeScreenshot` implementation.
- Live source: `LiveStreamRuntime` registers a `LiveFrameSource` that supplies already encoded JPEG
  frames and their dimensions.
- While a live source is registered and the user-started session is active, the screenshot worker
  pulls frames from it at the effective fps. When live stops, the worker returns to the default
  source. If accessibility/bridge prerequisites are revoked, the #37 session closes and the live
  service stops rather than writing to a half-configured bridge.

The live service never opens a socket and never touches `BridgeSession` queues directly. It hands
frames to the one source interface, so ownership of seq allocation, FIFO order, capture priority,
and connection closure stays in one place.

### 2.4 Backpressure and drop policy

The #37 invariant stands: snapshots are never dropped or reordered after enqueue, because dropping a
diff breaks the PC `baseSeq` chain and closes the connection. Live frames are expendable and are
dropped before they can hurt that chain.

- Snapshot builds still happen only when the outbound FIFO is below 32 of 64. Dirty flags keep
  coalescing while blocked.
- Events: `scroll`/`text` remain producer-dropped above 48 queued; `window` events are never
  dropped; control messages (`pong`, `action.result`, `error`) are never producer-dropped.
- Live frames use the latest-wins single slot outside the FIFO and are taken only when the FIFO is
  empty. If a frame is still waiting in the slot, or the FIFO depth is above 48, the next tick is
  skipped before encoding. This saves CPU on a slow PC instead of encoding and then dropping.
- `ImageReader` images are always closed even when their tick is skipped. The virtual display is
  never allowed to wait on the app.
- When a live image starts encoding, its frame slot may be replaced by a newer live frame before the
  sender takes it. Replacing an older live frame is allowed and counted as `coalesced`. A capture
  frame in the slot is marked non-replaceable; live ticks skip until it is sent.
- Dropped frames are counted by reason (`slot_busy`, `queue_full`, `oversize`, `paused`,
  `no_session`, `capture_priority`, `rotation`). Counters are local only; no frame bytes or node
  text are logged.
- Oversize protection: after the quality and rung ladder, if a live frame would exceed its JSON soft
  cap, it is dropped (`oversize`). No live frame ever exceeds the 1 MiB frame limit. A capture answer
  follows the #37 ladder and is dropped with an error only if it cannot fit at all.
- A slow PC therefore sees the newest frame, not a growing backlog. The phone's memory stays at one
  JPEG slot plus two ImageReader buffers.

### 2.5 Reconnect after a network switch

- The phone remains the TLS server and does not initiate. `AgentBridgeService` stays alive while
  its setting and accessibility prerequisites hold; if the phone moves from Wi-Fi to another
  network, the socket resets and the #37 read/sender threads close cleanly.
- The PC side already probes ADB and LAN candidates, scores them, and can fail over on the next
  reconnect (`packages/agent-bridge/src/bridge.ts`, endpoint/selector code). ADB forward uses
  `tcp:0 tcp:47924` loopback, so it survives a Wi-Fi change. LAN reconnect uses the paired peer
  endpoint after discovery.
- A new connection runs the full TLS handshake and pair check, exchanges `hello`, sends
  `subscribe`, and receives a full snapshot at seq 1. All per-connection state resets: refs, diff
  base, screenshot slot, pending capture, and frame pacing. No frame from the old connection is
  replayed; live means fresh.
- The live session stays user-started across a reconnect. It encodes nothing while no session is
  subscribed and resumes when a subscribed paired PC returns. If no subscribed PC appears for five
  minutes, the live session stops and the notification is removed.
- Unpaired or mismatched clients are rejected before any frame is read or written, as in #37.

## 3. Payload contract

### 3.1 Messages used

Live stream adds no message type, no field, and no binary frame kind in the MVP.

| Message | Direction | Live phone duty |
|---|---|---|
| `hello` | both | Same as #37, capabilities unchanged for this feature |
| `subscribe` | PC to phone | Require `includeScreenshots: true` for frames; clip `maxFps` to 1 to 5; keep `maxEvents` 1 to 5000 |
| `snapshot` | phone to PC | #37 full/diff tree, package, screen, nodes. Drives frame `packageName` and `sameApp`/`sameText`/`causedBy` inputs |
| `event` | phone to PC | #37 coalesced `window`, `focus`, `scroll`, `text` events. Content-free text detail; sanitized window title |
| `screenshot` | phone to PC | Live JPEG frame, or one capture answer with matching `captureId` when advertised |
| `capture` | PC to phone | Answer one still, prioritized over live frames, 2/s limit |
| `ping`/`pong`, `error`, `action*` | both | Unchanged #37 behavior; live stream does not relax any limit |

### 3.2 Screenshot frames

A streamed live frame is the existing v1 shape:

```json
{
  "type": "screenshot",
  "seq": 42,
  "timestamp": 1760000000300,
  "format": "jpeg",
  "width": 720,
  "height": 1600,
  "data": "/9j/4AAQSkZJRgABAQ..."
}
```

Rules:

- `format` is always `jpeg`. `width` and `height` are the encoded dimensions, not the native
  display dimensions. `LiveIngest` rejects a frame whose JPEG does not decode to exactly these
  dimensions.
- `data` is unpadded or padded base64 of the JPEG bytes. The total JSON frame stays under 1 MiB.
  Live frames stay under the per-rung soft cap (section 1.4); capture answers stay under the #37
  900 KiB JSON cap.
- `seq` is allocated by the #37 sender when the slot is taken, so it stays monotonic with the FIFO.
  It shares the per-connection sequence with snapshots and events.
- `timestamp` is epoch milliseconds taken near acquisition, clamped to be non-decreasing within the
  connection. `LiveIngest` normalizes the first accepted message as origin and emits
  session-relative `tMs`.
- A live frame never carries `captureId`. A capture answer carries it only when the PC advertised
  `capture-id`:
  `{"type":"screenshot","seq":43,"timestamp":...,"format":"jpeg","width":540,"height":1200,"data":"...","captureId":"capture-7"}`.
- Frame order after a package change is `window` event, full `snapshot`, then frames. `LiveIngest`
  attaches the latest snapshot package to each frame, so this order is what makes `sameApp` and
  episode package names correct.
- The first connection message flow is `hello`, `subscribe`, full `snapshot` seq 1, then frames.
  A frame must not arrive before the first snapshot if the PC is to know the package.

### 3.3 Snapshot and event duties for the event graph

Live stream relies on the #37 accessibility sensor for structure. It does not invent node text,
click events, or a second tree.

- `snapshot` uses the #37 shape and limits: package, screen, nodes with `ref`, `role`, `label`,
  `text`, `bounds`, `parent`, `flags`, and optional `package`/`truncated` when negotiated. Editable
  values and password text are omitted, exactly as #37 requires.
- `snapshot` diffs keep the #37 `baseSeq` chain. Live frames never advance or break that chain.
- `event` sends only `window`, `focus`, `scroll`, and `text`. `window` detail carries the sanitized
  title; `focus` carries the focused wire ref or null; `scroll` carries sanitized dx/dy; `text`
  carries `{changed:true}` and never the content. Detail stays within the 8 KiB `LiveIngest` and
  PC validator limit.
- Click, long-click, content, and touch events mark the snapshot dirty and emit no wire event, as
  in #37. That is a deliberate seq-churn tradeoff. Section 3.4 states the consequence for
  `causedBy`.
- `LiveIngest` turns an event detail into episode text only when the detail contains one of the
  string keys `text`, `label`, `contentDescription`, `description`, or `value`. The phone must leave
  those keys out of `text`, `scroll`, and `focus` events unless the value is safe visible text, and
  must never put typed or password content there. A `window` title belongs in `detail.title`; it is
  kept as event detail but does not become episode text by default, so app context comes from
  `package` and snapshots.
- The PC side already redacts timelines, but the phone is authoritative: nothing password-like,
  editable, or clipboard-like leaves the device as node text, event detail, or frame metadata.

### 3.4 Event-graph feeding

`packages/agent-vision/src/episodes.ts` builds episodes from keyframes, a11y events, and speech,
merging within 1500 ms and splitting on package change. `graph.ts` then adds directed edges. The
phone's job is to make those inputs truthful and timely:

| Edge | Phone input | Exact rule |
|---|---|---|
| `next` | Wire order, per-connection monotonic `seq`, non-decreasing timestamps, accurate event times | `LiveIngest` sorts a11y events by `tMs` then `seq`; the phone must not send a newer event with an older timestamp. |
| `sameApp` | `snapshot.package` and every `event.package`, plus a `window` event on package change | The graph uses the episode `packageName` or app label; a package change forces a full snapshot in #37 and splits episodes. |
| `sameText` | `snapshot` node text/label and event text from sanitized details | The PC's OCR, captions, and a11y text feed episode `text`; phone text must be visible on-screen text, never typed or password content. |
| `causedBy` | Any a11y event, most usefully `snapshot.diff` on a text-changing screen change, plus `window`/`focus`/`scroll`/`text` events | The graph links a visual event to the closest earlier episode with a11y within 3000 ms (`causedByWindowMs`). The phone must enqueue the event before the resulting frame, which natural capture order does. |
| `refersTo` | Speech with deictic phrases | Not in the MVP; needs the audio/transcript phase. |

`causedBy` coverage is partial for a tap that changes only pixels and no visible text, because #37
does not put click events on the wire. Adding a content-free `event` kind `click` with
`detail: {changed: true}` would pass the current PC validator (the event name is a bounded string),
but it would change the #37 phone-duty contract and wake PC Eye waiters on every tap. It is listed
as a parent decision in section 11, not smuggled into the MVP. The MVP keeps #37 frozen and accepts
that some pure-visual causes have no `causedBy` edge.

### 3.5 PC ingest limits and session rotation

The parent-owned live consumer should push every received `snapshot`, `event`, and `screenshot`
into `LiveVisionSession.pushBridgeMessage` (or a `LiveIngest`) and ignore control messages.
Relevant limits in `packages/agent-vision`:

- `MAX_FRAMES = 500` per `LiveIngest`. At the nominal 3 fps that is about 167 seconds before
  `too_many_items`; at 1 fps idle heartbeat it is about 8 minutes. The PC must rotate to a new
  session (flush and reset/create) before the cap, or configure a larger `maxFrames` and account for
  memory. Flushing repeatedly on one session accumulates frames; the consumer owns rotation.
- `MAX_A11Y_EVENTS = 5000`, event detail 8 KiB, screenshot 4 MiB decoded limit (the wire is
  stricter at 1 MiB), keyframes 240, thumbnails 3 to 6 at 768 px.
- Timestamps are session-relative from the first accepted message, so each rotated session needs a
  clear boundary or an explicit `originTimestampMs` if continuity is required. The pipeline result
  should carry the session window so the agent knows the timeline is not one infinite recording.
- A dropped or paused phone interval is a gap, not fabricated frames. The consumer should report
  dropped/backpressure counters and the gap in its result metadata. The pipeline result has
  `metadata.captureGaps`, but `LiveIngest` currently leaves it empty, so the parent decides how to
  populate and surface gaps.

### 3.6 Proposed audio extension (later, parent-owned contract)

If audio is added, the smallest honest extension is:

- A new negotiated capability `audio-pcm16` in `hello.capabilities`.
- A new JSON message `audio` with `seq`, `timestamp`, `sampleRate: 16000`, `channels: 1`,
  `durationMs`, and `data` base64 PCM16 little-endian, or a binary frame kind if the parent prefers
  no base64. Chunk at 1 second (32,000 bytes raw, about 43 KiB base64), well under the 1 MiB frame.
- Phone source: `AudioRecord` at 16 kHz mono, only after an explicit microphone opt-in and the
  `RECORD_AUDIO` permission. It is not `MediaRecorder` 48 kHz AAC and not privileged `screenrecord`.
- The PC validator must accept the new type before the phone sends it, and `LiveIngest.pushAudio`
  already enforces 16 kHz mono, 1 MiB chunks, and 10 minutes total.
- Privacy: microphone capture gets its own switch, its own consent copy, and is off by default. The
  persistent notification says audio is included. No audio is stored on the phone.

This is a phase after the frame MVP. Nothing in the frame phases depends on it.

### 3.7 Contract changes needed

- Frames, snapshots, events, and capture: none. The MVP uses the frozen v1 shapes.
- `captureId`: already proposed by #37 v1.1. The phone sends it only when the PC advertises
  `capture-id`; the parent must land the PC validator before the phone can use it.
- Audio: a future parent-owned contract edit plus PC validator and Android implementation.
- No protocol version bump for live stream. `hello.protocol` stays 1.

## 4. Lifecycle, battery, and user-visible indicator

### 4.1 Service ownership

| Component | Owner | Job |
|---|---|---|
| `AgentBridgeService` (existing from #37) | #37 implementation | TLS listener on 47924, sessions, snapshots, events, actions, screenshot worker, `dataSync` foreground notification |
| `LiveStreamService` (new) | This spec | MediaProjection consent result, projection token, virtual display, ImageReader, JPEG worker, thermal/battery/screen policy, live foreground notification |
| `LiveStreamRuntime` (new) | This spec | Process-wide state for the Settings card, start/stop coordination, prerequisite checks, registration of the live frame source with `BridgeRuntime` |
| `LiveFrameSource` (new) | This spec | Small interface the #37 screenshot worker calls: acquire latest JPEG or produce a capture still |

`LiveStreamService` is `exported="false"`, `foregroundServiceType="mediaProjection"`,
`stopWithTask="false"`, and `START_NOT_STICKY`. It gets its own channel (`clopsie_live`) and
notification id (3001) so it never collides with recording (1001/1002, channel
`clopsie_recording`), Link (2001), or bridge notifications. The media projection type permission is
already declared in `AndroidManifest.xml`.

Two notifications are visible while live streaming: the existing Agent Bridge listener notification
and the live capture notification. Both are honest and both have Stop actions. The live capture
notification is the mandatory capture indicator and is never hidden.

### 4.2 Start conditions

All required before Start:

1. At least one Link-paired PC exists.
2. `agentBridgeEnabled` is on and the accessibility service is enabled. Live stream uses the #37
   bridge session and accessibility sensor; it does not bypass that gate.
3. No recording is active (`Starting`, `Recording`, or `Stopping` in `RecordingUiState`) or, for
   an explicit start while idle, the recording services are not running. Live stream and screen
   recording are mutually exclusive on A03-class hardware for thermal and projection-budget reasons.
4. No live session is already active.
5. The device is API 30+ (the #37 screenshot capability gate; the A03 qualifies).
6. On API 33+, notifications are allowed. If they are denied, Start opens notification settings and
   does not start. The app never starts a capture with no app-side indicator.
7. The user approves the Android screen capture dialog.

If (1) or (2) fails, the card explains the fix and disables Start. It does not enable a privacy
setting on the user's behalf. If the bridge listener was killed but the setting is on, Start may
start `AgentBridgeService` as part of making the prerequisites true; it never turns the setting on.

### 4.3 State machine

| State | Entered when | Card pill and copy | Capture |
|---|---|---|---|
| Off | No live session | `Off` / "No live stream is running. Starting one asks Android for screen capture permission first." | None |
| Needs setup | Start attempted, prerequisites missing | `Needs setup` / the missing prerequisite and its fix action | None |
| Starting | Consent approved, service starting | `Starting` / "Waiting for Android screen capture permission and the paired PC." | None until subscribed |
| Live | Projection active and a paired PC subscribed | `Live` (error tone) / "Streaming to <PC name>. <fps> fps, <width>x<height>." Stop action | Active |
| Waiting for PC | Projection active, no subscribed PC | `Live` / "Live stream is ready. Waiting for a paired PC for up to 5 minutes." | None |
| Paused | Screen off, keyguard locked, or Clopsie foreground | `Paused` / the reason, "Resumes automatically when the screen is available." | None |
| Reduced | Thermal, battery, power-save, or encode lag policy active | `Live` / "Reduced to <fps> fps at <width>x<height> because <reason>." | Slower |
| Stopping | User Stop, system stop, or error teardown | `Stopping` | None |
| Error | Projection denied/lost, bridge revoked, thermal critical, battery stop | `Error` (error tone) / the exact reason plus Start/Retry | None |

State transitions are driven by the projection callback, the bridge session state, screen/keyguard
receivers, thermal listener, battery receiver, and the runtime. The UI reads a `StateFlow`; it does
not poll. There is no silent resume after process death or OS kill.

### 4.4 Interaction-capture independence and recording exclusion

- `LiveStreamService` and `LiveStreamRuntime` never call `graph.interactions.start()` or `.stop()`,
  never read or write `interactionCapture`/`interactionTextCapture`, and never join a recording
  capture session.
- The accessibility sensor is used through the #37 bridge consumer, gated on `agentBridgeEnabled`,
  not through `InteractionCaptureSession`. Turning interaction capture on or off while live does not
  start, stop, or alter the live stream.
- Recording and live stream are mutually exclusive in the MVP. The Settings Start button is disabled
  while `RecordingUiState` is `Starting`, `Recording`, or `Stopping`, and the recording screens
  refuse to start while live is active. This is a small guard in the recording services/UI and is
  listed in phase 2. It prevents two MediaProjection sessions, two capture notifications, and
  doubled thermal load on the A03.
- If a future product decision allows both, it needs a measured thermal and memory budget first,
  not just removal of the guard.

### 4.5 Battery, thermal, screen, and auto-stop rules

- Thermal: register a `PowerManager.OnThermalStatusChangedListener` on API 29+ and use
  `getCurrentThermalStatus()`. Below API 29, rely on the encode-lag policy. Thresholds are in
  section 1.4. CRITICAL or worse stops and releases the projection immediately.
- Battery: listen to `ACTION_BATTERY_CHANGED` for level and charging state. Degrade at <= 20% and
  stop at <= 10% when not charging. Charging restores the normal policy for the rest of the session,
  but a stopped session is never auto-restarted.
- Power save: `PowerManager.isPowerSaveMode` caps at 1 fps and R1.
- Screen and keyguard: `ACTION_SCREEN_OFF`/`ACTION_SCREEN_ON` and
  `KeyguardManager.isKeyguardLocked` pause the source and heartbeat. The projection and virtual
  display stay allocated so the session can resume without a new consent prompt. Screen off for
  more than 5 minutes stops the session to save battery.
- No subscriber: stop after 5 minutes without a subscribed paired PC, counted from start or from the
  last disconnect. This prevents an accidental indefinite live view.
- Android 15+ `dataSync` limit: the `AgentBridgeService` listener is subject to the documented ~6
  hour foreground dataSync limit. When it stops, live stream stops with the same honest message
  pattern as Link: the user must start it again. There is no silent restart.
- User stop, system "Stop sharing", revoked accessibility, bridge setting off, unpaired peer, or
  service kill all end the session and remove the live notification. The cleanup order is:
  stop accepting frames, close ImageReader images and reader, detach/release the surface and virtual
  display, unregister the projection callback, stop the projection, unregister listeners, clear the
  cached JPEG and working bitmap, update state, stop foreground, stop self.

### 4.6 Threading

| Thread | Work |
|---|---|
| Bind/main service thread | Consent result, start/stop commands, notification updates, state publication |
| `clopsie-live-frame` (one) | ImageReader callback, bitmap copy, JPEG ladder, frame slot handoff |
| `clopsie-live-policy` (one, or main handler) | Thermal/battery/screen/keyguard callbacks and policy state |
| `AgentBridgeService` threads (from #37) | TLS accept, per-connection read/sender, snapshot worker, action thread |
| `clopsie-live-log` | Counters only; no content |

The frame worker never blocks the bridge sender. It writes to the latest-wins slot and returns. The
bridge sender is the only socket writer, as in #37.

## 5. Performance budget on A03-class hardware

Reference device: Samsung Galaxy A03 class, Unisoc T606-class octa-core, 3 to 4 GB RAM,
720x1600 display, Android 12/13. All values are targets to verify, not measured claims.

### 5.1 Frame pipeline targets

| Operation | Target p50 / p95 | Notes |
|---|---|---|
| Acquire latest ImageReader buffer and copy into bitmap | 6 / 18 ms | RGBA 720x1600 is 4.6 MiB per buffer; two buffers held |
| JPEG encode R0 720x1600 q65 | 45 / 90 ms | Software `Bitmap.compress` on the frame worker |
| JPEG encode R1 540x1200 q60 | 25 / 55 ms | |
| JPEG encode R2 360x800 q55 | 12 / 28 ms | |
| Base64, JSON assembly, enqueue | 4 / 10 ms | For a 70 to 140 KiB JPEG |
| Full frame pipeline R0 | 55 / 120 ms | Fits a 333 ms tick with room for snapshots |
| Frame interval at 3 fps | 333 ms | Nominal target |
| Capture answer after request | 120 / 350 ms | Plus transport; capture takes priority |
| Capture to PC receive, LAN or ADB | 120 / 250 ms end to end | Transport adds RTT; verify both paths |
| Frame worker CPU | <= 40% of one big core at 3 fps p95 | 120 ms of a 333 ms tick is 36%; thermal policy backs off above budget |
| Dropped frames under a healthy PC | < 5% at 3 fps | Higher means slow PC, slow link, or encode lag |

At 5 fps the tick is 200 ms. The p95 frame pipeline of 120 ms leaves only 80 ms for the snapshot
worker, sender, and system jitter, which is why 3 fps is the nominal A03 target and 5 fps is a
short-burst ceiling.

### 5.2 JPEG versus H.264

| Path | Encode cost | Bandwidth | Ingest compatibility | Verdict |
|---|---|---|---|---|
| JPEG per frame, MediaProjection surface | 45 / 90 ms R0 p50/p95, one core | R0 2.2 / 4.5 Mbps and R1 1.3 / 2.7 Mbps at 3 fps p50/p95; R0 3.7 / 7.5 Mbps and R1 2.1 / 4.6 Mbps at 5 fps | Direct `screenshot` -> `LiveIngest`, no decoder | **MVP** |
| H.264 MediaCodec hardware surface | Low CPU, hardware encoder, 15 to 30 fps possible | 1 to 2 Mbps target at 15 to 30 fps | Needs PC decoder, IDR/keyframe extraction, a contract capability/message, and a different ingest path | Deferred |
| H.264 `screenrecord` file segments | Privileged, file based | 2 to 10 Mbps by recording profile | Segments, not live frames; no microphone | Rejected |
| Accessibility `takeScreenshot` per frame | 150 / 400 ms p50/p95 per #37 | Same JPEG shapes | Direct, but #37 caps 5 fps and needs API 30+ a11y | Kept for #37 stills, not live |

H.264 is attractive for bandwidth, but it is a larger change than it looks: the PC has no JPEG-to-
video decoder in the live ingest, the graph and gate need RGBA frames, and IDR frames must align with
the pipeline. The honest order is JPEG first, measure, then decide with A03 data whether H.264 is
worth its added contract and PC work.

### 5.3 Bandwidth at each rung

The table in section 1.4 is the bandwidth table. In one line: R0 at 3 fps costs roughly 2.2 to
4.5 Mbps, R1 1.3 to 2.7 Mbps, and R2 0.7 to 1.6 Mbps at p50/p95. Those figures are estimates from
target JPEG sizes, not measurements. The proof records actual bytes per frame and per second on
both ADB and LAN.

Idle heartbeat at 1 fps adds roughly one frame per second at the current rung; on a static text
screen the JPEG is often smaller than these p95 targets, but the proof records the real value. The
phone stops the heartbeat whenever the source is gated.

### 5.4 Memory

| Item | R0 | R1 | R2 |
|---|---|---|---|
| ImageReader buffers (2 x RGBA) | 9.2 MiB | 5.2 MiB | 2.3 MiB |
| Working bitmap | 4.6 MiB | 2.6 MiB | 1.2 MiB |
| Last JPEG plus JSON assembly | <= 0.5 MiB | <= 0.4 MiB | <= 0.2 MiB |
| Worker and reader overhead | ~1 MiB | ~1 MiB | ~1 MiB |
| Live total target | <= 16 MiB | <= 10 MiB | <= 5 MiB |
| Existing #37 bridge retained | <= 4 MiB | <= 4 MiB | <= 4 MiB |
| Combined target | <= 20 MiB | <= 14 MiB | <= 9 MiB |

No frame ring and no frame file exist on the phone. The 60-second frame ring remains PC-side in the
Eye daemon.

### 5.5 How to measure

- PC: count received `screenshot` messages per second, bytes per second, p50/p95 inter-arrival and
  decode time. Feed the same messages into `LiveVisionSession` and record frames, keyframes,
  episodes, graph edges, and any ingest limit.
- Phone: local counters for encode ms, frame pipeline ms, current rung/fps, and drop reasons. Log
  counters only, never frame content or node text.
- System: `adb -s <serial> shell dumpsys battery`, `dumpsys thermalservice`,
  `dumpsys media_projection`, and `top` filtered to the Clopsie process during a fixed 60-second
  scripted interaction. Use the right serial; the default phone is the A03
  `android:192.168.1.2:5555`.
- Report misses exactly as measured. Do not round a missed p95 up or hide a thermal stop.

## 6. Security pass

Trust model: the paired PC is the operator (same trust level as #37, it can already see and act),
an unpaired LAN peer is the attacker, and phone apps plus inbound messages are untrusted input.
Residual risk is stated openly: a paired PC sees pixels that the user chooses to share, and a
compromised paired PC can already control the phone through #37. This feature does not add a new
trust root and does not claim to defend against the paired operator.

- **Pairing and TLS reuse.** Same Link identity (`LinkIdentityStore`) and paired-peer records
  (`LinkPeerStore`) through read-only accessors, same `LinkCrypto.newTlsContext`, TLS 1.3,
  `needClientAuth`, peer fingerprint checked before any frame. No plaintext, no unpinned fallback,
  no SPAKE2 on 47924, no second certificate.
- **No frames to unpaired peers.** The live source is active only while a subscribed connection
  passed the pair check and `hello.device.id` matches the paired certificate. With no subscribed
  session, no frame is encoded. A second subscribed session is `busy`, not a second viewer.
- **Consent and indicator.** Android's MediaProjection dialog is shown for every session. The
  foreground notification is ongoing, names the paired PC, and has Stop. The system capture
  indicator is never hidden. There is no setting to hide the indicator (the #35 rule already says
  capture indicators are not customization).
- **Own-app suppression.** While the foreground package is `org.clopsie.app`, the live source
  emits no frame. This keeps pairing codes, the QR screen, and live settings out of the stream. The
  UI status says `Paused while Clopsie is on screen.`
- **Locked and off states.** Keyguard locked or screen off pauses the source, and the cached
  pre-pause JPEG is discarded so it cannot be retransmitted. System overlays such as the
  notification shade or quick settings can still be composited into a frame when opened over an
  app; the phone does not claim to detect every overlay. The persistent indicator and Stop are the
  control for that case, and the UI copy says frames show what is on screen.
- **Secure windows.** MediaProjection system-blanks `FLAG_SECURE` surfaces, usually to black, and
  does not expose an error. The spec does not guess or add a pixel heuristic. The PC sees a black
  frame or no meaningful content. This is documented as an honest limitation.
- **No per-field pixel redaction.** MediaProjection captures the composited screen, including the
  keyboard and any app that does not set `FLAG_SECURE`. The phone cannot redact a password field
  inside another app's pixels. The consent dialog, the persistent indicator, the own-app/lock
  pauses, and plain UI copy ("Frames show what is on screen. Stop the stream before entering private
  information.") are the controls. Text events and node text remain content-free for editable and
  password fields per #37.
- **No frame persistence.** No file, MediaStore, cache directory, or frame ring on the phone. Only
  one in-memory JPEG slot and the working bitmap exist. They are cleared on stop. Crash reports and
  logs carry counters and error codes only, never frame bytes, node text, or typed content.
- **Abuse limits.** 1 MiB frame limit enforced before send, 5 fps live clamp, one encoder, two
  ImageReader buffers, capture 2/s, one subscribed session, four sockets, ping/watchdog and write
  stall from #37. Oversize frames are dropped, never sent. Inbound messages keep the #37 strict
  validators; live stream adds no new inbound surface.
- **Secrets.** The projection result token is memory-only. No new stored secret, no API key, no
  keystore entry, no pairing key copy. Settings contain no live frame content.
- **Dependencies and CVEs.** Zero new dependencies. ImageReader, Bitmap/JPEG, Base64, Keyguard,
  PowerManager, and the existing `core/Json` and Link crypto are platform and in-repo code. Nothing
  is added to `THIRD_PARTY_NOTICES.md` by this feature. The security pass checks the existing
  dependency set again at implementation time; no known CVE is left unreported.
- **Parent-owned PC risks.** The PC live consumer must validate every phone message with the
  existing bridge validators before feeding `LiveIngest`, must not log base64 frames, and must bound
  its own memory. That is outside this document's code scope but is a condition of the feature.

## 7. Enablement UX

Placement: a new Settings card `Live stream` directly below the `Agent Bridge` card, built from the
existing `SectionCard`, `StatusPill`, `Button`/`OutlinedButton`, `SettingSwitchRow` patterns and the
#35 tokens. No new visual language, no new component, no tab, no floating control. The Record
screen does not get a second capture control; recording and live stream are mutually exclusive.

Exact copy and states:

- Title: `Live stream`
- Subtitle: `Send screen frames to a paired PC for the live vision pipeline while you choose. Only PCs paired in Link can connect. Frames are not saved on this phone.`
- Audio line: `This version sends screen frames only, not microphone audio.`
- Privacy line: `Frames show what is on screen. Stop the stream before entering private information.`
- Off: pill `Off`, sentence `No live stream is running. Starting one asks Android for screen capture permission first.` Primary button `Start live stream`.
- Needs setup: pill `Needs setup`, sentence names the missing item, for example `Turn on Agent Bridge above and enable the accessibility service, then start a live stream.` or `Pair a PC in Link first. Live frames go only to paired PCs.` The existing accessibility settings helper is used when relevant; pairing is fixed in the Link tab. Start stays disabled.
- Starting: pill `Starting`, sentence `Waiting for Android screen capture permission and the paired PC.`
- Live: pill `Live` in the error tone (the same capture-state role as recording), sentence
  `Streaming to <PC name>. <fps> fps, <width>x<height>.` Stop action is a full-width button and
  also present in the notification. Color is never the only signal.
- Waiting for PC: pill `Live`, sentence `Live stream is ready. Frames begin when you leave Clopsie and a paired PC connects, for up to 5 minutes.`
- Paused: pill `Paused`, sentence `Paused while <screen off | locked | Clopsie is on screen | no pair connected>. Resumes automatically when it can. Clopsie is suppressed so pairing codes and settings never enter the stream.`
- Reduced: pill `Live`, sentence `Reduced to <fps> fps at <width>x<height> because <thermal | battery | slow encoder>.` Technical values use the monospace/tabular style, prose does not.
- Stopping: pill `Stopping`.
- Error: pill `Error` in the error tone, `errorContainer` styling, exact reason, Start/Retry button.
  `Screen capture permission was declined.`, `Screen capture stopped by Android.`, `Live stream
  stopped because the phone got too hot.`, `Live stream stopped to save battery.`, `Live stream
  stopped because Agent Bridge is off.`
- Recording conflict: Start disabled with `Stop the recording before starting a live stream.`
- Notification permission denied (API 33+): the card shows `Allow notifications so the live
  indicator and Stop control stay visible while streaming.` with an `Open settings` action. Start
  stays disabled until notifications are allowed. The system capture indicator is never hidden
  under any condition.

Accessibility and taste rules:

- Every status is text plus pill, never color alone. The pill label is sentence case, matching the
  #35 refresh intent even though current call sites uppercase.
- Transitions are announced once through a polite live region: `Live streaming started`,
  `Live streaming paused: screen locked`, `Live streaming stopped: <reason>`. Errors use an
  assertive announcement. The fps readout is not a live region.
- All controls are at least 48dp with 8dp spacing. TalkBack order is title, status, sentence,
  audio line, action, privacy line.
- No looping animation. The live indicator is static, so reduced motion needs no special branch.
  If a future pulse is added, it must be gated by the existing reduced-motion setting.
- 200% font scale must keep the card readable; sentences wrap, no fixed-height rows.
- The notification uses channel `clopsie_live`, title `Clopsie is live streaming`, text
  `Streaming to <PC name>. Only a paired PC can receive frames.`, ongoing, low importance, Stop
  action, content intent to Settings. It never includes pairing codes, file paths, or frame content.
- The system MediaProjection indicator is shown by Android and is not disableable by Clopsie.

`ui-ux-pro-max` searches run for this spec:

- `permission consent privacy toggle live capture --domain ux`: the usable guidance is the
  contextual live-badge rule, one atomic status message instead of a bare changing number.
- `status indicator live active color not only --domain ux`: color-only, active-state feedback, and
  submit-feedback guidance all apply to the live status and Stop action.
- `accessibility service settings switch status --domain ux`: error announcement, contrast, and
  live-region guidance.
- `privacy indicator recording --domain ux`: visible focus states.
- Two `--stack jetpack-compose` queries (`live streaming toggle foreground notification`,
  `switch status card`) returned no database matches, and a broader retry (`media projection
  permission`) also returned none. No verified Compose-specific match exists in the local data, so
  this section follows the existing Settings/Agent Bridge patterns and the #35 Compose token rules
  rather than inventing a new interaction.

`design-taste-frontend` is applied as principles only (no web gate): one job per card, plain copy in
the app's voice, a single strong state signal, real status instead of decoration, no generic
marketing language, no competing status pills, accessible labels and targets, and no motion that
does not communicate state.

## 8. Test and device-proof plan

All builds and tests run in CI. No heavy local Gradle or APK work on this laptop.

### 8.1 JVM unit tests

New package `android/app/src/test/java/org/clopsie/app/livestream/`:

- `LiveFramePolicyTest.kt`: rung selection and even-dimension math for portrait/landscape and
  non-A03 sizes; quality and size ladder with the soft cap; fps clipping 1 to 5; nominal 3 versus
  subscribed 5; thermal, battery, power-save, and encode-lag transitions with hysteresis; idle
  heartbeat gating; capture priority and `captureId` gating; pause reasons.
- `LiveSourceGateTest.kt`: no frames with no subscribed session; no frames while screen off,
  keyguard locked, or Clopsie foreground; resumes correctly; own-app check uses the bridge
  foreground package, not a guess from pixels.
- `LiveFrameBackpressureTest.kt`: fake encoder/sender with a latest-wins slot; slow consumer drops
  live frames but never snapshots/events; capture replaces a pending live frame; oversize frame is
  dropped before send; seq stays monotonic; no frame bytes in counters.
- `LiveStreamStateTest.kt`: state machine transitions and exact card copy for Off, Needs setup,
  Starting, Live, Waiting, Paused, Reduced, Stopping, Error; recording conflict; consent declined;
  bridge revoked; thermal stop; battery stop.
- `LiveSessionLoopbackTest.kt`: in-memory transport pair behind the #37 frame interface; subscribe
  with `includeScreenshots`, full snapshot seq 1, frames, capture with and without `capture-id`,
  slow consumer coalescing, reconnect resets seq to 1 and sends a full snapshot, pending capture is
  cleared, no frame replay.
- `LiveIngestContractTest.kt` (pure Kotlin fixture or small JSON shared value): a representative
  streamed `screenshot` and `capture` frame match the `LiveIngest` expectations for base64,
  dimensions, size caps, and type names. If the Android test module cannot read across packages,
  embed the fixture in test code and comment the source path, as #37 does for its protocol fixtures.

Existing suites must stay green unchanged: `./gradlew :app:testDebugUnitTest` (InteractionsTest,
Link tests, recording tests) and the PC suites `pnpm --filter @clopsie/agent-bridge test` and
`pnpm --filter @clopsie/agent-vision test`. The live change adds no instrumentation test source set;
device-only behavior is covered by the proof below, matching #37's approach.

### 8.2 A03 device proof

Device: Samsung A03 `android:192.168.1.2:5555`. Use phonedriver for UI, raw adb only with
`-s <serial>`. Stop using the phone as soon as the proof ends, and uninstall the proof clone.

1. Build a debug proof variant with `applicationIdSuffix ".proof"` (reuse the line from #37 phase 4
   if it exists, otherwise add the one line). Install the CI debug APK clone. If only the base
   applicationId build is available, say so in the report.
2. Pair the PC with Link if needed. Through the UI, turn on Agent Bridge and enable the
   accessibility service. Leave interaction capture off and record its value.
3. Open Settings. Confirm the Live stream card shows `Off`. Tap `Start live stream`, approve the
   Android screen capture dialog. Confirm the live foreground notification appears with a Stop
   action and the card shows `Live` or `Waiting for PC`. Confirm interaction capture stayed off.
4. PC: connect and subscribe with `includeScreenshots: true`, `maxFps: 3`. Expect a full snapshot
   seq 1, then JPEG frames. Navigate Calculator and Settings; confirm frames change within 500 ms.
   Feed the messages into the parent live consumer or `LiveVisionSession` and confirm frames,
   snapshots, and events produce keyframes and graph edges. If the parent consumer is not landed,
   record the phone stream and the `LiveIngest`/bridge measurements separately and mark the PC ingest
   gate open, not passed.
5. Performance capture: run a fixed 60-second script (scroll Settings, open Calculator, type in
   Calculator, return home). Record frame count, bytes/s, p50/p95 inter-arrival, p50/p95 encode from
   phone counters, drop counts by reason, CPU, battery level/temperature, and thermal status. Compare
   against section 5 verbatim, including misses.
6. Capture: send `capture {id}` while live frames are flowing. Expect exactly one prioritized still
   with matching `captureId` when the PC advertised `capture-id`, and streamed frames without
   `captureId`. Send a second capture within 500 ms and record the rate-limit behavior.
7. Privacy and lifecycle: lock the phone and confirm `Paused` and no new frames; unlock and confirm
   resume. Open Clopsie Settings while live and confirm own-app suppression (no frames showing the
   live card or pairing material). Turn off Agent Bridge or the accessibility service and confirm
   the live session stops with a clear reason. Use the system Stop sharing control and confirm
   clean teardown and no stale notification.
8. Recovery: switch the PC from LAN to ADB (or the reverse) mid-stream. Expect the PC to reconnect,
   a fresh full snapshot at seq 1, and frames to resume with no replay. Attempt a connection from a
   non-paired certificate and confirm it is rejected before any frame.
9. Teardown: stop live stream in the app, turn off Agent Bridge, disable the accessibility service,
   uninstall the proof clone (`adb -s <serial> uninstall org.clopsie.app.proof`), and confirm the
   phone is idle with no Clopsie services or notifications. Retain only redacted metrics and
   screenshots; no personal app content.

Evidence to report: exact files changed, CI run link or failing logs, measured table with p50/p95
and misses, proof steps with device state, and any blocker. Do not claim a build or device test
passed without the CI or device output.

## 9. Phased roadmap

Sizes are for one Android session with CI-only builds, including CI wall clock. Prerequisite: #37
Agent Bridge Android phases 1 to 3 are merged, or their protocol/frames/validation, session/server,
accessibility sensor, screenshot worker, and `captureId` gating are available to build against.

### Phase 1: frame policy and encoder core, no service (M, about 2 to 3 days)

New under `android/app/src/main/java/org/clopsie/app/livestream/`:

- `LiveStreamModels.kt`: state enum, runtime UI state, counters, immutable config (fps bounds,
  rung, quality, soft cap).
- `LiveFramePolicy.kt`: rung math, quality and size ladder, fps clip, thermal/battery/power-save/
  encode-lag policy, heartbeat and pause decisions, capture priority rules, `captureId` gate.
- `LiveFrameEncoder.kt`: framework-free JPEG ladder decisions and source interface; the Android
  bitmap implementation follows in phase 2.
- `LiveSourceGate.kt`: subscribed-session, screen, keyguard, and own-app gate with an injectable
  clock and foreground-package provider.

New tests: `LiveFramePolicyTest.kt`, `LiveSourceGateTest.kt`, `LiveFrameBackpressureTest.kt`.

Gate: unit tests green in CI; no manifest or service changes yet.

### Phase 2: MediaProjection service, bridge wiring, Settings card (L, about 4 to 6 days)

New under `livestream/`:

- `LiveStreamService.kt`: mediaProjection foreground service, consent result, projection callback,
  virtual display, ImageReader, notification channel and Stop action, thermal/battery/screen/
  keyguard listeners, cleanup order.
- `LiveFrameWorker.kt`: single encoder thread, row-stride copy, JPEG ladder, latest-wins slot,
  heartbeat, capture priority, counters.
- `LiveStreamRuntime.kt`: process-wide state and start/stop coordination, prerequisite checks,
  `LiveFrameSource` registration with `BridgeRuntime`, no interaction-capture calls.

Touch:

- `AppGraph.kt`: lazy `liveStream` runtime.
- `ui/SettingsScreen.kt`: the Live stream card directly below Agent Bridge, state copy, Start/Stop,
  fix actions, privacy line, live-region semantics, 48dp targets.
- `AndroidManifest.xml`: `LiveStreamService` exported false, `foregroundServiceType="mediaProjection"`,
  `stopWithTask="false"`.
- `agentbridge/BridgeRuntime.kt` and `agentbridge/BridgeScreenshots.kt` (from #37): accept and use
  the `LiveFrameSource` interface; keep the default `takeScreenshot` source.
- `recording/ScreenRecordingService.kt`, `recording/PrivilegedRecordingService.kt`, and
  `ui/RecordScreen.kt`: mutual-exclusion guard and copy.
- `res/values/strings.xml` only if the new labels are kept as resources.

New tests: `LiveStreamStateTest.kt`, `LiveSessionLoopbackTest.kt`, `LiveIngestContractTest.kt`.

Gate: CI compiles, JVM tests green, no existing suite changed; manual smoke deferred to phase 4.

### Phase 3: capture alignment and diagnostics polish (M, about 2 days)

- Gate `screenshot.captureId` on the PC `capture-id` capability and verify streamed frames omit it.
- Reuse the #37 capture JPEG ladder and rate limit; ensure capture answers are prioritized over live
  frames and fail honestly when the source is gated.
- Add local counters and Settings status detail (fps, rung, drops, thermal state) without content.
- Resolve own-app/locked/screen-off copy and TalkBack announcements; run the reduced-motion and 200%
  font passes over the card.
- Parent-owned PC work lands here or earlier: subscribe with `maxFps: 3`, push messages into
  `LiveVisionSession`, rotate before 500 frames, report session boundaries and gaps.

Gate: unit tests and PC suites green; no contract edit beyond the already proposed #37 v1.1.

### Phase 4: A03 performance pass, device proof, docs (M, about 2 to 3 days)

- Profile against section 5: frame pipeline, JPEG sizes, bandwidth, CPU, memory, thermal behavior.
  Tune nominal fps, rung start, quality, and thresholds from measurements, not guesses.
- Reuse or add the `applicationIdSuffix ".proof"` debug line.
- Run the section 8.2 proof; publish numbers including misses.
- Parent folds any contract/README notes (`docs/contracts/agent-bridge-v1.md`, package READMEs) and
  updates this document only if measurements change a target.

Gate: CI green and proof report with evidence; uninstall the proof clone.

Total: about 10 to 14 working days for one Android session, excluding #37 prerequisites and the
parent PC consumer. Phase sizes: 1 M, 2 L, 3 M, 4 M.

## 10. Self-audit (ponytail pass over this spec)

Method: each design element was checked for a concrete failure it prevents. Speculative layers were
deleted rather than documented. No code and no device run are claimed by this audit.

Findings applied to the spec:

1. **Third port deleted.** A new listener would duplicate TLS identity, pair checks, framing, PC
   client, ADB forward, and firewall docs. Reusing 47924 costs one source interface, not a second
   protocol.
2. **Audio deleted from the MVP.** The v1 validator rejects the message, and a fake path would
   either break connections or mislead the agent. The extension is specified honestly for later.
3. **H.264 deleted from the MVP.** A hardware encoder would need a PC decoder and IDR handling that
   `LiveIngest` does not have. JPEG is slower but shippable and directly ingestible. The comparison
   stays so the decision can be revisited with measurements.
4. **Privileged `screenrecord` deleted as a live source.** File segments and chaining are not live
   frames, and the feature must work without Shizuku/root.
5. **Per-frame queue deleted.** `ImageReader` images are always closed and live frames are
   latest-wins. Queuing images is how a virtual display freezes or a phone runs out of memory.
6. **Phone-side keyframe gate deleted.** The PC gate owns dHash, histogram, OCR diff, anchors, and
   max keyframes. Duplicating it on the A03 would burn CPU for no pipeline benefit.
7. **Persistent live toggle deleted.** Every session needs fresh MediaProjection consent, so a
   saved "on" switch could not honestly start capture after a process death. A session plus a Stop
   action is safer.
8. **User quality knobs deleted.** The PC's `maxFps` ceiling and the automatic ladder cover the
   real cases. A settings matrix of resolution and quality would add UI and test surface for no
   measured need.
9. **Live frame replay deleted.** A reconnect gets fresh frames and a full snapshot. Replaying old
   frames would make the PC timeline lie about what is on screen.
10. **Own-app/locked suppression kept.** It prevents a concrete leak: live frames of Clopsie's
    pairing QR or settings while the user checks the stream. It is a small gate, not a feature.

Not checked in this audit: no device run yet (section 8 is the plan), no measurement of the A03
ImageReader path or JPEG sizes (targets only), PC consumer internals beyond `LiveIngest` and the
Agent Bridge contract, and Samsung One UI behavior for `RGBA_8888`, `resize`, and thermal status.
The phase-4 proof is the gate for those.

## 11. Risks and decisions for the parent

1. **Two-notification UX.** Live stream shows the existing Agent Bridge listener notification plus
   the live capture notification. Both are honest and both can stop their service. If the parent
   wants one merged notification, that is a #37 lifecycle change, not a live-stream detail.
2. **Live depends on Agent Bridge prerequisites.** A paired PC, `agentBridgeEnabled`, and the
   accessibility service are required because the frames ride the #37 channel. If the product wants
   live view without remote-control capability, a separate action-gated session or listener is a
   parent decision; this spec does not silently weaken the #37 trust model.
3. **PC ingest session cap.** `LiveIngest` caps frames at 500 by default (about 167 s at 3 fps).
   The parent consumer must rotate sessions or configure a larger cap. Without that, a long live
   stream fails with `too_many_items`, which is a PC-side integration bug, not a phone failure.
4. **`captureId` sequencing.** The current PC validator rejects the field. The parent must land the
   #37 v1.1 validator and hello capability before the phone may send it. The phone gates on the PC
   hello, so an unmodified PC still works.
5. **MediaProjection on One UI.** `RGBA_8888` ImageReader, `resize`/`setSurface` on rotation, and
   the A03 thermal API are proof-gated. If the primary path fails, the documented YUV fallback or
   the #37 `takeScreenshot` source is a phase-4 decision with evidence, not a silent pivot.
6. **Recording conflict.** Screen recording and live stream are mutually exclusive in the MVP. A
   request to run both needs a measured thermal/memory budget and a projection contention test
   first.
7. **`causedBy` coverage.** Without a content-free click wire event, pure-visual taps with no text
   change may not get a `causedBy` edge. Adding one is a #37 contract change (the PC validator would
   accept it, but the phone-duty spec would change and Eye waiters would wake more often). Parent
   decision, not an MVP hack.
8. **Port wording.** The issue text says Link TLS (47925). The contracts and code say Link is 47923
   and 47925 is the ADB reverse port from #29. This spec uses 47924; the parent should correct any
   issue or doc text that implies a free 47925 listener.
9. **Audio needs a contract.** Microphone audio is out of the MVP. The proposed `audio-pcm16`
   message, validator, microphone consent, and indicator are a separate phase with a parent-owned
   contract edit.
10. **Performance honesty.** Every number in section 5 is a target. The A03 proof must publish
    measured values and misses verbatim; do not let a summary imply the JPEG path already holds
    3 fps at 720x1600 or that 5 fps is sustainable for long sessions.