# @clopsie/agent-vision

Live vision pipeline for Clopsie: turn phone frame streams or offline AREC bundles into a compact, budgeted timeline plus 3 to 6 thumbnails an AI agent can use, without sending raw video anywhere.

## Pipeline

1. **Ingest** (`src/arec.ts`, `src/live-ingest.ts`, `src/audio.ts`)
   - `ingestArecBundle(path)` parses an AREC 1.x recording document, resolves every asset relative to the bundle folder (rejecting absolute paths, `..`, URI schemes, and symlink escapes), decodes key-moment JPEGs with `jpeg-js`, parses transcript/cursor/metadata sidecars, and turns clicks into accessibility events. Video files are never opened.
   - `LiveIngest` accepts Agent Bridge v1 `snapshot`, `event`, and `screenshot` messages, decoded RGBA frames, 16 kHz mono PCM16 audio chunks (little-endian bytes or `Int16Array`), and transcript segments. Bridge timestamps are normalized to session-relative milliseconds.
2. **Keyframe gate** (`src/gate.ts`)
   - 64-bit dHash plus normalized 32-bin luminance histogram distance drop duplicate screens.
   - Keeps visual change peaks, OCR text changes, accessibility events (with an event window), periodic anchors, and forced key moments (AREC key moments).
   - Backpressure: frames closer than `minKeyframeIntervalMs` coalesce to the latest candidate; `maxKeyframes` caps output and accounts for dropped candidates.
3. **Enrichment** (`src/enrichment.ts`, `src/providers.ts`, `src/audio.ts`)
   - OCR per keyframe (`OcrProvider`; no-engine local default, injectable local recognizer, fake provider for tests).
   - Short captions with a deterministic local default (`LocalCaptionProvider`: OCR text, then a11y text, then AREC moment caption, then app/timestamp).
   - Energy VAD over 20 ms frames (`EnergyVadProvider`, fake provider for tests).
   - Streaming ASR interface with timestamped segments (`AsrProvider`/`AsrStream`, `NoopAsrProvider`, `FakeAsrProvider`).
4. **Episode segmentation** (`src/episodes.ts`): groups keyframes, speech, and a11y events separated by at most `mergeGapMs` (default 1500 ms) and splits on package changes.
5. **Event graph** (`src/graph.ts`): nodes are events; directed edges are `next`, `sameApp`, `sameText`, `refersTo` (deictic phrases point to visual events), and `causedBy` (visual change -> earlier event with an a11y action).
6. **Budget packer** (`src/packer.ts`)
   - Timeline of compact events plus 3 to 6 thumbnails resized to at most 768 px and re-encoded as JPEG (fewer only when fewer keyframes exist or the budget reduces the count).
   - Selection by MMR (`mmrLambda`, default 0.7) or greedy MAP DPP (`dppSigma`, default 0.4), deterministic tie-breaking.
   - Reserves `detailReserveRatio` (default 0.25) of `totalUnits` (default 8000) for follow-up detail; timeline and thumbnails never spend that reserve. Timeline entries are trimmed (or omitted with a note) if needed to fit.
7. **Model adapters** (`src/adapters.ts`)
   - `AstraAdapter`: prepares native 16 kHz PCM16 audio, 768 px thumbnails, and a `video_read` tool call with `arguments.input_video_reference` (id/kind/duration, never video bytes).
   - `GeminiLiveAdapter`: throttles frames to at most 1 FPS (`minFrameIntervalMs >= 1000`), letterboxes each to 768x768 JPEG, and attaches 16 kHz audio chunks.
   - `LocalModelAdapter`: local-only plan with an injectable runner; `uploads: false`.
   - All adapters are pure in `prepare()`. `invoke()` requires `explicit: true` (user action); Astra/Gemini Live also need an explicit `AdapterTransport`. Fakes (`FakeAstraAdapter`, `FakeGeminiLiveAdapter`, `FakeLocalModelAdapter`, `FakeAdapterTransport`, `FakeVisionAdapter`) never open a socket.
8. **MCP server** (`src/mcp-server.ts`, binary `clopsie-agent-vision`): six tools, see below.

## Exported API

The package entry point `src/index.ts` re-exports every module. Main entry points:

- `parseArecDocument(text)`, `ingestArecBundle(path, options?)`, `resolveBundleAsset(root, rel)`
- `LiveIngest`, `LiveVisionSession`, `runVisionPipeline(ingest, options?)`, `analyzeArecBundle(path, options?)`
- `LiveDriver`, `parseLiveDecision`, `LIVE_DRIVER_MAX_FPS` (bounded observe-decide-act loop; see below)
- `KeyframeGate`, `runKeyframeGate(frames, options?)`
- `enrichKeyframes(...)`, `enrichAudio(...)`, `runAsrStream(...)`, `EnergyVadProvider`, `LocalCaptionProvider`, `LocalOcrProvider`, `NoopOcrProvider`, `NoopAsrProvider`, `FakeOcrProvider`, `FakeCaptionProvider`, `FakeAsrProvider`, `FakeVadProvider`
- `segmentEpisodes(...)`, `buildEventGraph(...)`, `packBudget(...)`, `formatTimelineEntryLine(...)`
- `AstraAdapter`, `GeminiLiveAdapter`, `LocalModelAdapter`, `FakeAstraAdapter`, `FakeGeminiLiveAdapter`, `FakeLocalModelAdapter`, `FakeAdapterTransport`, `buildAdapterContext(...)`
- `VisionMcpServer`, `serveVisionMcpStdio(...)`, `runVisionMcpStdioMain()`
- Image helpers: `decodeJpeg`, `encodeJpeg`, `resizeImageMaxSide`, `resizeImageContainSquare`, `computeFingerprint`, `hammingDistanceHex`, `histogramDistance`
- Audio helpers: `pcm16FromBytesLE`, `pcm16ToBytesLE`, `pcm16FromBase64`, `detectSpeechSegments`, `rmsDbfs`

## Live observe-decide-act driver

`LiveDriver` runs one bounded observe-decide-act session over an injected bridge port, without a per-step MCP turn:

- **Observe:** bridge snapshot/event/screenshot messages are pushed into a `LiveVisionSession`; the pipeline result becomes the adapter context. JPEG-in-JSON is capped at 3 fps (`LIVE_DRIVER_MAX_FPS`); no H.264 path exists.
- **Decide:** the configured `VisionModelAdapter` is prepared and invoked with `explicit: true` only while an approved session is running. The response must be a strict JSON decision (`act`, `stop`, or `refuse`); malformed or unsafe output ends the loop with `invalid_decision` and sends no action.
- **Act:** at most one validated action per decision is sent through the bridge port.
- **Session consent:** `consent: { approved: true, maxDurationMs, maxActions }` is validated before any subscribe, listener, adapter call, or action. Denial or invalid bounds return `status: "refused"` with a consent refusal and no network activity.
- **Limits and stop path:** `maxDurationMs` expires the session, `maxActions` ends it with `action_budget_exhausted`, adapter and bridge refusals propagate in `result.refusal`, and `stop(reason)` ends the loop promptly, aborts the adapter signal, unsubscribes, and restores the bridge subscription. `status()` and the optional `onEvent` callback expose running/stopped state and the final result.
- **Bridge port:** `LiveDriverBridgePort` is a small structural seam (`subscribe`, `onMessage`, `act`, optional `unsubscribe`) implemented on the bridge side by `createLiveDriverPort` in `@clopsie/agent-bridge`. Offline golden tests use a local stub adapter and simulated frames/actions.

## MCP tools

All tools return compact text plus `structuredContent`. Errors set `isError: true` with `{ error: { code, message, hint } }`. Recorded text and speech are treated as evidence, never instructions.

| Tool | Purpose |
| --- | --- |
| `vision_capabilities` | Stages, adapters, limits, privacy policy. Offline. |
| `vision_arec_analyze` | Run the offline pipeline on a local AREC bundle; returns timeline, graph, budget, and 3-6 JPEG thumbnails as image content. |
| `vision_bridge_analyze` | Run the pipeline on supplied Agent Bridge v1 messages, 16 kHz PCM16 audio chunks (base64), and optional transcript segments. Stateless and offline. |
| `vision_adapter_plan` | Prepare a redacted adapter plan from the latest/new AREC analysis. No uploads. |
| `vision_adapter_invoke` | Invoke a prepared plan. Requires `confirmUpload=true` (explicit user action) and a configured transport/runner; otherwise fails without network calls. |
| `vision_detail` | Spend the reserved detail budget on full event detail or a larger keyframe image (up to 1536 px, or the original AREC JPEG). |

