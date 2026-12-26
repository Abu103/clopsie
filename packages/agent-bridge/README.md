# @clopsie/agent-bridge

PC-side MCP stdio server and pinned Link-TLS client for the Clopsie Agent Bridge v1 contract (`docs/contracts/agent-bridge-v1.md`), including the v1.2 capability-gated actions and the Eye v1 layer for low-turn phone observation and control.

It gives an MCP-capable AI agent cached accessibility snapshots, event-driven waits, serialized actions, JPEG screenshots, and a materialized Eye daemon (stable refs, state diffs, bounded settle actions, clips, MP4 export, and optional local question answering) from a paired Android phone instead of repeated `uiautomator dump` calls.

## Scope and honest limit

This package implements the PC side and a loopback mock of the phone side:

- Incremental J-frame codec (`kind:u8 | length:u32be | payload`, max 1 MiB JSON).
- Strict message validation with bounded nodes, events, text, screenshots, and event detail.
- TLS 1.3 client with mutual certificates and pinned peer certificate fingerprints, reusing `@clopsie/link-core` identity, TLS, fingerprint, peer store, ADB, and transport health helpers.
- ADB loopback and LAN endpoint candidates with Link-style latency/failure scoring and failover.
- Per-peer cache: latest resolved snapshot, diff application, 500-event ring buffer by default, latest JPEG screenshot.
- Event-driven `wait_for_change(sinceSeq, timeoutMs)` resolved by incoming frames, never by device polling.
- Serialized per-peer action queue with `action.result` id correlation and ref validation against the latest tree before sending.
- Eye v1 daemon per peer: materialized state with stable refs, state diffs, 5-minute event log, 60-second encoded-frame ring with synchronous drop-oldest backpressure, OCR cache keyed by region hash, bounded settle waits, clip/timeline transcript, MP4 export (FFmpeg 6+ external runtime or injected encoder), and optional local ask provider.
- Minimal hand-rolled MCP JSON-RPC stdio server with two profiles: `weak` (default) exposes 9 `phone_*` tools, and `full` keeps all 24 tools (14 bridge tools including the local kill switch, 9 Eye tools including `eye_ask` and `eye_video`, and the shared `phone_run` script tool).
- Loopback mock phone bridge and Vitest unit tests.

**The Android accessibility service is not in this package.** It is a separate future session in the Android app. The mock bridge is test-only. A real phone will not answer on port 47924 until the Android side implements the phone side of the contract described below (including the Eye v1 additions).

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
- `CLOPSIE_BRIDGE_PROFILE` selects the MCP tool surface: `weak` (default, 9 `phone_*` tools for small models) or `full` (all 24 bridge, Eye, and script tools, including raw-ref workflows, `eye_ask`, and `eye_video`). Any other value fails startup with a clear message instead of silently changing the surface.
- `CLOPSIE_BRIDGE_SENSITIVE_PACKAGES` overrides the sensitive-package denylist as a comma-separated list (an empty value disables the guard; unset keeps the default package-manager, permission-controller, and Settings list).
- `CLOPSIE_EYE_OUTPUT_DIR` overrides where `eye_video` writes generated MP4 files. Default is `<OS temp>/clopsie-eye-exports`.
- `CLOPSIE_FFMPEG` overrides the `ffmpeg` executable name or path used by `eye_video`.
- `CLOPSIE_EYE_ASK_URL` + `CLOPSIE_EYE_ASK_MODEL` (optional, plus optional `CLOPSIE_EYE_ASK_API_KEY`) configure the optional local OpenAI-compatible `eye_ask` provider in the MCP server. The URL must be loopback (`localhost`, `127.0.0.1`, or `::1`); no hosted model calls are made. Without these variables `eye_ask` uses the built-in deterministic `local-extractive` provider (no network).
- OCR is an optional PC-side provider seam (`AgentBridgeOptions.eye.ocrProvider` / `EyeOptions.ocrProvider`). The default provider is `none`; accessibility text and frames still work, and `eye_clip` OCR is empty until a local provider is injected. No OCR engine dependency is bundled.

## LLM-in-the-loop benchmark

`bench/` contains the task 9 LLM benchmark layer. It reuses the same task catalog, runner, driver, and end-state verifier, and adds two arms: `phone_run` (one inline Maestro-like YAML script per turn through the real `phone_run` parser and executor) and `phone_observe_act` (separate `phone_observe` and `phone_act` tools). Both arms use the same model, task order, deadlines, reset, and verifier, and default to 3 repeats per arm.

Model configuration is environment-only; no key or model id is hardcoded:

- `CLOPSIE_BENCH_API_KEY`: provider API key. Required for `--llm` live runs; set it in your shell, never in argv or chat.
- `CLOPSIE_BENCH_MODEL`: tool-calling model id supported by your OpenAI-compatible provider.
- `CLOPSIE_BENCH_BASE_URL` (optional): OpenAI-compatible base URL, default `https://api.openai.com/v1`.

With the workspace installed and `pnpm run build:core` completed, run the bench source directly with Bun (no bench compile step is needed):

```bash
bun packages/agent-bridge/bench/run.ts --llm --dry-run --json
bun packages/agent-bridge/bench/run.ts --llm --arm both --runs 3 --max-turns 30 --artifacts-dir dist/llm-bench
```

`--dry-run` and `--list` are offline and need no model env. A live `--llm` run fails before touching the phone if `CLOPSIE_BENCH_API_KEY` or `CLOPSIE_BENCH_MODEL` is missing. The default LLM task selection is the capability-tagged subset (`typing`, `multi-screen`, `failure-recovery`); `--tasks` overrides it, and `--capability` narrows the default subset. `needs_setup` and blocked tasks keep the runner's skipped semantics and are never scored as model failures. Reports persist model call counts, provider API `usage` input/output tokens, wall time, and verifier outcomes; raw scripts, model messages, and typed text are not persisted, and keys are redacted from errors.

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
2. Both sides send `hello` as their first frame (`protocol: 1`, `device`, `capabilities`). The PC advertises base v1 plus the v1.1 receive capabilities (`capture-id`, `node-package`, `snapshot-truncated`, `action-error-code`); the phone advertises `scroll`/`focus` when it accepts those actions, the v1.1 fields it can emit, and the v1.2 action capabilities (`launch-app`, `open-url`, `notification-shade`, and `ime-action` on API 30+). Unknown capabilities are ignored, and the PC never sends an action the phone did not advertise.
3. PC sends `ping` and expects matching `pong`; RTT is used for transport scoring.
4. After endpoint selection the PC sends `subscribe { includeScreenshots, maxFps, maxEvents }`.
5. The phone immediately sends a full `snapshot` (`seq` restarts at 1 per connection; no `diff`). `bridge_connect` waits for this first full snapshot before returning.

