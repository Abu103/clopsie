# Plan: Agent usability after the 2026-12-20 independent review

## Summary

An independent read-only review of `ab38c2f` (with #55 status) scored Clopsie
44/100 for "an average model operates Android with little human interaction"
and 20/100 for "sees the live screen and acts without a tool-call round trip".
It read code only: no builds, tests, or device runs.

The review was checked against current main (`516dda0`, #55 merged). The
Android SAS gap from the first draft is fixed by #55. The findings below were
confirmed in code and triaged into issues. The plan order changes from the
earlier roadmap: perception and control consent come before new surface area,
the live-stream sender is deferred, and UI refresh work beyond P0 accessibility
is deferred.

## Review corrections kept

- Finding 12 (truncated privileged copy deletes the recording) is real but
  weaker than first ranked. The copy runs after `screenrecord` exits, so no live
  segment is copied, and `cp` normally fails on a short write. It is Low (#65).
- Wait is not missing everywhere: `wait_for_change` and `eye_watch` exist.
- There are 28 MCP tools total: 22 in `packages/agent-bridge` and 6 in
  `packages/agent-vision`.

## Verified findings to issues

| Sev | Finding | Where (main 516dda0) | Issue |
|---|---|---|---|
| High | A paired peer gets full UI control and screenshots; no per-peer control consent, visible stop indicator, or action audit | `BridgeServer.handleConnection` authorizes any paired fingerprint; no control gate exists in code after #55; PC MCP has no audit, kill switch, or PC-side rate limit | #60, #61 |
| High | Refs rebind by path and role, so a list reorder can tap the wrong control; test asserts the unsafe behavior | `BridgeActions.resolveRef`; `BridgeActionEngineTest.kt:67` | #59 |
| High | Screenshot sender waits on a 1 s FIFO poll; capture replies can wait 1 s against a 150/400 ms budget | `BridgeSession.runSendLoop`/`offerScreenshot` | #58 |
| Med-High | Streaming is gated on accessibility events; video, games, canvas, and WebView animation send no frames | `BridgeRuntime.pumpScreenshots` (`lastDirtyAt <= lastStreamAt`) | #58 |
| Medium | Coordinate taps/swipes skip password, secure-window, and sensitive-package checks; `SECURE_WINDOW` is never emitted; own-app guard fails open | `BridgeActions.kt`; `AccessibilityNodeSource.isOwnAppForeground` | #59 |
| Medium | Runtime monitor is held across session teardown joins; two stuck senders can block the main thread past ANR | `BridgeRuntime.stopListeningLocked` to `closeAllSessions` to `sender.join(3000)` | #71 |
| Medium | `dataSync` foreground service dies after about 6 h on Android 15+ and needs a human; no ADB enablement path | `AgentBridgeService.kt:220`, `AndroidManifest.xml:92-94`, `onTimeout` | #62, #63 |
| Medium | MediaRecorder MP4 has no free-space check, size/error listener, or orphan recovery; kill or disk-full loses the clip and leaves a pending MediaStore item | `ScreenRecordingService.kt`, `RecordingOutput.kt` | #65 |
| Med-Low | Half-open socket holds the single subscription up to the 10 min idle timeout; no write timeout | `BridgeSession.kt` idle timeout and send loop | #71 |
| Med-Low | Capture has no `subscribed` check; overlapping captures lose the earlier `captureId` | `BridgeSession.handleCapture`; `BridgeRuntime.pendingCapture` | #58 |
| Med-Low | 4 bridge sockets total, 10 s handshake, bound on all interfaces; no loopback-only option | `BridgeServer.kt` constants and accept path | #71 |
| Low-Med | Pre-SAS pairing wait uses the 120 s pairing window and timeout is an uncounted abort, so one LAN peer can hold the slot repeatedly | `LinkServer.kt:265,315,351-354,579` | #64 |
| Low-Med | `LinkClient.pair`/`pairWithQr` default `confirmSas` to allow, so new callers can skip the SAS gate | `LinkClient.kt:308,332` | #64 |
| Low | Privileged copy "verified" by exit success plus non-empty length, then remote `rm -rf` | `PrivilegedRecordingService.kt:447`, `PrivilegeModels.kt:331-349` | #65 |
| Low | Link free-space check is per transfer, not reserved across up to 8 active transfers | `LinkTransfer.kt:399-417,753` | #66 |
| Low | #55 owner-only staging modes can drop group-readable bits apps rely on; needs real-restore verification | `RootFs.normalizeStagingModes` | #66 |
| Low | Non-editable clicked labels stay in the interaction sidecar; no network path, but chat bubbles or codes can land there | `AccessibilityEventAdapter.kt:67-86` | #66 |

Also recorded: the claimed Eye perf numbers come from a mock that pushes a diff
on tap and asserts at least 95 ms against a 100 ms quiet window, and the v1.1
contract repeats one CI measurement sentence three times (#70). There is no
on-device latency or fps evidence and no `androidTest` directory (#68).

## Ordering

1. **Perception**: #58 first on the Android slot after #56. It is small, fixes
   the biggest measured gap, and unblocks meaningful stream measurements.
2. **Action safety and control consent**: #59 and #60 on the Android slot; #61
   on the PC side can run in parallel with Android work. A paired Link peer
   must not silently gain remote control.
3. **Zero-touch setup**: #62 and #63. The bridge must survive long sessions and
   be enableable over ADB without manual accessibility and pairing taps.
4. **Reliability and privacy**: #71, #64, #65, #66.
5. **Capability and measurement**: #67 design, then implementation; #68 A03
   benchmark after #58 and #59; #69 PC live driver only after #58 and #68.
6. **Hygiene**: #70 docs claim correction.

## Deferred or dropped

- #38 live-stream sender: deferred until #58 is fixed and A03 numbers exist.
  JPEG in JSON at up to 3 fps is adequate; do not add H.264.
- #69 PC observe-decide-act driver: needs #58 and #68. It needs session-level
  explicit consent because AGENTS.md allows network only on explicit user
  action.
- UI refresh P1-P5 (#35): deferred; keep P0 accessibility fixes.
- Further su-bridge and Power panel work (#34 and related), `eye_ask`, and
  `eye_video` on the weak-model surface; three model adapters until one real
  loop exists.
- Live-screen reasoning does not need a new stream contract or model adapter
  first. Existing `LiveIngest`, keyframe gate, and adapters are enough once
  one real loop exists.

## Success measure

Stop treating the score as opinion after #68 lands. Until then, the review's
44/100 and 20/100 stand as the working baseline, with #55 not changing the
score because pairing gets safer without adding agent capability.
