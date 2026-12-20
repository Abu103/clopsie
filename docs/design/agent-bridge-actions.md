# Agent Bridge v1.2: actions and a weak-model surface

Status: design proposal for issue #67. Docs only; no code is changed by this document.
This file is owned by the design session. The contract text in section 6 is written for
the parent to fold into `docs/contracts/agent-bridge-v1.md`; this document does not edit
that contract.

Ground truth read at `fa95080`:

- `docs/contracts/agent-bridge-v1.md` (wire v1, v1.1 additions, Eye v1).
- `docs/design/agent-bridge-android.md` (Android half, action resolution, security).
- `packages/agent-bridge/src/mcp-server.ts` (22 bridge tools, 13 raw + 9 Eye).
- `packages/agent-vision/src/mcp-server.ts` (6 offline vision tools).
- `android/app/src/main/java/org/clopsie/app/agentbridge/BridgeActions.kt` and
  `AccessibilityNodeSource.kt` (shipped action engine and sensor).
- `docs/plans/agent-usability.plan.md` (weak-model scope, eye_ask and eye_video deferred).

## 1. What exists today

There are 28 MCP tools in two servers: 22 in `packages/agent-bridge` and 6 in
`packages/agent-vision`. The bridge server is the phone-control surface. The vision
server is an offline analysis pipeline over AREC bundles and captured bridge frames.

### 1.1 Bridge tools (22)

Raw bridge tools (13):

| Tool | What it does | Overlap |
| --- | --- | --- |
| `bridge_devices` | List paired phones, endpoints, transport health. | None. Keep as discovery. |
| `bridge_connect` | Connect, subscribe, wait for the first snapshot. | Eye lifecycle half of `eye_start`. |
| `screen_snapshot` | Raw accessibility tree with wire refs. | `eye_state` is the materialized, stable-ref version. |
| `wait_for_change` | Wait for a raw snapshot or event with `seq > sinceSeq`. | `eye_watch` is the revision-aware version. |
| `tap`, `long_press`, `swipe`, `type_text`, `press_key` | Raw one-shot actions on wire refs or coordinates. | All are values of one `eye_act` schema. |
| `screenshot` | One fresh JPEG. | `eye_clip` returns recent keyframes. |
| `events_since` | Read the raw event ring. | Diagnostics only; `eye_watch` diff is the usable form. |
| `bridge_status` | Server, connection, transport, counters. | `eye_status` covers the daemon half. |
| `bridge_disconnect` | Close the connection, release ADB. | Eye daemon teardown is separate (`eye_stop`). |

Eye tools (9):

| Tool | What it does | Overlap |
| --- | --- | --- |
| `eye_state` | Materialized app, focused node, interactive nodes with stable `e*` refs, OCR, frame metadata. | `screen_snapshot` plus stable refs. |
| `eye_watch` | Event-driven wait on a revision or sequence. | `wait_for_change` plus materialized state and diff. |
| `eye_act` | Resolve a stable ref, act, settle, return diff and state. | The five raw action tools plus `action.result`. |
| `eye_clip` | Recent keyframes, OCR, transcript, timeline, state. | `screenshot` for stills, `eye_video` for motion. |
| `eye_video` | MP4 export from the frame ring, needs FFmpeg. | `eye_clip` for the common case. Full surface only. |
| `eye_ask` | Local extractive or loopback model answer over Eye state. | `eye_state` covers the state; extra provider failure mode. Full surface only. |
| `eye_status` | Daemon buffers, OCR, refs, ask/video providers. | `bridge_status` plus Eye counters. |
| `eye_start` | Start the Eye daemon and screenshot stream. | Lifecycle half of `bridge_connect`. |
| `eye_stop` | Stop Eye and clear buffers. | Lifecycle half of `bridge_disconnect`. |

Vision tools (6): `vision_capabilities`, `vision_arec_analyze`, `vision_bridge_analyze`,
`vision_adapter_plan`, `vision_adapter_invoke`, `vision_detail`. They analyze local
recordings or supplied frames. They do not control the phone and are not needed for the
live loop, so they stay opt-in and outside the default surface.

### 1.2 Why a weak model struggles

The surface repeats the same job three ways: raw tree and actions, Eye state and actions,
and offline vision. A weak model must choose among near-synonyms, remember two ref
namespaces (`n*` and `e*`), and chain lifecycle tools (`bridge_connect` then
`eye_start`, `eye_stop` then `bridge_disconnect`). It also sees heavyweight tools
(`eye_video`, `eye_ask`) that need extra runtimes and add failure modes but not control
capability.