Eye v1 reuses repeat `subscribe` on the live connection: `eye_start` sends `subscribe { includeScreenshots: true, maxFps, maxEvents }` when screenshots are not already enabled, and the phone answers with a full snapshot using the next sequence number. No new wire message types are introduced.

Endpoint selection probes available ADB and LAN candidates, scores them with `StickyTransportSelector` / `TransportHealthTracker` / `chooseTransport` from `@clopsie/link-core`, keeps the best live connection, closes the others, and releases unused ADB tunnels. Preferences: `auto` (default), `adb`, or `lan`. Failures are penalized for five minutes, and reconnect after a drop can fail over to the other transport.

## MCP tools

All tools return compact text plus `structuredContent`. Tool-level failures set `isError: true` and return `{ error: { code, message, hint, reason?, details? } }` with actionable next steps. `action_failed` errors keep the phone's `action.result.code` in `reason`, so v1.2 codes get a specific hint.

### Profile: weak (default) or full

`CLOPSIE_BRIDGE_PROFILE` selects the surface. The weak profile exposes only the 9 `phone_*` tools below; the raw bridge names, `screen_snapshot`, `wait_for_change`, `eye_state`, `eye_watch`, `eye_start`, `eye_stop`, `eye_clip`, `eye_ask`, `eye_video`, and `eye_status` are hidden. Weak-profile text, hints, and tool descriptions use only the `phone_*` names (a translation layer maps hidden references), and `phone_clip` keeps the 10-second cap. The local kill switch is hidden in weak and stays an operator control (Clopsie CLI/API or the full profile); `phone_status` still reports its state. Use the weak loop: `phone_connect` -> `phone_observe` -> `phone_act` -> `phone_observe`, or `phone_run` for a bounded multi-step script. The full profile keeps the 24 tools in the tables below for existing clients and raw-ref or `eye_ask`/`eye_video` workflows. `phone_run` is available in both profiles.

| Weak tool | Wraps | Result |
| --- | --- | --- |
| `phone_devices` | `bridge_devices` | Paired phones, endpoints, transport health. Start here. |
| `phone_connect` | `bridge_connect` then `eye_start` | One call to a ready control session. All-or-nothing: if Eye fails to start, the bridge disconnects the connected device and the Eye error is returned with any cleanup failure attached. |
| `phone_observe` | `eye_state` or `eye_watch` | One shape either way: immediate `{device, state, changed:false, timedOut:false, diff:null, sinceSeq:null, sinceRevision:null, revision, seq, timestamp}`, or a bounded wait when `sinceRevision`/`timeoutMs` is supplied (default 15000, max 60000). Both paths return the same top-level keys. |
| `phone_act` | `eye_act` | One action tool (all 13 actions) with settle and returned state. A v1.2 action the phone did not advertise returns `unsupported` without sending (shared capability gate for `eye_act` and `phone_act`). |
| `phone_screenshot` | `screenshot` | One fresh JPEG image block plus metadata. |
| `phone_clip` | `eye_clip` (1-10 s, 1-4 keyframes) | Recent keyframes, OCR, transcript, timeline, and state; no video or FFmpeg. |
| `phone_status` | `bridge_status` + `eye_status` | One status line and `{bridge, eye}` structured content. An Eye error is reported inline, not thrown. |
| `phone_disconnect` | `eye_stop` then `bridge_disconnect` | One teardown call; ignores `eye_not_started` and still closes the bridge. |
| `phone_run` | `eye_state` / `eye_watch` / `eye_act` per step | Bounded Maestro-like YAML script (open, tap, type, wait, expect); checks state between steps, stops at first failure by default, and supports `dryRun`. |

### Full-profile bridge tools (14)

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
| `bridge_status` | none | Server identity/fingerprint, state dir, ADB availability, paired devices, active connections, cached state and transport health, plus kill-switch state, PC rate limit, sensitive packages, and action-audit status. |
| `bridge_disconnect` | `device?` | Closes one connection or all, releases ADB tunnels, stops attached Eye daemons. |
| `bridge_kill_switch` | `action?` (`engage` \| `release`, default `engage`), `reason?` | Engage: blocks every further action and new control connection, disconnects active sessions, and returns the disconnected devices. Release: allows control again without reconnecting. State is shown in `bridge_status`. |

### Full-profile Eye tools (9)