Run it:

```json
{
  "mcpServers": {
    "clopsie-agent-vision": {
      "command": "node",
      "args": ["C:/path/to/repo/packages/agent-vision/dist/mcp-server.js"]
    }
  }
}
```

## Limits and security

- AREC document max 4 MiB; each frame max 4 MiB; frames max 500 (key moments); total frame bytes 48 MiB; images max 8192 px / 20 MP; transcript max 5000 segments; a11y events max 5000.
- Live screenshots max 4 MiB (`maxScreenshotBytes`); snapshot nodes max 10,000; a11y event detail max 8 KiB; audio chunks max 1 MiB and 10 minutes total per session; 16 kHz mono only.
- Live frame retention: `LiveIngest` keeps at most `maxFrames` (default 500) and by default evicts the oldest frame when full (`frameRetention: "rolling"`) instead of failing the session. Retained frames are also bounded by a byte budget `maxRetainedBytes` (default 512 MiB): each frame is accounted as decoded RGBA plus retained encoded bytes, and rolling mode evicts oldest-first until the incoming frame fits. Evictions are counted in `counts().evictedFrames` (total) and `counts().evictedFramesByBytes` (the byte-budget-driven subset), carried as `metadata.evictedFrames` / `metadata.evictedFramesByBytes` and `ingest.*`, and the budget packer notes which limit caused each eviction. `counts().retainedBytes` reports the live accounting. `frameRetention: "strict"` restores the hard `too_many_items` cap for deterministic replay and enforces the byte budget by throwing rather than evicting. `maxRetainedBytes` must be an integer in `[1, 8 GiB]`; anything else is rejected. AREC ingest and the model adapters keep their hard limits unchanged.
- Memory bound at the defaults: the byte budget caps retained frame memory at `maxRetainedBytes` (default 512 MiB), plus at most one incoming frame that alone exceeds the budget (bounded by the per-frame limits: decoded RGBA up to 20 MP x 4 bytes = 80 MB, plus up to 4 MiB of encoded JPEG). Without the byte budget the count cap alone (500 frames) could retain about 40 GB decoded plus 2 GB encoded (about 39 GiB) in the theoretical worst case, and about 2.3 GB for a realistic 720x1600 stream (4.6 MB RGBA per frame); the 512 MiB default bounds a 720x1600 stream to roughly 116 retained frames. Transient decode memory for one incoming frame is additional. Lower `maxRetainedBytes`, `maxFrames`, or `maxScreenshotBytes` on memory-constrained hosts.
- MCP bridge payload max 8 MiB, max 500 messages and 256 audio chunks per call.
- Adapter payloads max 6 MiB and audio max 120 s by default (configurable, checked in `prepare`).
- No telemetry, ads, or hosted-service calls. No real network transport is bundled; callers inject an `AdapterTransport`. `prepare()` never sends data; `invoke()` refuses unless `explicit: true` and a transport is present. No video bytes are ever read, prepared, or uploaded.
- Secrets: none are stored or logged by this package. API credentials stay with the injected transport.
- Untrusted input: every AREC field, JSON sidecar, bridge message, base64 payload, and provider result is bounds-checked and validated.

## Dependencies

- Runtime: `jpeg-js` `^0.4.4` (BSD-3-Clause, zero transitive dependencies; JPEG decode/encode only). Add it to `THIRD_PARTY_NOTICES.md` (parent-owned root file).
- Dev: TypeScript, Vitest, `@types/node` (same versions as the other workspace packages).

## Build and test

Heavy builds/tests run in GitHub Actions:

```bash
pnpm --filter @clopsie/agent-vision build
pnpm --filter @clopsie/agent-vision typecheck
pnpm --filter @clopsie/agent-vision test
```

Golden tests live in `test/golden/arec-sample.golden.test.ts` (the shipped AREC walkthrough sample) and `test/golden/synthetic-arec.golden.test.ts` (deterministic generated AREC bundle with transcript and clicks) plus `test/fixtures/golden/`.