## 2. Proposed default surface (8 tools)

Add an MCP server profile. The default is `weak`; `full` keeps all 22 bridge tools.
`CLOPSIE_BRIDGE_PROFILE=weak|full` selects it. An invalid value fails startup with a
clear message rather than silently changing the surface. The vision server is a separate
process and stays opt-in in both profiles.

| Weak tool | Wraps | Why it is enough |
| --- | --- | --- |
| `phone_devices` | `bridge_devices` | Discover paired phones and status. |
| `phone_connect` | `bridge_connect` then `eye_start` | One call to a ready control session; all-or-nothing. |
| `phone_observe` | `eye_state` or `eye_watch` | One observation tool: immediate state, or wait on `sinceRevision`/`timeoutMs`. |
| `phone_act` | `eye_act` | One action tool for all 13 actions, with settle and returned state. |
| `phone_screenshot` | `screenshot` | Exact current frame when pixels decide the question. |
| `phone_clip` | `eye_clip` (seconds 1-10, keyframes 1-4) | Recent activity without video/FFmpeg. |
| `phone_status` | `bridge_status` plus `eye_status` | One status line and merged structured content. |
| `phone_disconnect` | `eye_stop` then `bridge_disconnect` | One teardown call; tolerates Eye not running. |

The intended weak loop is three tools:

1. `phone_connect({device?})` returns connection and Eye state.
2. `phone_observe({sinceRevision?})` returns the current state or a bounded wait with diff.
3. `phone_act({action, ...})` acts, settles, and returns the new state.
4. `phone_observe({sinceRevision})` only when more change is expected.

`phone_connect` is all-or-nothing: if `eye_start` fails, it disconnects and returns the
Eye error, so the model never holds a half-started session. `phone_disconnect` ignores
`eye_not_started` and still closes the bridge.

`phone_observe` semantics:

- No `sinceRevision` and no `timeoutMs`: call `eye_state` and return the same shape as
  the wait path: `{device, state, changed:false, timedOut:false, diff:null,
  sinceRevision:null, revision, seq}`.
- `sinceRevision` or `timeoutMs` present: call `eye_watch` with the same cursor and a
  timeout (default 15000 ms, max 60000 ms) and return its fields unchanged.
- Both paths return the same `state` object and the same top-level field names, so a
  weak model learns one observation shape.

Only the 8 `phone_*` names are exposed in the weak profile. The raw names are hidden:
`screen_snapshot`, `wait_for_change`, the five raw action tools, `events_since`,
`eye_state`, `eye_watch`, `eye_start`, `eye_stop`, `eye_clip`, `eye_video`, `eye_ask`,
`eye_status`, and all 6 `vision_*` tools. The full profile keeps the current 22 names and
is the opt-in path for `eye_video`, `eye_ask`, and raw-ref workflows.

Naming: the `phone_` prefix makes the domain obvious and avoids collisions with
`vision_`. The full profile keeps the existing names, so no current full-profile client
breaks. The weak profile is a new surface; it does not try to preserve the old names.

Migration and contract impact: the MCP tool list is not part of the wire contract, so
this is a PC-server change only. Existing users of the 22-tool surface set
`CLOPSIE_BRIDGE_PROFILE=full`. The parent owns the README and release note. Tests that
assert 22 tools must request `full` explicitly.

## 3. New actions

All four are wire `action` values, capability gated, and run through the existing
serialized action queue. They return exactly one `action.result`; `eye_act` wraps them
with the existing settle behavior. There are no new message types, frame kinds, or
ports.

Common rules:

- The PC validates first and fails with `invalid_argument` before sending.
- The phone re-validates field shape and capability. An unknown field, an unadvertised
  action, a package or URL outside the policy, or an invalid `mode` is a fatal
  `protocol_error`, matching the current strict-validation rule. `invalid_url` covers
  only a value the platform URI parser rejects after validation.
- The existing `locked` and `own_app_refused` checks run before the new actions. They do
  not read the target app's content.
- No action accepts an explicit `ComponentName`, `Intent` extras, flags, or a raw
  `intent:` URI. The phone constructs every `Intent`.
- `elapsedMs` is measured on the phone as before.

### 3.1 `launchApp`

Wire:

```json
{"type":"action","id":"a4","action":"launchApp","package":"com.android.settings"}
```

Fields and validation:

- `package`: required string, 1 to 255 chars, at least two segments, each segment starts
  with an ASCII letter and continues with letters, digits, or underscore:
  `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`.
- No `ref`, `x`, `y`, `text`, `durationMs`, or `direction`.