| Tool | Parameters | Result |
| --- | --- | --- |
| `eye_state` | `device?` | Current materialized state: `seq`, `timestamp`, `revision`, `app{package,title}`, `screen`, `focused`, `visibleText[]`, `interactive[]` with stable `ref` + current `phoneRef`, `ocrText[]`, `ocrRegions[]`, `frame`, `nodeCount`, `truncated`. |
| `eye_watch` | `device?`, `sinceSeq?` or `sinceRevision?`, `timeoutMs?` (default 15000, max 60000) | Event-driven wait for the next change; returns `{changed, timedOut, sinceSeq, sinceRevision, seq, revision, timestamp, state, diff}`. Omit cursors to wait for the next revision; returns immediately when the cursor is already behind. |
| `eye_act` | `device?`, `action` (`tap`/`longPress`/`swipe`/`type`/`scroll`/`focus`/`back`/`home`/`recents`/`launchApp`/`openUrl`/`notificationShade`/`imeAction`), `ref?` or `x`,`y`, swipe `x1`,`y1`,`x2`,`y2`, `text?`, `durationMs?`, `direction?`, `package?`, `url?`, `mode?`, `settleTimeoutMs?` (50-10000, default 1000) | Resolves stable ref, performs the action, waits for settle (default quiet 100 ms), and returns the action result plus `settled`, `timedOut`, `changed`, `diff` from before the action to final state, and final `state`. v1.2 actions are capability gated: `launchApp` (`package`), `openUrl` (`url`), `notificationShade` (`mode` = `open`/`dismiss`), and `imeAction` (no fields). |
| `eye_clip` | `device?`, `seconds?` (1-60, default 10), `maxKeyframes?` (1-16, default 4), `includeFrames?` (default true) | Clip of last N seconds: keyframes (JPEG base64 + metadata), OCR regions/text, transcript, timeline (events/actions/state/OCR/frame markers), and current state. MCP adds keyframes as `image` blocks and strips `dataBase64` from `structuredContent`. |
| `eye_video` | `device?`, `seconds?` (1-60, default 10), `fps?` (1-10, default 5), `includeData?` (default true) | Exports an MP4 of the last N seconds (`seconds*fps <= 300`) to the configured output directory and returns path, size, SHA-256, dimensions, frame count, duration. Embedded bytes (<= 16 MiB) are an MCP `resource` block (`video/mp4` blob); larger files only return the path and `dataOmitted`. Requires FFmpeg 6+ on PATH / `CLOPSIE_FFMPEG` or an injected encoder. |
| `eye_ask` | `device?`, `question` (1-2000 chars), `timeoutMs?` (100-30000, default 5000) | Answers over the current materialized state using the built-in local extractive provider or the optional loopback OpenAI-compatible model. Returns `{question, answer, provider, model, elapsedMs, seq, revision}`. |
| `eye_status` | `device?` | Daemon lifecycle and counters: running state, uptime, event log stats, frame ring stats, OCR provider/cache/pending/dropped stats, stable refs, ask provider/model, video encoder/output dir. Works while stopped. |
| `eye_start` | `device?`, `maxFps?` (1-60) | Starts the Eye daemon for the connected phone, enables screenshot streaming if needed, seeds from bridge cache, triggers one seed capture if the ring is empty. Idempotent; requires `bridge_connect` first. |
| `eye_stop` | `device?` | Stops the Eye daemon for one or all phones, clears its buffers and waiters; the bridge connection stays open. |

### `phone_run` script tool (weak and full)

`phone_run` runs a bounded Maestro-like YAML subset on the connected phone and checks the latest materialized Eye state between steps. It uses only the existing Eye actions and state, with no new wire messages, and is available in both `weak` and `full` profiles.

| Parameter | Type | Meaning |
| --- | --- | --- |
| `script` | string, required | Inline YAML script. Max 32 KiB UTF-8 and 50 steps. |
| `device?` | string | Paired device id or name. |
| `dryRun?` | boolean (default false) | Parse and validate only; returns planned steps without touching the phone or needing a connection. |
| `stopOnFailure?` | boolean (default true) | Stop at the first failed step. When false, remaining steps still run and `ok` stays false. |
| `maxSteps?` | integer 1-50 (default 50) | Maximum allowed steps. |

Accepted YAML subset: a block list of steps (`- ...`), an optional top-level `appId: com.example.app` header (used by a bare `- launchApp`) and optional `---` separator; `#` comments (line or trailing outside quotes); blank lines; single or double quoted scalars (double-quoted uses JSON escapes); and unquoted scalars. Not supported: flow style (`{...}`, `[...]`), tabs for indentation, nested maps, anchors/aliases, multi-document files, or any command outside the five families. Command names match case-insensitively but are documented in canonical Maestro spelling. Unknown commands are rejected with the accepted command list in the hint.

Exactly five command families:

| Family | Accepted names | Forms | Maps to |
| --- | --- | --- | --- |
| `open` | `open`, `launchApp`, `openLink` | `- launchApp` (uses `appId`), `- launchApp: com.example.app`, `- open:` with `package:` or `url:`, `- open: <package-or-http-url>`, `- openLink: https://...` | v1.2 `launchApp` (`package`, validated dotted package) or `openUrl` (`http`/`https` only, validated URL). Capability gated: an older phone returns `unsupported` before sending. |
| `tap` | `tapOn`, `tap` | `- tapOn: "Save"`, `- tapOn:` with exactly one of `text:`, `contains:`, `id:`, `ref:`, `x:` + `y:`, or `point: "x,y"` / `point: "50%,50%"` | `tap` action. `text` (or the inline value) matches an interactive node label/text exactly (case-sensitive); `contains: "<substring>"` or `text:` with `contains: true` enables substring matching. Multiple interactive matches fail the step with `ambiguous_target` and list the candidate labels. `id` matches a current stable or wire ref; `ref` goes straight to the existing ref resolution; coordinates use screen pixels or percentages of the latest state screen. |
| `type` | `inputText`, `type` | `- inputText: "hello"`, `- type: "hello"`, or a `text:` field | `type` action into the focused field. Typed text is never echoed in step details, results, or the audit log (only byte count plus `text redacted`). |
| `wait` | `wait`, `extendedWaitUntil` | `- wait: 5000` or `- wait:` with `timeout:`/`timeoutMs:` (wait for a state revision change); `- wait: "Done"`, `- wait:` with `visible:` or `notVisible:` (plus optional timeout); `- extendedWaitUntil:` with `visible:`/`notVisible:` and `timeout:`; `contains:` for substring matching | Event-driven `eyeWatch` against `sinceRevision` (no polling), bounded by timeout (default 5000 ms, max 60000 ms). The deadline controls the wait even on a busy screen with many advancing revisions; a watch result that does not advance the revision ends the wait early. Text waits match `visibleText` exactly (case-sensitive) by default; `contains: "<substring>"` or `visible:`/`notVisible:` with `contains: true` opts into substring matching. `visible` is satisfied when one or more visible texts match; `notVisible` is satisfied when zero matching texts are visible. Wait never fails with `ambiguous_target`. |
| `expect` | `assertVisible`, `assertNotVisible`, `expect` | `- assertVisible: "Done"`, `- assertNotVisible: "Error"`, `- assertVisible:` / `- assertNotVisible:` with `text:`, `- expect:` with `visible:` or `notVisible:`; `contains:` for substring matching | Checks the latest state `visibleText` (case-sensitive exact match by default; substring only with `contains: "<substring>"` or `contains: true`). Positive assertions (`assertVisible`, `expect: visible`) pass when one or more visible texts match; negative assertions (`assertNotVisible`, `expect: notVisible`) pass only when zero matching texts are visible and never fail with `ambiguous_target`. A mismatch fails the step with an actionable hint. |

Example script:

```yaml
appId: com.example.app
---
- launchApp
- openLink: "https://example.com/path?q=1"
- tapOn: "Search"
- inputText: "hello world"
- extendedWaitUntil:
    visible: "Done"
    timeout: 5000
- assertVisible: "Done"
- assertNotVisible: "Error"
```

Explicit fields and coordinate tap example:

```yaml
- open:
    package: com.example.app
- tapOn:
    id: e2
- tapOn:
    point: "50%,50%"
- tapOn:
    x: 120
    y: 400
- type:
    text: "secret"
- expect:
    notVisible: "Loading"
```

Text matching for `tap`, `wait`, and `expect` is exact (case-sensitive) by default. A `tap` with no matching interactive node fails with `target_not_found`; a `tap` with several matching interactive nodes fails with `ambiguous_target` and lists the candidate labels or texts instead of picking one. `wait` and `expect` never fail on ambiguity: `visible`/`assertVisible` pass when one or more visible texts match, and `notVisible`/`assertNotVisible` pass only when zero matching texts are visible. Opt into substring matching only with an explicit `contains:` field:

```yaml
# Exact by default: taps "Delete", never "Delete all"
- tapOn: "Delete"
# Substring target shorthand
- tapOn:
    contains: "Delete"
# Boolean modifier with a text field
- tapOn:
    text: "Delete"
    contains: true
# Substring wait/assert (visible by default; use notVisible also for not-visible)
- extendedWaitUntil:
    contains: "sent"
    timeout: 5000
- assertVisible:
    contains: "sent"
- assertNotVisible:
    notVisible: "sent"
    contains: true
```

`contains: false` keeps exact matching. Multiple substring matches still fail `tap` with `ambiguous_target` and list the candidates; `wait` visible and `expect` visible pass when one or more texts match.

A `tap` step whose target is text, `id`, or `ref` retries once when the action is refused with `stale_ref` and was not executed: either a local pre-send ref resolution/validation error (`stale_ref`) or a phone `action.result` refusal with code `stale_ref` (`action_failed` with reason `stale_ref`). Before the single retry, `phone_run` re-reads Eye state and resolves the target again against the fresh state. It never retries a timeout or an unknown result (for example a missing `action.result`), never retries other action errors, and reports the failure without another attempt if the retry also fails. The step detail notes `retried after stale_ref` when a retry happened.

Output is compact text plus `structuredContent`: `{ ok, dryRun, stopOnFailure, stepsRun, steps: [{ index, command, ok, detail }], failedStep?, revision?, seq?, state?, error? }`. `index` and `failedStep` are 1-based, `command` is the canonical family, and `state` is a compact final summary `{ revision, seq, app{package,title}, screen{width,height}, focused, interactiveCount, visibleTextCount, visibleText[<=25], truncated }`. `error` is `{ code, message, hint, reason?, stepIndex? }`.

- `dryRun` plans steps with `stepsRun: 0`, no state/revision, and never touches the phone.
- Script parse and argument errors are standard tool errors (`isError: true`, `{ error: { code, message, hint } }`). Step failures return `isError: true` with the partial `phone_run` shape above and stop at the first failure by default; `stopOnFailure: false` continues and keeps `ok: false`.
- Safety reuse: every step action still goes through the existing action validation, capability gate, kill switch, sensitive-package guard, per-device rate limit, and local audit log. URL targets are redacted to origin in step details and output, typed text stays redacted, and no new runtime dependency or wire message is added.

`device` accepts paired device id, name, or fingerprint. When exactly one phone is connected (or paired for `bridge_connect`), `device` can be omitted. Eye state/act/clip/video/ask require `eye_start`; `eye_status` and `eye_stop` work while stopped.

## Live driver bridge port

`createLiveDriverPort(bridge, { device?, maxEvents? })` adapts a connected `AgentBridge` session for the agent-vision `LiveDriver`:

- `subscribe({ includeScreenshots, maxFps, maxEvents? })` rejects `maxFps` above 3 (the JPEG-in-JSON live cap), saves the previous subscription, and sends a repeat `subscribe`.
- `onMessage(handler)` forwards resolved snapshot/event/screenshot updates as `LiveIngest`-shaped bridge messages.
- `act(action)` maps the validated driver action to a wire action and sends it through `AgentBridge.act`, which keeps the capability gate, kill switch, sensitive-package guard, rate limit, and audit choke point. Bridge refusals return `{ ok: false, code, reason?, message }` so the driver propagates the phone's code.
- `unsubscribe()` restores the previous subscription so screenshot streaming does not stay on after a live session stops.

The underlying `AgentBridge` helpers are also public: `getSessionSubscription`, `setSessionSubscription`, `addSessionListener`, and `act`.

## PC safety controls

Every action (bridge tools and `eye_act`) passes one choke point in `AgentBridge` before it is queued: kill switch, sensitive-package guard, per-device rate limit, then the audit log. Refusals throw actionable errors (`kill_switch`, `package_denied`, `rate_limited`) and are audited too.