Resolution and execution on the phone:

1. Refuse the own package with `own_app_refused` (the sensor reports its real package
   name, so a `.proof` clone is also refused).
2. Resolve a launcher intent with `PackageManager.getLaunchIntentForPackage(package)`.
   The manifest declares a `<queries>` entry for `MAIN`/`LAUNCHER`, so launcher apps are
   visible on API 30+. No `QUERY_ALL_PACKAGES` permission is added.
3. If `getPackageInfo` reports the package is absent, return `app_not_found`. If the
   package exists but has no launch intent, or the launch intent does not resolve,
   return `not_launchable`.
4. Check the requested package and the resolved activity package against the own package.
5. Add `FLAG_ACTIVITY_NEW_TASK` and call `startActivity`. No extras, flags, or data are
   attached. Catch `ActivityNotFoundException`, `SecurityException`, and
   `IllegalArgumentException` and return `failed` with a sanitized message.

Limits:

- Only launcher-visible apps can be launched. This is the intent allowlist: `MAIN` plus
  `LAUNCHER`. Internal activities, services, and broadcast receivers are not reachable.
- A package can be launched only if the caller knows its name. v1.2 has no app-discovery
  action. The common case, relaunching the app that was just on screen, uses
  `eye_state.app.package`. An `apps_list` action is deferred (section 9).
- Cold app start can take seconds. This is outside the 100-300 ms `eye_act` mock target;
  report it separately in the device proof.
- Android 10+ background activity start restrictions can block an activity started from
  a service on some OEM builds. An accessibility service is normally allowed, but the
  A03 proof is the gate. A blocked start does not throw; the action can return `ok` while
  `eye_act` reports no diff. Do not add a workaround in v1.2; report the OEM behavior and
  decide with the parent.

### 3.2 `openUrl`

Wire:

```json
{"type":"action","id":"a5","action":"openUrl","url":"https://example.com/path?q=1"}
```

Fields and validation:

- `url`: required string, 1 to 2048 chars.
- Absolute `http` or `https` URL with a non-empty host. Scheme is case-insensitive and
  canonicalized to lower case.
- No userinfo (`user:pass@`), no whitespace or control characters, no backslash.
- Port, path, query, and fragment are allowed. The URI parser must accept the value.
- Every other scheme is refused: `javascript:`, `file:`, `content:`, `data:`, `intent:`,
  `tel:`, `sms:`, `mailto:`, and any scheme not on the allowlist. `tel:` and `mailto:`
  are excluded because calls and messages are outside the read-only phone policy.

Execution:

1. Refuse the own package with `own_app_refused` when Clopsie is the resolved handler.
   Clopsie currently has no `http`/`https` intent filter, so this is a future guard, not a
   today path.
2. Build `Intent(ACTION_VIEW, uri)` with `CATEGORY_BROWSABLE`. Never call
   `Intent.parseUri`, which would accept `intent:` syntax and components.
3. Resolve with `PackageManager.resolveActivity(intent, MATCH_DEFAULT_ONLY)`. Null means
   `no_handler`. The manifest declares browser visibility queries for `http` and `https`.
4. Add `FLAG_ACTIVITY_NEW_TASK` and call `startActivity`. No extras. Catch
   `ActivityNotFoundException` as `no_handler`, and `SecurityException` or
   `IllegalArgumentException` as `failed` with a sanitized message.

The bridge never fetches the URL. The browser or app handler does, after the user asks
the agent to open it. This keeps the "network only on explicit user action" rule. The
background activity start risk from `launchApp` applies here too; the A03 proof is the
gate.

Logging and results: the phone never logs the URL. The PC action timeline records
`openUrl <origin> (path/query redacted)`, and the compact result text omits the query and
fragment. The URL may contain tokens or personal data; the PC already supplied it, so
there is no reason to echo it into logs or model context.

### 3.3 `notificationShade` (open and dismiss, no read)

Wire:

```json
{"type":"action","id":"a6","action":"notificationShade","mode":"open"}
{"type":"action","id":"a7","action":"notificationShade","mode":"dismiss"}
```

Fields and validation:

- `mode`: required, `open` or `dismiss`. No other fields.
- `open` uses `GLOBAL_ACTION_NOTIFICATIONS` (API 16+).
- `dismiss` uses `GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE` (API 31+). Below API 31 it
  returns `unsupported`; it does not fall back to `GLOBAL_ACTION_BACK`, which could
  navigate inside the app instead of closing the shade.

Feasibility and limits:

- Open and dismiss are feasible with AccessibilityService global actions. No new
  permission and no new service.