- **Action audit log:** append-only JSONL at `<state dir>/audit/actions.jsonl` (mode 0600, directory 0700). Each action writes a `sent` entry and a `result` entry with the same correlation id: timestamp, device id/name, action name, target ref or coordinates, and result code (plus the phone-side code when available). `type` actions record only `textBytes`; typed text, passwords, and screenshot bytes are never written. v1.2 actions record the launch package, the shade mode, and only the URL origin (path, query, and fragment are never written). The file rotates at `maxBytes` (default 1 MiB) into numbered backups, keeping `maxFiles` (default 3) of them; old lines are never rewritten. Writes are asynchronous and serialized, and an audit failure appears in `bridge_status` instead of breaking control. Configure with `AgentBridgeOptions.audit` (`enabled`, `dir`, `maxBytes`, `maxFiles`).
- **Kill switch:** `bridge_kill_switch` (or `AgentBridge.engageKillSwitch`) sets the local switch, disconnects every active control session, rejects pending actions, and blocks actions, new connections, and Eye control until `releaseKillSwitch`. It is in-memory (a restart starts released) and is always visible in `bridge_status.killSwitch` and weak `phone_status`. In the weak profile it stays hidden as the operator's control; weak hints point the operator to the Clopsie CLI/API or the full profile.
- **Per-device rate limit:** token bucket per paired device, default 10 actions/s with burst 20 (`AgentBridgeOptions.rateLimit: { perSecond, burst }`, `false` disables). It is defense in depth on top of the phone's own limit; refusals include `retryAfterMs`.
- **Sensitive-package guard:** by default actions are refused while the current snapshot (or the target node, when the phone advertises `node-package`) belongs to `com.android.packageinstaller`, `com.google.android.packageinstaller`, `com.android.permissioncontroller`, `com.google.android.permissioncontroller`, or `com.android.settings`. A `launchApp` target package is also checked, even when the current screen is elsewhere. `back`, `home`, and `recents` stay allowed as the way out. Override with `AgentBridgeOptions.sensitivePackages` or `CLOPSIE_BRIDGE_SENSITIVE_PACKAGES` (empty disables).

Audit, kill switch, limit, and denylist state are exposed only through `bridge_status` and local files: there is no network endpoint for them.

## Eye daemon behavior

- **Materialized state:** derived from every resolved snapshot plus `focus`, `window`, `content`, `text`, and `scroll` events. `EyeState.revision` is a monotonic Eye revision starting at 1; duplicate snapshots that produce no change do not advance it or wake waiters. State fields: `app{package,title}`, `screen`, `focused` node, ordered deduplicated `visibleText`, `interactive` node summaries, OCR text/regions, latest frame metadata, `nodeCount`, `truncated`.
- **Stable refs:** `e1`, `e2`, ... are assigned monotonically and never reused for a new node while a daemon runs. A node keeps its stable ref across snapshots by matching the current wire ref (same package/role/parent) and then by structural key (`package`, stable parent, role, bounds), preferring equal label/text. Actions resolve a stable ref (or a current wire ref) to the latest phone wire ref before the existing session validation and send. Removed nodes fail with `stale_ref`.
- **Diffs:** `eye_watch` and `eye_act` return `{baseSeq, seq, baseRevision, revision, timestamp, changed, appChanged, app, screenChanged, screen, focus, added[], removed[], updated[], visibleText, ocrText, events[]}`. `updated[].changes` lists `role`, `label`, `text`, `parent`, `bounds`, and/or `flags`.
- **Five-minute event log:** default window 300,000 ms, max 5,000 entries; time+count eviction. Timeline kinds: `event`, `action`, `state`, `ocr`; `eye_clip` adds `frame` markers. Summaries are capped at 500 chars. Typed text is recorded only as byte count plus `text redacted`; event details redact password/secret/token/pin-like keys and `text`/`value` payloads of text events.
- **60-second encoded-frame ring:** default 60,000 ms window, max 600 frames and 24 MiB. Frames are inserted synchronously on screenshot arrival; oldest frames are evicted by age, count, and byte budget. An oversized frame is dropped without throwing. Screenshot ingestion never awaits OCR or encoding, so backpressure drops old frames and never blocks the phone read loop.
- **OCR cache:** keyed by region hash `SHA-256("clopsie-eye-ocr-v1\0" + width x height + "\0" + bounds + "\0" + bytes)`, LRU max 256, with `hits`/`misses`/`evictions`/`coalesced` stats. Empty results are cached; provider failures are not. OCR runs asynchronously over the newest full frame with at most one pending latest frame (intermediate frames dropped, counted in `ocr.droppedFrames`); OCR changes advance Eye revision and appear in state/diffs/clips. Blocks are normalized to max 64 blocks of 4096 chars.
- **Settle semantics (`eye_act`):** base state/revision/seq are captured before the action. After `action.result ok`, Eye waits up to `settleTimeoutMs` for a meaningful revision after base; once seen, it waits for `quietMs` (default 100 ms, bounded 5-500) of no further meaningful revision, bounded by the same deadline. Result: `settled: true` only when quiet completed after changes; no change by timeout gives `settled: false, timedOut: true, changed: false, diff: null`; changes still arriving at timeout give `settled: false, timedOut: true, changed: true` with the partial cumulative diff. Action failures reject as `action_failed` without settling. `eye_wait`/`eye_act` waiters are event-driven; no polling.
- **Clip:** distinct consecutive frame hashes are evenly sampled down to `maxKeyframes` (first and last kept), embedded keyframe data capped at 4 MiB, OCR regions/text collected in the window, timeline sorted chronologically and capped at 200 (latest kept), transcript is `[+offset] kind: summary`.
- **Video:** samples `seconds * fps` ticks (newest frame at or before each tick), encodes via FFmpeg 6+ without a shell (`libx264` with `mpeg4` fallback), validates the output (`ftyp` header, size <= 32 MiB, 20 s timeout), writes only generated names inside the fixed output directory, sets mode 0600 where supported, and prunes old generated exports to the newest 8. No phone-supplied paths are used.
- **Ask:** default `local-extractive` provider is deterministic and offline; optional `OpenAiCompatibleEyeAskProvider` is restricted to loopback and `/chat/completions`, sends only a compact bounded state summary (<= 12,000 chars) plus the question, never logs API keys, caps responses at 512 KiB, and maps failures to `model_unavailable` / `timeout`. Questions max 2000 chars; answers max 4000 chars.

### Lifecycle and error mapping

`bridge_connect` must run before `eye_start`. `eye_start` is idempotent for the same live connection and seeds from the bridge cache. `eye_stop`, `bridge_disconnect`, reconnect, session drop, and bridge close stop the daemon, clear buffers, stop timers/OCR state application, and reject pending watchers (`eye_not_started` on stop, `connection_closed` on session loss).

Actionable error codes: `invalid_argument`, `not_paired`, `unreachable`, `permission_denied`, `stale_ref`, `timeout`, `not_connected`, `connection_closed`, `protocol_error`, `fingerprint_mismatch`, `action_failed`, `adb_unavailable`, `no_snapshot`, `remote_error`, `state_error`, `internal_error`, plus Eye codes:

- `eye_not_started`: call `bridge_connect`, then `eye_start`.
- `no_frames`: call `eye_start` so screenshots stream, wait for frames, or use a wider window (up to 60 s).
- `video_unavailable`: install FFmpeg 6+ on PATH (or set `CLOPSIE_FFMPEG` / inject an encoder), or use `eye_clip`.
- `model_unavailable`: check the configured local eye_ask provider/model or use the built-in extractive provider.
- v1.2 action codes `app_not_found`, `not_launchable`, `invalid_url`, `no_handler`, `no_ime_target`, and `unsupported` arrive as `action_failed` with the code in `reason` (or as `unsupported` from `phone_act` when the phone did not advertise the capability) and carry a specific hint.

- Phone `error` codes `unpaired`, `not_paired`, `permission_denied`, `forbidden`, `unauthorized` map to `permission_denied`.
- Link `fingerprint_mismatch` maps to `fingerprint_mismatch`; `tls_timeout` maps to `timeout`; `adb_*` maps to `adb_unavailable`; peer store/identity failures map to `state_error`.
- `action.result { ok: false, error }` rejects with `action_failed`; a matching `id` is required. Unknown result ids and invalid frames are protocol errors and close the connection.

## Performance targets and measurements

Targets with the loopback mock bridge:

- Local materialized query under **10 ms**.
- `eye_act` round trip **100-300 ms** on loopback (including the default 100 ms settle quiet window).
- **One to two model turns** per instruction (turn 1 `eye_state` to see stable refs, turn 2 `eye_act` returns settled diff/state; a direct `eye_act` with an already known stable ref is one turn).

Methodology (`test/eye-perf.test.ts`, runs in CI with `pnpm --filter @clopsie/agent-bridge test`; Node prints one `EYE_PERF {...}` JSON line):