- Read is not offered in v1.2. There are three possible paths, and all are rejected for
  this version:
  1. Read the shade window tree. The shade is a `TYPE_SYSTEM` window. The snapshot
     builder includes only `TYPE_APPLICATION` windows, so notification text never enters
     snapshots. Including the shade would expose every visible notification and quick
     setting to the paired PC. This needs its own privacy decision.
  2. Use `TYPE_NOTIFICATION_STATE_CHANGED`. It delivers a `Notification` parcelable, but
     only for changes that happen while the service is enabled. It is not a full list,
     does not report the current shade contents, and content can be redacted. It would
     need a new wire event and a new privacy review.
  3. Use `NotificationListenerService` with the notification-access special permission.
     This reads the full notification list and actions, but adds a second service, a
     separate system grant, and a much larger personal-data surface. It is out of scope.
- The action never expands a notification, dismisses a single notification, or taps a
  notification action. "Dismiss" means close the shade, not clear notifications.
- Opening the shade does not send notification content. A later `screenshot` does show
  the screen, exactly like any other visible screen. The operator should not screenshot
  the shade unless that content is intended.
- Because the shade is outside the snapshot tree, a following `eye_watch` may time out
  with no diff even though the shade is open. This is expected. Use a screenshot for
  visual confirmation; do not treat the timeout as an action failure.

### 3.4 `imeAction` (the focused editor's action)

Wire:

```json
{"type":"action","id":"a8","action":"imeAction"}
```

Fields: none. The action is fieldless, like `back`, `home`, and `recents`.

Feasibility and limits:

- Android exposes one accessibility action,
  `AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER` (API 30+). It sends the
  focused editor's `EditorInfo.actionId`. The app decides whether that id means search,
  done, next, or send.
- The bridge cannot force a different editor action. There is no platform API for an
  accessibility service to send an arbitrary `EditorInfo` action id. A field such as
  `imeAction: "search" | "done" | "next"` would promise a choice the platform cannot
  keep, so v1.2 does not add it. The action performs whatever the focused field is
  configured to do, which is exactly what pressing the IME action key does.
- Resolution: find the focused editable node in the included application windows, the
  same walk used by `focusedEditableTarget()`. Perform `ACTION_IME_ENTER`.
- No focused editable node: `no_ime_target`. API below 30: `unsupported`. The phone
  advertises `ime-action` only on API 30+.
- The action does not read or write field text. It can submit a form, including a
  password form, because it only invokes the editor's configured action. No password
  content is sent to the PC. The operator trust model already lets the paired PC tap a
  submit button.

### 3.5 Wait and observation

No new wait action or tool is needed.

- `wait_for_change` and `eye_watch` are already event-driven and bounded.
- `phone_act` (`eye_act`) already captures the base revision, acts, waits for a
  meaningful diff, and returns the settled state.
- `phone_observe` wraps `eye_watch` for the weak profile.
- A `wait_ms` or `sleep` action is rejected. It is a blind delay, burns a model turn, and
  does not observe anything. The existing watch tools are strictly better.
- The only new settle limit is the notification shade: it is a system window outside the
  snapshot tree, so a settle may report `timedOut: true, changed: false` while the shade
  is open. That is documented behavior, not an error. Use `phone_screenshot` or
  `screenshot` when shade confirmation is needed.
- `launchApp` and `openUrl` can produce no accessibility diff until the target app draws
  its first frame. `eye_act` waits up to `settleTimeoutMs` and returns the partial state
  on timeout. Callers that need the new app's tree should follow with `eye_watch` using
  the returned revision.

### 3.6 Result codes

The v1.2 additions to the closed `action.result.code` enum:

| Code | Action | Meaning | PC hint |
| --- | --- | --- | --- |
| `app_not_found` | `launchApp` | Package is not installed or not visible to Clopsie. | Check the package name; only launcher apps are visible. |
| `not_launchable` | `launchApp` | Package exists but has no `MAIN`/`LAUNCHER` activity. | Launch the app from its launcher entry instead. |
| `invalid_url` | `openUrl` | The platform URI parser rejects a URL that passed policy validation. | Use an absolute `http` or `https` URL with a host and no credentials. |
| `no_handler` | `openUrl` | No browser or app resolves the URL. | Try another URL or open a browser first. |
| `no_ime_target` | `imeAction` | No focused editable field. | Focus or type into a field first. |
| `unsupported` | `notificationShade`, `imeAction` | Android version lacks the action. | Dismiss needs API 31+; IME action needs API 30+. |

Existing codes still apply: `locked`, `own_app_refused`, `busy`, `failed`. An older PC
normalizes unknown codes to `failed`, so the addition is backward compatible. The PC
should set `error.reason` to the wire code and pick the reason-aware hint, so a weak model
sees the actionable sentence instead of a generic action failure.

## 4. Security and privacy

The trust model does not change: the paired PC is the operator and can already tap and
type like the user. These limits bound accidents and unpaired attackers; they do not
defend against a compromised paired PC, and the Settings copy already says so.

| Surface | Refusal or limit |
| --- | --- |
| Locked secure keyguard | All new actions fail `locked`. The shade can contain personal notifications; do not open it while locked. |
| Clopsie foreground | All new actions fail `own_app_refused`. The bridge never drives its own consent or settings UI, and a URL deep link cannot re-enter Clopsie. |
| `launchApp` | Own package refused; launcher-visible packages only; no component, extras, flags, or data; system packages without a launcher entry are not launchable. |
| `openUrl` | `http`/`https` only; own handler refused; no userinfo, whitespace, control characters, or backslash; no `Intent.parseUri`; no extras. |
| `notificationShade` | Open and dismiss only; no read, expand, per-notification dismiss, or notification action; no `TYPE_SYSTEM` window in snapshots; no `NotificationListenerService`. |
| `imeAction` | Focused editor only; no arbitrary action id; no text read or write; API 30+ only. |
| Logs and model context | URLs are logged as origin only, with path, query, and fragment redacted. Package names and action codes are safe to log. |
| New permissions | None. The manifest gains only `<queries>` entries for launcher and browser visibility. |
| New dependencies | None. No FFmpeg, model, or network dependency is added. |

The new actions add no path for phone-supplied data to reach the PC, no file or path
input, and no command execution. The only new inputs are a package name, a URL, and a
two-value mode, all validated against closed rules and bounded.

## 5. Android implementation sketch

Files and changes. Sizes are approximate for one Android session with CI-only builds.

| File | Change |
| --- | --- |
| `agentbridge/BridgeProtocol.kt` | Add `launchApp`, `openUrl`, `notificationShade`, `imeAction` action fields (`package`, `url`, `mode`), the four capability strings, and the six new error codes in `ACTION_ERROR_CODES`. |
| `agentbridge/BridgeValidation.kt` | Per-action allow-lists and capability gates. `launchApp` accepts only `package`; `openUrl` only `url`; `notificationShade` only `mode` in `open|dismiss`; `imeAction` no fields. |
| `agentbridge/BridgeLaunchPolicy.kt` (new) | Pure Kotlin package and URL validators plus the URL summary redactor. No Android imports, so it runs in JVM tests. |
| `agentbridge/BridgeActions.kt` | Add the four actions to `BridgeActionEngine`. Take an optional `BridgeAppLauncher` seam; map its outcomes to contract codes. Keep the existing locked and own-app checks first. |
| `agentbridge/BridgeLauncher.kt` (new) | `AndroidAppLauncher(context, ownPackage)` implements `launchApp`, `openUrl`, and `notificationShade` with `PackageManager`, `Intent`, and `performGlobalAction`. Catches and maps platform exceptions. |
| `agentbridge/AccessibilityNodeSource.kt` | Add `performImeEnter()` using the existing focused editable walk and `ACTION_IME_ENTER` on API 30+. Returns a small `BridgeImeResult` (`DONE`, `NO_TARGET`, `UNSUPPORTED`, `FAILED`). |
| `agentbridge/BridgeRuntime.kt` | Expose the sensor's `appLauncher`, `ownPackage`, and platform-gated capabilities; pass the launcher into the engine; add `launch-app`, `open-url`, `notification-shade`, and conditionally `ime-action` to the hello. |
| `AndroidManifest.xml` | Extend the existing `<queries>` with a `MAIN`/`LAUNCHER` intent and `VIEW`/`BROWSABLE` intents for `http` and `https`. No new permission. |
| `agentbridge/BridgeSensor` (`BridgeRuntime.kt`) | Add `val appLauncher: BridgeAppLauncher`, `val ownPackage: String`, and `val capabilities: Set<String>`. The accessibility service supplies `service.packageName` and `Build.VERSION.SDK_INT` gates. |

Implementation details:

- Derive `ownPackage` from `service.packageName`, not the hardcoded
  `BridgeActionEngine.DEFAULT_OWN_PACKAGE`. The proof build uses an
  `applicationIdSuffix` of `.proof`; a constant would fail to recognize the clone as the
  own app and would weaken the own-app refusal in the device proof. Keep the constant as
  the pure-JVM default for tests.