- Mock bridge over loopback TLS 1.3 (`MockBridge`), `AgentBridge` connected, Eye started, production defaults (`settleQuietMs = 100`, `settleTimeoutMs = 1000`), no injected sleeps.
- Local query: 25 warm-up + 250 synchronous `eye_state` calls, wall-clock `performance.now()`; 5 warm-up + 50 local extractive `eye_ask` calls.
- Action round trip: 8 `eye_act` `tap` calls with stable ref `e2`; the mock `actionHandler` pushes a label diff on `n2` before returning `action.result`; timer includes TLS action, diff materialization, quiet window, and final state clone. Average must stay <= 300 ms and local p95 < 10 ms.
- Model turns: scripted policy for "tap Save and confirm the label changed" counts Eye tool calls: `eye_state` -> `eye_act` = 2 turns; direct `eye_act` with a known ref = 1 turn.
- Measured values from the loopback mock CI run (mock-derived: the `eye_act` figure mainly measures the configured 100 ms quiet window, not a phone; see `docs/contracts/agent-bridge-v1.md` Eye v1 section). No on-device A03 latency or fps evidence exists yet (issues #58 and #68):

- Measured on GitHub Actions (`ubuntu-latest`, Node v24.24.0) in run 50458662920 (`EYE_PERF` line in `test/eye-perf.test.ts`):

| Metric | Target | Measured on mock loopback (ubuntu-latest, Node 24) |
| --- | --- | --- |
| `eye_state` local query (250 calls) | < 10 ms | avg 0.003 ms, p50 0.003 ms, p95 0.004 ms, max 0.019 ms |
| local extractive `eye_ask` (50 calls) | < 10 ms | avg 0.011 ms, p50 0.008 ms, p95 0.028 ms, max 0.065 ms |
| `eye_act` loopback round trip (8 calls, 100 ms quiet) | 100-300 ms | avg 106.27 ms, p50 100.90 ms, p95 143.56 ms, min 100.86 ms, max 143.56 ms (within target) |
| model turns per instruction | 1-2 | 2 (discover + act), 1 (known stable ref) |

## Wire details clarified for v1

The frozen contract leaves the diff and swipe field shapes open. This implementation uses:

- Full snapshot: omit `diff`; `nodes[]` is the complete tree.
- Diff snapshot: include `diff: { baseSeq, removed: string[] }`; `nodes[]` contains only upserted (new or changed) nodes. Apply against a cached snapshot whose `seq === baseSeq`: delete `removed` refs, then upsert `nodes` by `ref` preserving existing order for replaced refs and appending new refs. A missing base is `snapshot_diff_without_base`; a mismatched base is `snapshot_diff_mismatch` (protocol error, connection closed).
- `tap` / `longPress` action: `ref` OR numeric `x`,`y`. `longPress` may include `durationMs` (1-60000).
- `swipe` action: `x: [x1, x2]`, `y: [y1, y2]`, optional `durationMs`.
- `type` action: `text`, optional `ref`.
- `back` / `home` / `recents`: no coordinates or text.
- `screenshot` has no correlation id in v1; the PC resolves pending `capture` requests FIFO as screenshots arrive, and keeps only the latest JPEG per peer. With the v1.1 `capture-id` capability, a capture response echoes `captureId`; the PC prefers the matching in-flight request, rejects a mismatched id as `protocol_error` (`capture_id_mismatch`), and falls back to FIFO when the field is absent.
- v1.1 additions are capability gated on both hello messages: `scroll`/`focus` actions, `screenshot.captureId`, `snapshot.truncated`, node `package`, and `action.result.code`/`elapsedMs`. Unknown capabilities are ignored, absence means unsupported, and non-advertised fields remain unknown keys (strict `protocol_error`). `action.result.code` is normalized to one of `stale_ref`, `password_refused`, `secure_window`, `own_app_refused`, `locked`, `busy`, `failed`, `app_not_found`, `not_launchable`, `invalid_url`, `no_handler`, `no_ime_target`, or `unsupported`; unknown codes degrade to `failed` without throwing.
- v1.2 actions are capability gated on the phone hello (`launch-app`, `open-url`, `notification-shade`, `ime-action`). The PC validates the closed field shapes before sending: `launchApp` accepts only `package` (1-255 chars, dotted Android package name), `openUrl` only `url` (1-2048 chars, absolute `http`/`https`, non-empty host, no userinfo, whitespace, control characters, or backslash), `notificationShade` only `mode` (`open` or `dismiss`), and `imeAction` no fields. Unknown fields, a wrong package/URL, and an invalid mode are rejected as `invalid_argument` by the PC and as a fatal `protocol_error` on the phone. A v1.2 action result carries `error.reason` on the PC so the hint is specific; `unsupported` means the phone's Android version lacks the action (API 31+ for shade dismiss, API 30+ for the IME action).
- `openUrl` is never echoed in full: the action timeline and audit log record only `openUrl <origin> (path/query redacted)`, so tokens or personal data in the path, query, or fragment never reach logs or model context. The phone never logs the URL.
- Sequence numbers are monotonic non-decreasing per connection across snapshots, events, and screenshots. `wait_for_change` triggers only on snapshot/event changes with `seq > sinceSeq`. Reconnect resets sequence tracking, clears cached snapshot/events/screenshots, and requires a fresh full snapshot.
- Repeat `subscribe` (Eye v1): updates `includeScreenshots`, `maxFps`, and `maxEvents` on the live connection and makes the phone send a fresh full snapshot using the next sequence number.
- `event.detail` is any JSON value up to 8 KiB serialized. `node.label`, `node.text`, `flags`, and `parent` are optional on input; `flags` defaults to `[]` and `parent: null` is treated as root.
- Nodes: unique refs matching `/^[A-Za-z0-9_.:-]{1,64}$/`, parent refs must exist, no cycles, bounds `[left, top, right, bottom]` with `right >= left` and `bottom >= top`.

Conformance fixtures live in `test/fixtures/agent-bridge-v1.json` and are consumed by the unit tests; Android Kotlin tests should consume the same JSON file for parity.

## Limits and security

- Frame kind must be `J` (`0x4a`); payload length is checked against 1 MiB before waiting for the body. Fatal UTF-8 and JSON parsing; unknown fields are rejected; invalid frames close the connection.
- Snapshots: max 10,000 nodes; screen dimensions 1-32,768; bounds finite within +/-10,000,000; label 4,096 chars; text 16,384 chars; flags 32 items.
- Events: ring default 500, max configurable 5,000; detail max 8 KiB; truncated reads are reported.
- Actions: text max 16 KiB UTF-8; refs validated against latest tree; coordinates validated inside latest screen; durations 1-60,000 ms. v1.2 inputs are bounded: launch package 1-255 chars against `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`, URL 1-2048 chars restricted to absolute `http`/`https` with a host and no credentials, whitespace, control characters, or backslash, and shade mode `open`/`dismiss`.
- Screenshots: base64 JPEG only, checked for JPEG SOI bytes and frame size; kept in memory only, one per peer; never written to disk. Eye keeps up to 24 MiB / 600 frames / 60 s in memory.
- Eye state caps: 300 interactive nodes, 200 visible-text items / 32 KiB, label 512, text 1024, 100 OCR text items / 32 KiB, 64 OCR blocks / 4096 chars per region; `truncated` reports clipping. Eye event log cap 5,000 entries / 5 min; timeline summaries <= 500 chars.
- Eye video: generated files only under the fixed output directory (`CLOPSIE_EYE_OUTPUT_DIR` or OS temp), sanitized/random file names, resolved-path containment check, `ftyp` validation, max 32 MiB video, max 16 MiB embedded base64, 20 s encode timeout, no shell, no phone-supplied paths. FFmpeg 6+ is an external runtime dependency (same family as the Windows CLI), not an npm dependency.
- Eye ask: local state only; default provider has no network; optional provider is restricted to loopback HTTP(S) and `/chat/completions`; API keys are only placed in the Authorization header and never logged. OCR/ask outputs are bounded and sanitized.
- Redaction: typed action text content is never stored in Eye timelines/transcripts (byte count + `text redacted` only); password/secret/token/pin-like event detail keys and text-values on text events are redacted in timelines; `openUrl` summaries and audit targets keep only the URL origin, and phone-supplied `action.result.error` text is never propagated for `openUrl` (only the closed code and a fixed message reach MCP errors, timelines, and transcripts).
- No phone-supplied paths are ever used. The only state writes are the fixed `device.json` under the Link state dir with atomic mode 0600 writes, the append-only action audit JSONL (and its rotated backups) under the state dir, plus generated Eye video files under the fixed video output directory (mode 0600 where supported). OCR results/state stay in memory.
- No telemetry, ads, or Clopsie hosted-service calls. Network access occurs only on explicit connect/action/capture requests to the paired phone endpoint and, when configured with a loopback `CLOPSIE_EYE_ASK_URL`, to that local model server.
- No new third-party dependencies were added; the only dependency is the workspace `@clopsie/link-core`. Dev dependencies match the repo baseline (TypeScript, Vitest, `@types/node`). FFmpeg is an optional external runtime for `eye_video`.

## Mock phone bridge

`MockBridge` in `src/mock-bridge.ts` is test-only: it is not part of the public entry (`src/index.ts`) and is exposed only through the `@clopsie/agent-bridge/testing` subpath. It listens on loopback (`127.0.0.1`, ephemeral port by default) with Link TLS 1.3 mutual certificates, refuses a non-loopback bind unless `pairedClientFingerprints` is set, and implements:

- `hello`, `ping`/`pong`, repeat `subscribe` with immediate full snapshot.
- `updateSnapshot` (full broadcast), `pushDiff` (diff broadcast), `pushEvent`, `pushScreenshot`, `pushError`.
- `capture` -> one JPEG screenshot.
- `action` -> configurable `actionHandler`, records `receivedActions`, tracks `maxConcurrentActions`, replies `action.result` with matching id.
- Optional `pairedClientFingerprints` allowlist; unpaired clients receive `error` `unpaired` after hello.
- `dropConnections` to simulate link loss and `close()` to stop.

`test/bridge.test.ts` covers full connect/cache/diff/wait/action/capture/error/reconnect/ADB-LAN selection and failover flows against this mock. Unit tests cover framing, validation, cache/diff/ref/event/screenshot state, error mapping, and MCP stdio handling. Eye tests:

- `test/eye-state.test.ts`: state materialization, focused/window events, stable refs across diffs/renumbering, ref non-reuse, truncation, diffing.
- `test/eye-ring.test.ts`: frame ring age/count/byte eviction and backpressure, 5-minute event log eviction, OCR region-hash cache hits/misses/LRU/coalescing/error handling.
- `test/eye-daemon.test.ts`: settle semantics (change, quiet reset, no-change timeout, continuous-change timeout, failure, stale refs, stable ref resolution, redaction), watch, OCR integration, clip, video export/validation, local and loopback model ask providers.
- `test/eye-integration.test.ts`: `eye_start`/`eye_state`/`eye_watch`/`eye_act`/`eye_clip`/`eye_ask`/`eye_status`/`eye_stop` lifecycle over the mock bridge, OCR cache over the daemon feed, disconnect/reconnect cleanup, and all nine Eye MCP tools including image/video content and error mapping.
- `test/eye-perf.test.ts`: local query, action round trip, and model-turn measurements printed as `EYE_PERF {...}` in CI logs.
- `test/v12.test.ts`: v1.2 wire constants and validation, capability gating, package/URL policy tables, mock round trips for the four new actions, and reason-aware hints.
- `test/mcp-profile.test.ts`: weak profile is exactly the 9 `phone_*` tools with `eye_ask`/`eye_video`/raw names absent, full profile is 24, `phone_run` schema is present in both profiles, `phone_connect` starts Eye and uses the connected device id with cleanup-failure reporting, `phone_observe` exact key parity between state and watch, shared v1.2 capability gate on `eye_act`/`phone_act`, weak text/hints free of hidden names and the 60 s cap with the kill switch as operator control, merged `phone_status`, tolerant and non-tolerant `phone_disconnect`, URL phone-error redaction in MCP errors and clip timelines, and phone action codes mapped to reasons and hints.
- `test/phone-run.test.ts`: `phone_run` YAML subset parser (five families, aliases, tap targets, exact-by-default and `contains:` matching, waits, comments, malformed YAML, bounds and unknown commands), execution over the loopback mock bridge (all five commands, exact matching, tap ambiguity with `ambiguous_target` candidate lists, wait/assert visible passing on one or more matches, explicit `contains:` matching, one stale_ref retry for refused text/id/ref taps with state re-read and target re-resolution, no retry for timeouts or other errors, failure stop and `stopOnFailure`, expect mismatch, wait change/visible/timeout, URL and typed-text redaction, sensitive-package and kill-switch blocking, dry-run planning, argument validation, benchmark flow parsing, and weak-profile hidden-name checks).
- `test/eye-actions-v12.test.ts`: per-action field allowlists, exact wire construction without ref resolution, and URL path/query redaction in summaries.
- `test/safety.test.ts`: audit redaction (typed text never written, byte count only), append-only prefix preservation, rotation into bounded numbered backups, audit-failure status, kill switch (blocks actions/connect/Eye, disconnects, MCP tool, bridge_status), per-device rate limit refill, sensitive-package refusal with navigation escape, `launchApp` sensitive-package refusal with refused audit entry, and v1.2 audit target fields (`urlOrigin`, `package`, `mode`).

## What the Android accessibility service must implement next

A future Android session should add the phone side of this contract:

1. A foreground/accessible TLS 1.3 listener on port `47924` using the Clopsie Link identity and paired-peer store, accepting only paired PC certificate fingerprints (mutual TLS + pin check).
2. J-frame codec with 1 MiB cap and strict message validation matching `test/fixtures/agent-bridge-v1.json`.
3. `hello` with `protocol: 1`, device metadata, and capabilities; `ping`/`pong` nonce echo.
4. `subscribe` handling that immediately sends a full snapshot (seq 1 initially) and respects `includeScreenshots`, `maxFps`, and `maxEvents`; accept repeat `subscribe` on a live connection by updating settings and sending a fresh full snapshot with the next sequence number (Eye `eye_start` relies on this to enable screenshots).
5. Accessibility service snapshot builder producing `nodes[]` with stable refs for the snapshot lifetime, parent links, roles, labels, text, flags (`clickable`, `long-clickable`, `editable`, `focusable`, `checkable`, `checked`, `scrollable`, `enabled`, `focused`, hidden/offscreen flags), and screen bounds; coalesced updates (about 100 ms windows) emitted as full snapshots or diffs with `baseSeq`/`removed` and monotonic sequence numbers, never dropping the latest state.
6. Event stream for window, content, focus, text, and scroll changes; for Eye accuracy emit `focus` with `detail: { ref: "<wire-ref>" }` or `{ ref: null }`, and `window` with `detail: { title }` on title changes; optional JPEG screenshot streaming (on change, at most `maxFps`) when `includeScreenshots` is true.
7. `capture` screenshot response, `action` execution for `tap`, `longPress`, `swipe`, `type`, `scroll`, `focus`, `back`, `home`, `recents`, and the v1.2 `launchApp`, `openUrl`, `notificationShade`, and `imeAction` actions (including gesture dispatch and the capability advertisement), and serialized `action.result { id, ok, error? }` responses. Eye stable refs are remapped to the current wire refs on the PC, so wire refs should remain stable within diff sequences and be validated on full snapshots.
8. Permission gating: accessibility service enabled, notification/screen capture permission where needed for screenshots, and actionable phone errors (`unpaired`, `permission_denied`, `unavailable`). No new wire message types are needed for Eye v1; OCR is optional on the PC side and the phone only needs to stream snapshots, events, and JPEG screenshots.