- `BridgeActionEngine` stays framework-free. The launcher seam is the only Android
  dependency, and a fake makes every branch testable.
- `launchApp` runs `getLaunchIntentForPackage` and `resolveActivity` on the action
  thread. `startActivity` is called with the service context and
  `FLAG_ACTIVITY_NEW_TASK`.
- `openUrl` uses `Intent(ACTION_VIEW, uri)` and `CATEGORY_BROWSABLE`. It never calls
  `Intent.parseUri`, never attaches extras, and never sets a component.
- `notificationShade` uses `performGlobalAction`. The API check for dismiss happens
  before the call. A false return maps to `failed`; API below 31 maps to `unsupported`.
- `imeAction` uses the same bounded focused-editable traversal as `type` without a ref.
  The node is recycled in `finally`.
- Capability advertisement: `launch-app`, `open-url`, and `notification-shade` always;
  `ime-action` only on API 30+. The PC must not send an action the phone did not
  advertise.
- No new service, permission, dependency, or storage. Notification read is not
  implemented.

## 6. Contract delta for `docs/contracts/agent-bridge-v1.md`

Paste the block below after the v1.1 additions and before the "MCP tools (PC server)"
section. It is additive; `hello.protocol` stays `1`.

````markdown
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
  activity. The own package is refused with `own_app_refused`. No component, extras,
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
four. `elapsedMs` is the phone execution time, as in v1.1.

New `action.result.code` values, added to the closed set:
`app_not_found`, `not_launchable`, `invalid_url`, `no_handler`, `no_ime_target`,
`unsupported`. `error` remains human-readable. An older PC normalizes an unknown code to
`failed`, as before.

Validation stays strict. An action the phone did not advertise, an unknown field for the
action, a wrong field type or length, a package or URL outside the policy rules, or a
`mode` outside `open|dismiss` is a fatal `protocol_error` on the phone and is rejected by
the PC before sending. `invalid_url` remains an execution-time defense-in-depth result
for a value that passed validation but the platform URI parser rejects. Capability
negotiation, framing, size limits, and rate limits are unchanged.
````

The MCP tools section of the contract is not part of the wire delta. Update it separately
with the 8-tool weak profile and the new `eye_act` values from section 2 and section 7.

## 7. PC MCP implementation sketch

| File | Change |
| --- | --- |
| `packages/agent-bridge/src/protocol.ts` | Extend `BridgeActionName`, `BridgeActionMessage` (`package`, `url`, `mode`), `BRIDGE_V1_2_CAPABILITIES`, and `BRIDGE_ACTION_ERROR_CODES`. |
| `packages/agent-bridge/src/action-policy.ts` (new) | Shared package and URL validators plus URL summary redaction. Used by both validation and Eye action parsing so the rules exist once. |
| `packages/agent-bridge/src/validation.ts` | Per-action allow-lists, capability gating, and new codes. The PC advertises only the receive capabilities it already advertises; no v1.2 receive fields exist. |
| `packages/agent-bridge/src/session.ts` | Extend `BridgeActionInput` and message construction. Put the wire `code` in `BridgeError.reason` on rejection so hints can use it. |
| `packages/agent-bridge/src/eye-actions.ts` | Add the four actions to `EyeActAction`, `INPUT_KEYS`, parsing, `buildBridgeActionInput`, and summaries. URL summaries keep only the origin. |
| `packages/agent-bridge/src/eye-types.ts` | Add the new action names and input fields (`package`, `url`, `mode`). |
| `packages/agent-bridge/src/mcp-server.ts` | Add `profile: "weak" \| "full"` (default `weak`), register the 8 weak tools, and extend the full `eye_act` schema. `runMcpStdioMain` reads `CLOPSIE_BRIDGE_PROFILE` and fails on an invalid value. |
| `packages/agent-bridge/src/errors.ts` | Add reason-aware hints for the six new codes, used when `action_failed` carries a `reason`. |
| `packages/agent-bridge/README.md` | Parent-owned documentation update for the profile and new actions. |

Weak profile behavior:

- `phone_devices` calls `bridge.listDevices()` and formats the existing compact listing.
- `phone_connect` calls `bridge.connect(device, { transport, maxFps })`, then
  `bridge.eyeStart(device, { maxFps })`. On an Eye failure it calls
  `bridge.disconnect(device)` and rethrows, so no half session remains.
- `phone_observe` calls `bridge.eyeState(device)` when no cursor or timeout is supplied,
  and wraps it as `{device, state, changed:false, timedOut:false, diff:null,
  sinceRevision:null, revision:state.revision, seq:state.seq}`. Otherwise it calls
  `bridge.eyeWatch(device, { sinceRevision, timeoutMs })` and returns its shape.
- `phone_act` parses with the extended `parseEyeActInput` and calls `bridge.eyeAct`.
  Before sending a v1.2 action, it checks the connected phone's capabilities and returns
  `unsupported` with a hint if the phone is older; it never sends an action that would
  close the connection as a protocol error.
- `phone_screenshot` calls `bridge.screenshot(device)` and returns the JPEG image block.
- `phone_clip` calls `bridge.eyeClip(device, { seconds: 1-10, maxKeyframes: 1-4 })`.
- `phone_status` merges `bridge.status()` and `bridge.eyeStatus()` into one text line and
  `{ bridge, eye }` structured content. An Eye error is reported inline, not thrown, so
  bridge diagnostics still work.
- `phone_disconnect` calls `bridge.eyeStop(device)` and ignores `eye_not_started`, then
  `bridge.disconnect(device)`.

Full profile behavior: the 22 existing tools stay, `eye_act` gains the four actions, and
`eye_video`/`eye_ask` remain. The vision server is unchanged and stays a separate opt-in
MCP server.

`eye_act` arguments for the new actions:

```json
{"action":"launchApp","package":"com.android.settings"}
{"action":"openUrl","url":"https://example.com"}
{"action":"notificationShade","mode":"open"}
{"action":"imeAction"}
```

All accept the existing `device?` and `settleTimeoutMs?`. No new top-level tools are
added. The weak profile exposes 8 names that replace the 22 bridge names; the full
profile still exposes 22, and the full catalog remains 28 with the 6 vision tools in the
separate server.

## 8. Tests and A03 device proof

### 8.1 PC tests (CI)

| Test | Covers |
| --- | --- |
| `test/v12.test.ts` (new) | Each action round-trips; capability gate rejects an unadvertised action; unknown fields and invalid `mode` are protocol errors; package and URL policy tables; new codes normalize to `failed` on an old peer. |
| `test/mcp-profile.test.ts` (new) | Weak profile has exactly 8 tools with the `phone_*` names; `eye_ask`, `eye_video`, and `vision_*` are absent; full profile has 22; `phone_connect` starts Eye; `phone_observe` selects state vs watch; `phone_disconnect` stops Eye then disconnects; `phone_status` merges. |
| `test/eye-actions-v12.test.ts` (new, or extend `eye-integration.test.ts`) | `parseEyeActInput` accepts only the valid fields per action; `buildBridgeActionInput` emits the right wire message; URL summaries redact query and fragment. |
| `test/hardening.test.ts` (extend) | URLs with control characters, userinfo, backslash, and non-http schemes are rejected before send; oversized package/URL rejected. |

Run: `pnpm --filter @clopsie/agent-bridge test`, plus the existing core suite.

### 8.2 Android tests (CI, JVM)

| Test | Covers |
| --- | --- |
| `BridgeLaunchPolicyTest.kt` (new) | Valid and invalid package names; valid and invalid URLs (schemes, userinfo, ports, length, control characters, non-ASCII host); URL summary redaction. |
| `BridgeActionEngineTest.kt` (extend) | Locked and own-app refusals; launch success, `app_not_found`, `not_launchable`; URL success, `invalid_url`, `no_handler`; shade open, dismiss, `unsupported` below API 31; IME done, `no_ime_target`, `unsupported` below API 30. Use a fake `BridgeAppLauncher` and fake window source. |
| `BridgeValidationTest.kt` (extend) | Per-action allow-lists; capability gating; `mode` enum; package/URL bounds; new code normalization. |
| `BridgeSessionLoopbackTest.kt` (extend) | Each new action crosses the loopback session and returns its code; capability advertisement. |
| `BridgeRuntimeLoopbackTest.kt` (extend) | Hello includes `launch-app`, `open-url`, `notification-shade`, and conditionally `ime-action`; the sensor's `ownPackage` is used for refusals. |
| `AgentBridgeTestSupport.kt` | Fake sensor gains `appLauncher`, `ownPackage`, and `capabilities`. |

Run in CI: `./gradlew :app:testDebugUnitTest`, plus lint and the existing debug APK
assembly. No local Gradle build on this laptop.

### 8.3 A03 device proof (implementation issue, not this docs issue)

Requirements for the future implementation session:

1. Build in CI and install the debug APK clone with `applicationIdSuffix ".proof"`.
   Verify the artifact SHA-256 before install. Uninstall the clone after the proof.
2. Pair with Link if needed, enable the accessibility service and Agent Bridge setting
   through the UI. Do not use `settings put secure`.
3. `phone_connect`, `phone_observe`: confirm the app package, stable `e*` refs, and the
   hello capabilities including the four new strings (`ime-action` only on API 30+).
4. `launchApp`: open an app manually, read `app.package` from `eye_state`, press
   `home`, then `phone_act launchApp` with that package. Confirm the app package returns.
   Also prove `app_not_found` for an unknown package and `own_app_refused` for the proof
   clone's own package. `not_launchable` is covered by JVM tests, because package
   visibility can legitimately report a non-launcher package as `app_not_found`.
5. `openUrl`: open `https://example.com` and confirm a browser package or screenshot.
   Then submit `javascript:alert(1)`, `file:///sdcard/x`, and
   `http://user:pass@example.com`. The PC rejects each with `invalid_argument` before
   sending, and no activity starts. The wire `invalid_url` code is covered by a
   validation-bypass unit test, not by the normal tool path.
6. `notificationShade`: open, screenshot the shade, dismiss, screenshot the app. Record
   that the accessibility tree does not change (system window excluded) and that settle
   may time out. If the A03 runs API 31 or later, prove dismiss succeeds; the below-31
   `unsupported` path is covered by JVM tests. Do not read notification content.
7. `imeAction`: open a search field, type a query, call `imeAction`, and confirm the
   search results or the configured editor action via `eye_state` or screenshot. Do not
   submit a real password. Prove `no_ime_target` with no focused field.
8. Security: prove `locked` with the keyguard up and `own_app_refused` with Clopsie in
   the foreground. The "phone did not advertise the capability" refusal is covered by PC
   tests with a v1.1 mock, because only one phone is in the proof.
9. Performance: record p50/p95 for the new actions separately. `launchApp` and `openUrl`
   include cold app or browser start and are outside the 100-300 ms mock action target.
   Report misses verbatim.
10. Teardown: stop the bridge, disable accessibility, uninstall the proof clone, confirm
    the phone is idle, and redact any personal content from retained screenshots.

## 9. Rejected and deferred

- **Notification read in v1.2.** Rejected. It needs a system window in snapshots or a
  NotificationListenerService, both of which expose personal notification content and a
  new permission surface. Open and dismiss are enough for the requested flow.
- **Per-notification actions (expand, reply, dismiss one).** Rejected. This is
  notification read plus targeted UI automation, with the same privacy cost.
- **Arbitrary intents, components, extras, and `intent:` URLs.** Rejected. A launcher
  package and an `http`/`https` URL are the smallest useful allowlist.
- **`tel:`, `sms:`, and `mailto:`.** Rejected. Calls and messages are outside the
  read-only phone policy.
- **Forcing `search`/`done`/`next` IME actions.** Rejected. Android exposes only
  `ACTION_IME_ENTER`, which sends the editor's configured action.
- **App discovery (`apps_list`).** Deferred. It would help a model that does not know
  package names, but it adds a new payload of installed apps and a privacy decision.
  `eye_state.app.package` covers relaunching the current app.
- **`wait_ms` or `sleep` action.** Rejected. The existing event-driven watch tools are
  strictly better.
- **New top-level MCP tools for the four actions.** Rejected. Extending `eye_act` and
  `phone_act` keeps the surface at 22 full and 8 weak.
- **`eye_ask` and `eye_video` in the weak profile.** Rejected. `eye_ask` adds a local
  model/provider failure mode; `eye_video` needs FFmpeg. Both stay full-profile only.
- **MediaProjection for the shade or app launch.** Rejected. No new capture permission is
  needed for these actions.
- **A protocol version bump to 2.** Rejected. Capability gating is additive and keeps the
  v1 hello check working.

## 10. Open questions for the parent

1. Default profile. This proposal makes `weak` the default and `full` opt-in. If a
   one-release compatibility window is preferred, keep `full` as the default and announce
   `weak` for the next release. The 8-tool list does not change either way.
2. Contract timing. The section 6 text is ready to paste. The PC validator and Android
   validator should land in the same change window as the contract edit, as with v1.1.
3. Notification read. Confirm it stays out of v1.2. If it returns later, it needs its own
   capability, explicit user consent, and a privacy review.
4. App discovery. Confirm `apps_list` is deferred. If a weak model must launch an app
   whose package it does not know, discovery is the next capability, not a reason to
   loosen `launchApp`.