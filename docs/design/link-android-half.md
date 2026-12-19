# Clopsie Link Android half spec (issue #39, remainder of #29)

Scope: the remaining Android half of issue #29 only. This document changes no code.
It is the implementation-ready spec for the Android session that follows: offer
prompt, ADB reverse candidate 47925, SAS display/confirm, background offers,
security invariants, tests, and a phased roadmap with exact files.

The PC half already shipped (parent-owned, read here as ground truth, not edited
by this spec): `LINK_ADB_REVERSE_PORT = 47925` and `AdbTunnelManager.allocateReverse`
with a `--reverse-port` hint (`packages/link-core/src/protocol.ts`, `adb.ts`),
CLI `--reverse-port` plumbing (`packages/cli-foss`), Windows firewall/Public
diagnostics (`packages/link-core/src/diagnostics.ts`), and SAS confirm
(`expectedSas` / async `confirmSas` hooks in `packages/link-core/src/node.ts`,
interactive prompt in `packages/cli-foss/src/link/commands.ts`).

Ground truth read for this spec:

- `docs/contracts/link-v1.md`: framing, SPAKE2 (RFC 9382), certificate pinning,
  "A numeric SAS can be compared out of band when both screens are visible",
  transport selection, and the v1 no-pull-request limitation.
- `packages/link-core/src/node.ts`: the exact SAS insertion points this spec
  mirrors (section 3). Client: `onSas` -> `expectedSas` check -> `confirmSas`
  -> send `pair.confirm` -> verify host MAC -> persist. Host: verify client
  MAC -> SAS guard -> persist -> send `pair.accept` with host MAC.
- `packages/link-core/src/spake2.ts` and Android `link/LinkSpake2.kt`: identical
  SAS derivation (domain `clopsie-link/spake2/sas/v1\0`, SHA-256 of the SPAKE2
  shared key, first 4 bytes big-endian modulo 10^6, 6 digits zero-padded).
- Android `link/LinkClient.kt`, `LinkServer.kt`, `LinkRuntime.kt`,
  `LinkPairingGate.kt`, `LinkInboxLimits.kt`, `LinkService.kt`,
  `ui/LinkScreen.kt`, `ui/ClopsieApp.kt`: current endpoints, pairing flows,
  offer broker, bounds from #33, service/notification state, and tab structure.
- Issue #33 acceptance state in code (not just the issue text): 4 active offers
  per session, 8 pending decisions globally, 120 s offer deadline, pairing gate
  5 attempts / 2 per source / 60 s attempt deadline, connection bounds.
- `$ui-ux-pro-max --stack jetpack-compose`: the stack search for "modal dialog"
  returned no database match; "accessible dialog focus" returned the
  contentDescription guideline. UX searches returned the focus-not-obscured and
  screen-reader-order guidance. Where the database had no match this spec falls
  back to Material 3 `AlertDialog` platform patterns and says so (section 1.4).
- `$design-taste-frontend` applied as a taste bar only (hierarchy, one system,
  real content, no slop); its web gate does not run for Android work.

Non-goals: no wire-protocol or contract change, no new message types, no PC-side
edits (companion notes for the parent are marked as such), no changes to the
#33 bounds, no SAS notification actions (section 3.5), no port scanning, no new
dependencies, no local builds (CI-only verification per `AGENTS.md`).

## 0. Current state vs the shipped PC half

| #29 item | PC today | Android today | Gap this spec closes |
| --- | --- | --- | --- |
| 1. Offer prompt below the fold | CLI prints offers and waits (parent half) | `IncomingOffersSection` is a conditional item deep in the `LinkScreen` lazy list, after Send; nothing is visible from the top of the screen or from other tabs, so the offer times out silently at 120 s | Sections 1 and 4 |
| 2. ADB reverse conflict | `adb reverse tcp:47925 tcp:47923`, `--reverse-port` override, bind-conflict hint in `allocateReverse` | `LinkClient.endpointsFor` builds the ADB candidate as `127.0.0.1:47923`, which is the phone's own listener; `LinkServer` rejects it as `self_connection`, and the candidate can never reach the PC | Section 2 |
| 4. SAS confirm | Interactive confirm before persist on both roles; `--sas <digits>` non-interactive mode | SAS is recorded after pairing succeeds (`lastPairingSas`, `lastOperation`) and never gates anything; there is no confirm hook on either role | Section 3 |

Two facts drive the whole design and are worth stating before the detail:

1. Only the selected tab is composed (`ClopsieApp` uses
   `rememberSaveableStateHolder` around one screen at a time). Any prompt placed
   inside `LinkScreen` is invisible on Record/Library/AI/Settings. Both prompts
   therefore live at the `ClopsieApp` root (section 1.2), not inside the Link tab.
2. The TS pairing windows are short: a host waits 15 s for the `pair.confirm`
   frame (`pairingTimeoutMs` default in `node.ts`), and a client waits 15 s for
   `pair.accept` (`timeoutMs` default in `pairWithPeer`; Android client
   `PAIRING_TIMEOUT_MS = 15_000`). Any human SAS comparison must fit inside
   15 s today. Section 3.4 sets the Android dialog deadline from that fact.

## 1. Incoming offer prompt

Decision: an app-root modal `AlertDialog` for the oldest pending offer, a
snooze escape, the existing list section moved above the fold as the queue
overview, and background notifications (section 4). One decision UI per moment;
the three surfaces have distinct jobs (immediate decision, queue overview,
background alert). All bounds from #33 stay exactly as they are.

### 1.1 What exists today (keep the mechanics, fix the visibility)

- `LinkServer` accepts an offer only after `preflight` (name/size/hash/free
  space), then blocks the session thread in `requestOfferDecision`. At most
  `LinkServer.MAX_ACTIVE_OFFERS_PER_SESSION = 4` accepted offers per session.
- `LinkRuntime.requestOfferDecision` admits the offer into
  `LinkUiState.pendingOffers` (each entry already carries `peerName`, `name`,
  `sizeBytes`, `kind`, `bundleId`, `expiresAtMs`) unless the `transferId` is a
  duplicate or `LinkInboxLimits.MAX_PENDING_OFFERS = 8` are already pending,
  then blocks in `IncomingOfferBroker.request` for
  `LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS = 120_000`. Timeout, reject, stop,
  and service timeout all complete the future with `false`, which the server
  turns into `RejectMessage("Declined or timed out on this device")`.
- Nothing is written before accept: `.part` creation (`begin`) happens only
  after approval. Keep this order untouched.

The broker, the deadlines, and the admission checks do not change in this spec.
Only presentation and the snooze state are new.

### 1.2 Where the prompt renders: `ClopsieApp` root, not `LinkScreen`

Add an app-root prompt host as a sibling of the `Scaffold` inside the existing
root `BoxWithConstraints` in `ui/ClopsieApp.kt`:

```kotlin
// Pseudocode for the implementer; names are part of the spec.
LinkPromptHost(
    graph = graph,
    onOpenLinkTab = { selectedIndex = ClopsieTab.LINK.ordinal },
)
```

`LinkPromptHost` (new file `ui/LinkOfferPrompt.kt`, section 7) collects
`graph.link.state` with `collectAsStateWithLifecycle()` and renders, in priority
order:

1. The SAS dialog from section 3, if `pendingSasConfirmation != null`.
2. Otherwise the offer dialog for the dialog target (section 1.3), if one exists.

Rationale, in order: the prompt must be visible on every tab (fact 1 above); a
dialog window is the only in-app surface that guarantees visibility regardless
of scroll position (the original defect); and pairing outranks offers because
its deadline is 12 s against the offer's 120 s, while an offer can safely wait
behind it with its countdown still shown in the queue overview.

The dialog shows whenever the activity is at least STARTED (the
`collectAsStateWithLifecycle` default). While the app is backgrounded nothing
in-app renders, which is exactly the case section 4 notifications cover. On
return to the foreground, a still-pending offer dialog appears immediately;
an expired one is already gone from `pendingOffers` and the sender has been
rejected by the broker timeout. No catch-up UI is needed for expiry itself.

### 1.3 Queue, snooze, and which offer is shown

Pure selection helpers live at the top of `ui/LinkOfferPrompt.kt` (no Compose
invocation needed to unit-test them):

```kotlin
fun pendingOfferDialogTarget(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): PendingIncomingOffer? =
    offers.filterNot { it.transferId in snoozedIds }.minByOrNull { it.expiresAtMs }
```

- Oldest deadline first (`minByOrNull(expiresAtMs)`), not list order: the list
  is admission-ordered today, but deadline order is the invariant that keeps
  the most urgent offer in front if admission order ever changes.
- Snoozed ids are UI-layer state in `ClopsieApp`
  (`rememberSaveable { mutableStateOf<Set<String>>(emptySet()) }` - a
  `listSaver` if `Set` does not save directly; transfer ids are UUID strings,
  so a saveable list of strings is fine). Snoozing hides the modal for that
  offer only. It never pauses, extends, or resets any deadline:
  `expiresAtMs` and the broker timeout were fixed at admission.
- Snooze triggers: outside tap, system back (`onDismissRequest`), and the
  "Decide later" text action inside the dialog (section 1.4). All three do the
  same thing: add the `transferId` to the snoozed set. None of them rejects.
- Unsnooze triggers: resolving or expiring the offer (runtime removes it from
  `pendingOffers`; the host also prunes snoozed ids not present in
  `pendingOffers` on every recomposition input change), tapping "Review" on
  the Link tab banner (section 1.5), and a newly admitted offer arriving while
  the current target is snoozed (the new offer becomes the target if it has
  the earliest deadline; a snoozed offer never blocks a newer urgent one).
- Selecting the Link tab does not by itself unsnooze. The banner there is the
  way back in. This keeps the escape hatch predictable: the user asked for
  quiet, and quiet lasts until they choose otherwise or the deadline ends it.

When the dialog target expires while the dialog is open, the runtime removes
it from `pendingOffers`, the host recomposes to the next target (or nothing),
and no error is shown app-wide. The Link tab queue overview (section 1.5)
reflects the removal; the sender receiving
`RejectMessage("Declined or timed out on this device")` is existing behavior.

### 1.4 Dialog content, copy, and TalkBack order

Material 3 `AlertDialog`, theme tokens only, no custom animation (reduced
motion comes from the theme), no hardcoded colors or sizes beyond reusing the
type styles already used in `LinkScreen.kt`. Buttons are the standard Material
buttons (48 dp minimum touch targets by default).

- Title (heading semantics, `Modifier.semantics { heading() }`):
  - `kind == "file"`: "Incoming file"
  - `kind == "bundle-member"`: "Incoming recording file"
- Text column, top to bottom:
  1. Offer name, `bodyMedium` semi-bold (matches the current section row),
     `maxLines = 3`, ellipsis. The wire name is already bounded and sanitized
     by the existing receiver path; display uses it as-is after stripping
     control characters (single-line fields in notifications do the same,
     section 4).
  2. Meta block with `semantics(mergeDescendants = true)` so TalkBack reads it
     as one statement: from-line "From <peerName>", then
     "<size> · <kind label>" where `<kind label>` is "File" or
     "Recording bundle member". `bundleId` is never shown: it is a raw UUID
     with no meaning to the user.
  3. Queue line, only when more than one offer is pending (snoozed or not):
     "+<n> more waiting" where `<n>` is `pendingOffers.size - 1`. No ordinal
     ("offer 1 of 3") - the dialog only ever shows the current target, and an
     ordinal would go stale as offers expire.
  4. Countdown. Visual text updates once per second in an isolated leaf
     composable (same pattern as `PairingExpiryText`: a `produceState` ticking
     only that `Text`), wording "Declined automatically in <duration> if you
     do nothing." using `Formats.duration`. Below 30 s the wording changes to
     "Declined automatically in <duration>." Color may switch to
     `colorScheme.error` below 30 s, but color is never the only signal: the
     wording change carries the urgency.
  5. A threshold announcer leaf, separate from the visual countdown:
     `semantics { liveRegion = LiveRegionMode.Polite }` whose text is set only
     at 60 s, 30 s, and 10 s remaining ("One minute left to decide.",
     "30 seconds left to decide.", "10 seconds left to decide."), and empty
     otherwise. The per-second visual text must not be the live region, or
     TalkBack announces every second for two minutes.
- Buttons:
  - Dismiss slot: `TextButton` "Reject" -> `resolveIncomingOffer(id, false)`.
  - Confirm slot: `Button` "Accept" -> `resolveIncomingOffer(id, true)`.
  - A tertiary `TextButton` "Decide later" inside the text column (below the
    countdown), which snoozes (section 1.3). It is spelled out in full; the
    dialog has room and "Later" alone reads as a time promise the app does
    not keep.
  - Each button gets `Modifier.testTag("offer_accept_<transferId>")` /
    `testTag("offer_reject_<transferId>")` and a semantics
    `contentDescription` of "Accept <name> from <peerName>" /
    "Reject <name> from <peerName>" (sanitized, single line). The visible
    label stays the short verb; the description carries the object for
    TalkBack and switch access.

TalkBack traversal order in the dialog must be: title (heading), offer name,
merged meta block, "Decide later", "Reject", "Accept". Material lays the
button slots out dismiss-then-confirm left-to-right; verify the actual order
on device (section 6.3) rather than assuming composition order. Acceptance:
a TalkBack user can, from the moment the dialog appears, reach the heading,
hear name/peer/size/countdown thresholds, and reach Reject before Accept,
without focus landing on content behind the dialog. That is the
focus-not-obscured requirement applied to a modal window: the dialog is the
only focusable surface while shown, and nothing behind it receives focus.

Resolve calls run off the main thread exactly as the current section buttons
do (`withContext(Dispatchers.IO) { link.resolveIncomingOffer(...) }`), and a
`resolveIncomingOffer` returning `false` (already expired/resolved) shows no
error from the dialog: the target simply advances. The current section keeps
its "That offer is no longer waiting." message, because there the user acted
on a row that may have just changed; in the dialog, silent advance is correct.

### 1.5 Link tab: section moves above the fold, banner for the snoozed state

In `ui/LinkScreen.kt`:

1. Move `IncomingOffersSection` from its current position (after Send) to
   immediately after `LinkFeedback` and before `NearbyServiceCard`. It stays
   conditional on `pendingOffers.isNotEmpty()`, keeps its per-offer
   Accept/Reject buttons, and gains the per-offer countdown line (same
   isolated-leaf pattern) under the meta text, because the section is now the
   queue overview a user checks while a dialog is snoozed or backgrounded.
2. Add a one-line banner as the first item inside that section card, only
   when the dialog target for the oldest offer is snoozed - which the Link tab
   cannot know from UI state alone. So `LinkScreen` gains one parameter,
   `onReviewOffer: () -> Unit = {}`, threaded from `ClopsieApp` (which owns
   the snoozed set and clears the oldest snoozed id on review). The banner
   text: "An incoming file is waiting. Review it before it expires." with a
   "Review" `TextButton`. When nothing is snoozed the banner does not render;
   the section alone is enough because the dialog is already front and center.
3. `LinkScreen(graph)` call sites change to
   `LinkScreen(graph, onReviewOffer = { ... })` in `ClopsieApp` only. No other
   screen changes.

This preserves the issue's "keep the list section as history" while making it
reachable without scrolling past pairing, peers, measurements, and Send.

### 1.6 Bounds that must not move

- `MAX_ACTIVE_OFFERS_PER_SESSION = 4` (accepted, per session, `LinkServer`)
- `MAX_PENDING_OFFERS = 8` (awaiting decision, global, broker + runtime state)
- `OFFER_DECISION_TIMEOUT_MS = 120_000` from admission, never restarted by
  dialog display, snooze, tab switches, or notification reposts
- Sender-side wait stays `OFFER_RESPONSE_TIMEOUT_MS` (120 s + 15 s) in
  `LinkClient`

If a ninth offer arrives while eight are pending, admission already returns
`false` and the server rejects it; the dialog and notifications never see it.
The spec adds no new admission path, so this behavior is inherited, not coded.

## 2. ADB reverse candidate 47925 on Android

Decision: the phone-side ADB candidate becomes `127.0.0.1:<configured reverse
port>`, default 47925, configurable in the Link tab, and never 47923 or 47924.
The phone cannot create an `adb reverse` tunnel itself (that is an `adb`
client operation on the PC, already shipped in `link-core`); the phone side
chooses which loopback port to probe, persists the choice, shows the exact PC
command to match, and diagnoses conflicts honestly.

### 2.1 Constants (`link/LinkProtocol.kt`)

Mirror the TS constants exactly, next to `DEFAULT_PORT`:

```kotlin
const val DEFAULT_PORT = 47923            // exists: phone Link listener (0.0.0.0)
const val ADB_REVERSE_PORT = 47925        // new: phone-side reverse port (phone -> PC)
const val BRIDGE_RESERVED_PORT = 47924    // new: Agent Bridge listener port, reserved
```

`47924` is the Agent Bridge default port (`docs/contracts/agent-bridge-v1.md`).
It is named here only to be excluded: a future bridge listener on 47924 speaks
a different protocol and must never be probed as a Link candidate, even though
the bridge plans to reuse the Link identity, which would make a
fingerprint-only check pass against the wrong service.

Validation (pure function in `LinkProtocol`):

```kotlin
fun reversePortProblem(port: Int): String?
// null when usable; otherwise a user-facing reason:
//   port !in 1..65535        -> "Enter a port between 1 and 65535."
//   port == DEFAULT_PORT     -> "47923 is this phone's own Link listener. Pick the
//                                phone-side reverse port the PC forwards from (default 47925)."
//   port == BRIDGE_RESERVED_PORT
//                            -> "47924 is reserved for Agent Bridge. Pick another
//                                phone-side port (default 47925) and use the same
//                                number on the PC with --reverse-port."
```

`endpointsFor` also defensively skips the ADB candidate if the configured port
is reserved (a hand-edited or corrupted stored value must degrade to LAN-only,
never to a self-connection).

### 2.2 Persisted choice (`link/LinkReversePortStore.kt`, new)

A small store following the existing `SettingsStore` pattern (lazy
`SharedPreferences`, load/persist on `Dispatchers.IO`, immutable
`StateFlow<Int>` snapshot):

- Prefs file `link_ports`, key `adb_reverse_port`, default
  `LinkProtocol.ADB_REVERSE_PORT`.
- `val reversePort: StateFlow<Int>`, `fun save(port: Int)` (caller validates
  with `reversePortProblem` first; `save` re-checks and ignores invalid values).
- Owned by `LinkRuntime` (created in its constructor from `appContext`, loaded
  inside the existing `ensureInitializedBlocking` path so no new threading
  model appears). `LinkUiState` gains `adbReversePort: Int` with the same
  default, and `LinkRuntime.setAdbReversePort(port: Int)` persists, updates
  state, and clears `measurements`/`measuredPeerId` because old probe results
  describe the old port.

Why a dedicated store and not a new `AppSettings` field: the port is Link
candidate configuration consumed by `LinkRuntime`/`LinkClient`, including when
the Link tab is not composed. Putting it in app settings would thread
`SettingsStore` through the link layer for one integer. The dedicated store is
the smaller, local change.

### 2.3 Candidate selection (`link/LinkClient.kt`)

`endpointsFor` changes exactly one line of substance:

```kotlin
// before: TransportEndpoint(LinkTransportKind.ADB, "127.0.0.1", LinkProtocol.DEFAULT_PORT)
// after:
val adb = TransportEndpoint(LinkTransportKind.ADB, "127.0.0.1", adbReversePort)
```

with a new parameter `adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT`
(threaded from `LinkRuntime` state at every call site: `sendText`, `sendFile`,
`sendBundle`, `measurePeer` already flow through runtime methods). Everything
else about candidate selection is unchanged: AUTO probes ADB then LAN, scores
with `LinkScoring`, keeps the winner sticky, fails over on error, and records
failures per endpoint key (`adb://127.0.0.1:47925` is a fresh key, so stale
failure history against the old self-port naturally does not carry over).

Two refinements, both small:

1. Dedup by `(host, port)` regardless of kind when building the AUTO list. A
   peer paired manually at `127.0.0.1:47925` would otherwise be probed twice
   under two kind labels. Keep the first (ADB) label.
2. There is no fallback scan. The candidate set is exactly
   {configured reverse port} ∪ {saved LAN endpoint}. Trying other ports
   (47926, 47924, ...) would turn a deterministic misconfiguration into a
   slow, ambiguous probe and could hit the bridge listener. If the configured
   port is wrong, the diagnosis in section 2.5 says so plainly instead.

Security note: the reverse port changes where the phone connects, not how it
trusts. `probeEndpoint` still pins `peer.fingerprint` with
`allowUnknownServer = false`, so whatever answers on the reverse port must
present the paired PC certificate or the candidate fails (section 2.4,
"wrong peer" case).

### 2.4 Conflict cases and required behavior

| Case | What happens | Required behavior |
| --- | --- | --- |
| Nothing listens on `127.0.0.1:<reversePort>` (no tunnel, or PC listener down behind a stale tunnel that refuses) | Connect refused (or reset) | Candidate unavailable; AUTO falls back to LAN; forced-ADB preference fails with the section 2.5 diagnostic in measurements |
| `adb reverse` was never run on the PC | Same as above | Same; diagnostics show the exact command to run (section 2.5) |
| PC runs `adb reverse tcp:47925 ...` and gets "cannot bind listener: Address already in use" | PC-side failure happens on the phone's adbd: something already owns phone-side 47925 (a stale reverse spec from an earlier session, or another app's listener) | Phone cannot clear it; diagnostics give the recovery commands for the PC operator (section 2.5). The TS `allocateReverse` hint already says "pick another phone-side port with --reverse-port"; the phone text matches it and adds the `--remove` step |
| Something else answers on the reverse port (another app, or a tunnel to a different service) | TLS/hello completes to the wrong device, or the certificate does not match the pin, or `self_connection` if it is somehow this phone | Candidate rejected by pinning/protocol checks exactly as today; classified "wrong peer" (2.5); LAN fallback in AUTO |
| Configured port is 47923 or 47924 | UI validation blocks saving (2.1); defensive skip in `endpointsFor` | User sees the reserved-port reason inline; no probe is ever made |
| Phone port and PC `--reverse-port` disagree (e.g. phone 47925, PC forwarded 47926) | Probe to 47925 refused/timeout | Unreachable diagnostic names both numbers to compare: the configured phone port shown in the UI and the instruction to use the same number on the PC |
| Tunnel forwards to a dead PC process | Connect succeeds into adbd, then TLS/read times out | Timeout classification (2.5); hint to have `clopsie link listen` running on the PC |

The phone's own listener on `0.0.0.0:47923` is never stopped, rebound, or
probed as a candidate. The #29 alternative ("stop the phone listener while
sending") is rejected: it would break PC-to-phone reachability during every
phone-initiated send for no benefit once the ports are distinct.

### 2.5 Diagnostics surface (`link/LinkAdbDiagnostics.kt`, new)

A pure classifier so the wording is unit-testable without sockets:

```kotlin
enum class AdbCandidateProblem { UNREACHABLE, TIMEOUT, WRONG_PEER }

fun classifyAdbProbeError(error: Throwable): AdbCandidateProblem
fun adbCandidateMessage(problem: AdbCandidateProblem, reversePort: Int): String
```

Classification walks the cause chain and checks, in order:
`SocketTimeoutException` -> TIMEOUT;
`ConnectException`/`UnknownHostException` -> UNREACHABLE;
`SSLException`/`CertificateException`/`LinkProtocolException` (wrong pin,
wrong device, self-connection, protocol mismatch) -> WRONG_PEER;
anything else -> UNREACHABLE (conservative: it must not claim a wrong peer
without evidence).

Messages (exact user-facing copy; `<port>` is the configured reverse port):

- UNREACHABLE: "No answer on 127.0.0.1:<port>. On the PC, run: adb reverse
  tcp:<port> tcp:47923, then keep `clopsie link listen` running there."
- TIMEOUT: "127.0.0.1:<port> did not answer in time. The tunnel may forward
  to a PC that is not listening; start `clopsie link listen` on the PC, or
  check the port matches the PC command."
- WRONG_PEER: "Something answered on 127.0.0.1:<port> but it is not the
  paired PC. Another app may own that phone port: run `adb reverse --remove
  tcp:<port>` on the PC and re-run the reverse command, or pick a different
  port below and use the same number on the PC (--reverse-port <port>)."

Wiring: `probeEndpoint` wraps failures in a typed internal exception carrying
the classification; `probeAll` keeps its swallow-and-record behavior for send
paths (metrics unchanged); `measurePeer` puts `adbCandidateMessage(...)` into
`CandidateMeasurement.error` for ADB endpoints instead of the raw exception
message. LAN measurements keep their current short error text. Raw exception
strings from the ADB path are never displayed: they can contain peer-controlled
or socket-internal detail, and the classified message is more actionable.

`MeasurementsSection` already renders
`"<KIND> · <host>:<port> · unavailable (<error>)"`; with the classifier the ADB
row reads e.g. "ADB · 127.0.0.1:47925 · unavailable (No answer on
127.0.0.1:47925. On the PC, run: adb reverse tcp:47925 tcp:47923 ...)". The
section title and layout do not change. A stale measurement after a port
change is cleared by `setAdbReversePort` (2.2).

### 2.6 UI: the phone-side port field (`NearbyServiceCard`)

In `ui/LinkScreen.kt`, replace the current closing ADB text in
`NearbyServiceCard` ("Outgoing ADB uses a 127.0.0.1:$port loopback candidate
when an adb reverse tunnel is available.") with a labelled block:

- Static text, two directions, no jargon beyond the commands themselves:
  "From a PC to this phone, Clopsie uses `adb forward tcp:0 tcp:47923`
  automatically. From this phone to a PC, the PC forwards one phone port to
  its listener:"
- The exact command in monospace `SelectionContainer` text:
  `adb reverse tcp:<configured> tcp:47923`, with a following line "Add
  `-s <serial>` if more than one device is connected." (The phone does not
  know the PC-side serial, so it never invents one.)
- `OutlinedTextField` "Phone-to-PC ADB reverse port", numeric keyboard,
  digits only, local text state seeded from the stored port and reseeded
  whenever the stored port changes, `supportingText` = inline validation from
  `reversePortProblem` (shown with `isError` when invalid), plus a "Save"
  `FilledTonalButton` enabled only when the value parses, is usable, and
  differs from the stored port. On save: `link.setAdbReversePort(port)` on IO,
  success message "Phone-to-PC ADB will use 127.0.0.1:<port>. Run the PC
  command above with the same port." (this replaces the save feedback; the
  command text updates because it reads the same state field).
- Below the field, one honest line: "The PC must use the same number
  (`--reverse-port <port>` when it creates the tunnel)."

The field is part of `NearbyServiceCard`, next to the service toggle it
relates to. No new screen, no settings entry.

## 3. SAS display/confirm on Android

Decision: a blocking confirm hook on both pairing roles, inserted at exactly
the points the TS half uses, backed by one broker and one app-root dialog.
Displaying the SAS without confirmation (today's behavior) is removed as a
success path: after this change, no peer is persisted on either side unless a
human (or an explicit programmatic `expectedSas`/hook in tests) confirmed.

### 3.1 Where the SAS exists today

- Client role (phone initiates, manual code or QR):
  `LinkClient.pairInternal` finishes SPAKE2, calls `onSas(keyResult.sas)`,
  optionally checks `expectedSas`, then immediately sends
  `PairConfirmMessage`. `LinkRuntime.pairPeer` copies the SAS into a local
  var and, after success, into `lastPairingSas`/`lastOperation`. The UI never
  supplies `expectedSas` (the runtime `pairPeerWithQr(..., expectedSas)`
  parameter exists but `LinkScreen` calls it without one).
- Host role (phone receives, code only - the Android gate rejects
  `passwordKind != "code"`): `LinkServer` verifies the client confirmation
  MAC, consumes the invite, persists the peer, fires `onPairingSas`, then
  sends `pair.accept`. The SAS is informational text in `PairingCard`
  ("Last pairing SAS ... compare with the other device before the first
  transfer") - after persistence, with nothing left to abort.

### 3.2 Broker (`link/LinkSasConfirmation.kt`, new)

Mirror `IncomingOfferBroker` (same non-suspend blocking shape, because both
pairing entry points run on blocking IO threads today):

```kotlin
@Immutable
data class PendingSasConfirmation(
    val id: Long,
    val sas: String,
    val peerName: String,
    val peerFingerprint: String,   // normalized full; UI truncates for display
    val role: String,              // "client" | "host"
    val expiresAtMs: Long,
)

class SasConfirmationBroker(
    private val onPending: (PendingSasConfirmation?) -> Unit,
    private val timeoutMs: Long = SAS_CONFIRM_TIMEOUT_MS,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    fun confirm(peerName: String, peerFingerprint: String, sas: String, role: String): Boolean
    fun resolve(id: Long, confirmed: Boolean): Boolean
    fun cancelAll()
}
```

- `confirm` builds the pending value (next id from an internal `AtomicLong`,
  `expiresAtMs = clock() + timeoutMs`), publishes it via `onPending`, blocks
  the calling pairing thread until resolved or timed out, then clears the
  publication in a `finally` - only if the pending id still matches, so a late
  clear never erases a newer confirmation.
- One pending confirmation at a time. A second `confirm` while one is in
  flight returns `false` immediately (safe default = do not confirm). The
  pairing gate already serializes host attempts; client-role pairing is
  single-flight via the UI `busyAction` guard, and the broker is the backstop.
- `timeoutMs` default: top-level `SAS_CONFIRM_TIMEOUT_MS = 12_000` in the same
  file (section 3.4). Timeout returns `false`.
- `resolve` with a stale/unknown id returns `false` and changes nothing,
  matching `IncomingOfferBroker.resolve`.
- `LinkRuntime` owns the broker, wiring `onPending` to
  `LinkUiState.pendingSasConfirmation: PendingSasConfirmation?`, and exposes
  `fun resolveSasConfirmation(id: Long, confirmed: Boolean): Boolean` for the
  dialog. Host role: the runtime's `confirmPairingSas` callback delegates to
  `broker.confirm(..., "host")`. Client role: the hook passed to `LinkClient`
  delegates to `broker.confirm(..., "client")`.

### 3.3 Insertion points

Client role (`LinkClient.pair` / `pairWithQr` gain
`confirmSas: (sas: String, peerName: String, peerFingerprint: String) -> Boolean = { _, _, _ -> true }`;
the default exists so existing callers/tests compile, and `LinkRuntime`
always passes the broker-backed hook. Production code never relies on the
default. The three arguments come from the live session
(`keyResult.sas`, `session.remoteDevice.name`, TLS `remoteFingerprint`),
because the hook must be able to build the dialog before `pairInternal`
returns):

```kotlin
onSas(keyResult.sas)
if (expectedSas != null) { /* existing verifySas check, unchanged */ }
if (!confirmSas(keyResult.sas, session.remoteDevice.name, remoteFingerprint)) {
    throw LinkOperationException(
        "SAS not confirmed: pairing cancelled before saving the peer."
    )
}
session.send(PairConfirmMessage(keyResult.confirmAHex))
```

Nothing is sent to the host on decline, and the existing "persist only after
both MACs verified" order is untouched (`peerStore.upsert` still sits after
the `cB` verification).

Host role (`LinkServerCallbacks` gains, with no default implementation so the
compiler forces every implementor - runtime and test callbacks - to decide):

```kotlin
fun confirmPairingSas(peerName: String, peerFingerprint: String, sas: String): Boolean
```

Insertion in `LinkServer.handleConnection`, after
`spake2.verifyConfirmation("A", confirm.mac)` succeeds and **before**
`callbacks.consumePairingInvite(...)`:

```kotlin
val sasConfirmed = try {
    callbacks.confirmPairingSas(first.device.name, remoteFingerprint, spake2.sas)
} catch (_: Exception) { false }
if (!sasConfirmed) {
    callbacks.failPairingAttempt(attempt.attemptId, source)
    pairingAttemptId = null
    conn.send(PairRejectMessage(localDevice, localFingerprint,
        "SAS was not confirmed: pairing aborted before saving the peer"))
    return
}
// existing consume -> upsert -> onPeerPaired -> onPairingSas -> pair.accept(cB)
```

`onPairingSas` is kept (post-success display + existing tests) but its copy
changes (3.6). `pair.request` legacy rejection, fingerprint/device consistency
checks, and the malformed-share `abort` path are unchanged.

### 3.4 Timeouts and `LinkPairingGate` interplay

Windows in play, worst case first:

| Window | Value | Source |
| --- | --- | --- |
| Peer host waiting for `pair.confirm` (TS default) | 15 s | `node.ts pairingTimeoutMs` |
| Peer client waiting for `pair.accept` (TS and Android defaults) | 15 s | `pairWithPeer timeoutMs`; `LinkClient.PAIRING_TIMEOUT_MS` |
| Android host waiting for `pair.confirm` | 30 s | `LinkServer.PAIRING_WINDOW_MS` |
| Android gate in-flight attempt deadline | 60 s | `LinkPairingGate.DEFAULT_ATTEMPT_DEADLINE_MS` |
| Invite TTL | 10 min | `LinkRuntime.PAIRING_CODE_VALIDITY_MS` |

`SAS_CONFIRM_TIMEOUT_MS = 12_000` fits under every peer window with 3 s to
spare for the confirm/accept frame. It is intentionally the same for both
roles: whichever side the human is on, the other side's default window is the
binding constraint. The dialog (3.5) shows the countdown from the same
`expiresAtMs`, so the human sees the real budget.

Attempt accounting - the one deliberate semantics addition, mirroring TS host
behavior (`failSpake2Attempt` on SAS-guard decline):

- Explicit reject **and** dialog timeout on the host role call
  `failPairingAttempt` (the gate's `failedGuess`): a completed SPAKE2 exchange
  whose SAS the user did not confirm counts against the invite (global 5,
  per-source 2). The invite is **not** consumed; with attempts remaining, the
  same code can be retried on a new connection. Exhaustion clears the invite
  through the existing gate path, and the dialog copy (3.5) tells the user to
  create a new code.
- The gate's existing distinctions are preserved everywhere else: malformed
  shares, missing confirm frames, and I/O failures still `abort` uncounted;
  a wrong confirmation MAC still counts as today. `begin` still only reserves
  the single in-flight slot; the SAS dialog does not extend the 60 s attempt
  deadline, the 30 s confirm window, or the 10 min TTL. Because 12 s < 30 s <
  60 s, a dialog that resolves within budget can never find its attempt slot
  stolen by the deadline rule; `consume` still checks the attempt id, so a
  late resolution after any path change fails safe to
  `pair.reject("no active pairing code")`.
- Client-role decline/timeout is local: the phone sends nothing, persists
  nothing, and closes. The peer host applies its own policy (TS counts a
  confirm timeout; an Android host sees a disconnect before confirm and
  aborts uncounted). This pre-existing asymmetry is documented here and not
  "fixed" in this spec, because changing TS counting is parent-owned and
  changing Android abort semantics would re-open #33's wedge fix.

Known tension, flagged for the parent (companion note, not an Android file):
12 s is enough to compare six digits with both screens in hand, but tight for
TalkBack navigation to the buttons. The Android half works with today's TS
defaults by construction. If the parent later raises the TS pairing windows
when an interactive `confirmSas` is configured, Android needs only the
`SAS_CONFIRM_TIMEOUT_MS` constant raised to match (one line, section 7 phase 3
acceptance test pins the current value).

### 3.5 Dialog (`ui/LinkSasPrompt.kt`, new)

Rendered by the same app-root host as offers (section 1.2), higher priority.
Material 3 `AlertDialog`, `onDismissRequest` resolves `false` (system back and
outside tap both mean "do not confirm" - the pairing thread is blocked on this
answer, so back must release it promptly; this differs from the offer dialog's
snooze because there is no safe "later" for a 12 s pairing window).

- Title: "Confirm pairing" (`heading()` semantics).
- Body, in order: "Compare the numbers with the other device. Pairing
  continues only if they match."; device line "Device: <peerName>";
  fingerprint line "Fingerprint <first16>…<last8>" (same truncation as
  `PairedPeerCard`; full value is in state for tests, never spoken in full);
  the SAS itself, `displaySmall` Black Monospace with `letterSpacing = 6.sp`
  (reusing the pairing-code style in `PairingCard`), grouped `123 456` for
  visual comparison, with semantics
  `contentDescription = "Confirmation number 123456"` (ungrouped, so TalkBack
  reads one number); countdown line "Pairing is cancelled if you do nothing
  in <duration>." with the same threshold-announcer pattern as offers
  (announce at 10 s and 5 s only; the window is short).
- Buttons: dismiss `TextButton` "Don't match" -> `resolve(false)`;
  confirm `Button` "Numbers match" -> `resolve(true)`. Traversal order:
  title, instructions, device, fingerprint, SAS, countdown announcer,
  "Don't match", "Numbers match". Test tags: `sas_confirm`, `sas_reject`.
- On role `"host"` only, one extra line under the buttons' lead-in text:
  "If the numbers don't match, create a new pairing code and check the code
  on both devices." (Host rejects consume attempts; see 3.4.)

No notification actions for SAS in this spec: pairing is initiated from the
foreground app (entering a code, scanning/entering a QR payload, or having
just created a code in `PairingCard`). If the app is backgrounded mid-pairing,
the 12 s dialog timeout rejects safely on the host role and aborts locally on
the client role. That is the correct failure direction.

QR-secret pairing uses the identical dialog on the client role (the secret
changes the SPAKE2 password, not the SAS UX). Host-role secret pairing does
not exist on Android today (gate requires `"code"`); adding it is out of scope.

### 3.6 Post-pairing display

- `lastPairingSas` stays (in-memory UI state + existing tests), but the copy
  changes because the comparison now happened before persistence:
  `PairingCard` line becomes "Last pairing SAS <digits> was confirmed with
  <peerName>." and `LinkRuntime.lastOperation` becomes "Paired with <name> ·
  SAS confirmed" (the digits remain available in `lastPairingSas` for the
  card; duplicating them into the operation string as today is dropped).
- `createPairingCode()` clears `lastPairingSas` (new invite, nothing confirmed
  under it yet). `forgetPeer` also clears it if it belongs to the forgotten
  peer's pairing - the state does not record which peer a SAS belonged to, so
  the simpler rule is: forget always clears. One line, no new field.

## 4. Background offers after #33

Decision: a HIGH-importance notification channel with Accept/Reject actions
per pending offer, driven by collecting the same `pendingOffers` state the
dialog uses. No new admission path, no new deadlines, no auto-accept anywhere.

### 4.1 What the user sees

When `LinkRuntime` admits an offer (new entry in `pendingOffers`) and the
Link service is running, `LinkService` posts one notification per offer:

- Channel: new `clopsie_link_offers`, name "Incoming Link files",
  `IMPORTANCE_HIGH`, description "Files offered by paired devices. Nothing is
  saved until you accept." The existing foreground-service channel
  (`clopsie_link`, `IMPORTANCE_LOW`, ongoing id 2001) is unchanged; offer
  alerts must not ride the silent service channel or they will never surface
  as heads-up.
- Title: "Incoming file from <peerName>" (bundle-member offers:
  "Incoming recording file from <peerName>"), peer name sanitized to one
  line/control-stripped and truncated at 80 code points.
- Text: "<name> · <size> · expires in about two minutes". The text is fixed
  at admission (the budget is always the full 120 s at that moment); there is
  no per-second repost (the in-app countdown covers the foreground; a
  reposting job for a 120 s window is complexity with no user who benefits).
  File name sanitized the same way as the peer name.
- Actions: "Accept" and "Reject" as explicit `PendingIntent.getService`
  intents to `LinkService` (non-exported service, `FLAG_IMMUTABLE` like the
  existing Stop action), carrying only the `transferId` extra. Content intent:
  `MainActivity` with `FLAG_ACTIVITY_SINGLE_TOP` and extra
  `org.clopsie.app.extra.OPEN_LINK = <transferId>`; `ClopsieApp` selects the
  Link tab on the next ON_RESUME reading that extra (the app-root dialog
  appears regardless of tab, section 1.2; the tab selection just lands the
  user on the queue overview).
- Notification id: `2002 + (transferId.hashCode() and 0xFFFF)`, never 2001.
  Stable per offer, so resolve/expire/repost all target the same id.

### 4.2 Lifecycle wiring (`link/LinkService.kt` + `link/LinkServicePolicy.kt`)

- `LinkService.onCreate` creates both channels and starts a collector job in
  the existing service `scope` over `runtime.state` (the service already
  holds `runtime` lazily). The job is stored and cancelled in `onDestroy`.
- Diffing is a pure function in `link/LinkServicePolicy.kt` (the existing
  home for pure service policy, unit-tested like `LinkServiceLifecycle`):

```kotlin
data class OfferNotificationPlan(val post: List<PendingIncomingOffer>, val cancelIds: List<Int>)
fun planOfferNotifications(previous: List<PendingIncomingOffer>, current: List<PendingIncomingOffer>): OfferNotificationPlan
fun offerNotificationId(transferId: String): Int
```

  `post` = offers in `current` whose `transferId` was not in `previous`;
  `cancelIds` = ids for offers in `previous` absent from `current`. The
  service executes the plan via `NotificationManager.notify/cancel`. Because
  the runtime removes an offer from state on resolve, reject, timeout,
  `stopEngine`, and `onServiceTimeout`, every exit path cancels its
  notification through the same diff - including the six-hour service timeout,
  which empties `pendingOffers`.
- Action handling in `onStartCommand`, before the existing start/stop logic:
  `ACTION_OFFER_ACCEPT` / `ACTION_OFFER_REJECT` (new companion constants) with
  `EXTRA_TRANSFER_ID` call
  `runtime.resolveIncomingOffer(transferId, true/false)` on `Dispatchers.IO`
  in the service scope and return `START_NOT_STICKY`. They must never start
  the engine: if the broker has no such offer, `resolveIncomingOffer` returns
  `false` and the action is a no-op. A stale tap after expiry therefore does
  nothing harmful, and its notification is already cancelled by the diff.
  Actions are best-effort by construction: they only matter while the
  foreground service (and process) is alive, which is the same condition as
  the offer existing at all, since `stopEngine` cancels every pending offer.
- Posting failures (permission denied, manager unavailable) are caught like
  the existing `notifyListening` catch: the service keeps listening, the
  in-app dialog/section still work on next foreground. No retry loop.

### 4.3 Notification permission on API 33+

`POST_NOTIFICATIONS` is already declared in `AndroidManifest.xml` and already
requested in `NearbyServiceCard` before starting the service (the launcher
starts the service regardless and explains that Stop may be hidden). This spec
keeps that flow and adds honesty for the offer case:

- When permission is denied, the existing post-start message gains one
  sentence: "Notifications are off, so incoming-file alerts won't reach you
  in the background; offers expire after two minutes if you are not looking."
- `NearbyServiceCard`, while the service is active and permission is denied
  (API 33+ only; below 33 permission is install-time), shows the same warning
  as persistent small text under the service status. No second permission
  request is added: Android guidance and the existing pattern both say to ask
  in the start-service context, which already happens. (The card can re-check
  `checkSelfPermission` on resume via the existing lifecycle collection; it
  must not launch a request unprompted.)
- The offer notification code path checks nothing extra: a denied permission
  makes `notify` a silent drop on API 33+, which the catch in 4.2 already
  tolerates. The in-app surfaces remain the fallback, and the runtime state
  is never gated on notification success.

### 4.4 Expiry UX summary

- Foreground: dialog countdown (1.4) or section countdown (1.5).
- Background: notification text states the ~2 minute budget at admission;
  accept/reject actions work until the broker deadline; at expiry the runtime
  removes the offer, the diff cancels the notification, and the sender gets
  the existing reject. If the user returns to the app after expiry, the
  Transfers section shows the failed transfer row from
  `onTransferFailed` - that row is the history surface, no new toast.
- Snoozed foreground offers still post/keep their notification until resolved
  or expired: snooze is an in-app quiet choice, not a background one. The
  notification Accept/Reject actions resolve through the same broker and
  implicitly unsnooze (the offer leaves `pendingOffers`).

## 5. Security invariants (must not regress)

1. **Pair before persist, both roles.** Client persists only after verifying
   the host confirmation MAC `cB` (existing order in `LinkClient`); host
   persists only after verifying `cA`, confirming the SAS with the user, and
   consuming the invite (new order in 3.3). A SAS decline on either side
   leaves neither peer store with a record of the other.
2. **SPAKE2 unchanged.** Password/code/secret never crosses the wire; legacy
   `pair.request` is still rejected; SAS derivation constants are untouched
   (`LinkSpake2.deriveSas` / `deriveSpake2Sas` parity is covered by
   `LinkConformanceTest` and must stay green).
3. **TLS 1.3 mutual auth + pinning on every candidate, including ADB.**
   The reverse-port candidate (2.3) is still probed with
   `expectedServerFingerprints = {peer.fingerprint}` and
   `allowUnknownServer = false`. Loopback is not treated as trusted: adbd
   forwarding does not authenticate the PC application, the certificate pin
   does. Discovery hints (mDNS TXT, beacons) remain untrusted for identity.
4. **No data before pairing, no writes before accept.** Unpaired peers are
   refused before text/files (existing server flow; SAS confirm happens
   inside the pairing branch only). Offer preflight stays before the prompt;
   `.part` creation stays after approval. Notification actions (4.2) resolve
   through the same broker - there is no accept path that skips the broker,
   and tapping a notification's content intent only opens the app.
5. **#33 bounds are load-bearing.** Section 1.6 lists the offer bounds; the
   rest stay as shipped (connections 16 total / 4 per source, 10 s handshake,
   10 min idle, gate 5/2/60 s, invite 10 min, 512 MiB transfer cap + 16 MiB
   free-space margin, completed-transfer ledger 7 days / 1024 entries).
   Dialogs, snooze, and notifications must not reset, pause, or extend any
   of them. In particular the SAS dialog does not extend the pairing windows
   (3.4) and the offer snooze does not extend `expiresAtMs` (1.3).
6. **Revocation still bites.** `forgetPeer` closes live sessions (existing).
   Phase 2 adds: forgetting a peer also resolves its pending offers with
   `false` (broker cancel per transfer id) so its notifications cancel via
   the diff and its server session thread unblocks. (If the peer is
   forgotten while its offer dialog is open, the dialog target disappears
   and the host advances - same path as expiry, 1.3.)
7. **Redaction.**
   - Pairing code, QR secret, and SAS never enter persistent storage, logs,
     notifications, or error strings. The SAS exists in memory only
     (`pendingSasConfirmation`, then `lastPairingSas` after confirmation) and
     is cleared on new invite / forget (3.6). Error messages for SAS decline
     are fixed strings (3.3) that do not echo the SAS.
   - Fingerprints: peer fingerprints are displayed truncated
     (first 16 … last 8) as today; the phone's own fingerprint in
     `NearbyServiceCard` is the existing exception (own device, shown to pair
     from). Diagnostics messages (2.5) contain ports and commands only - no
     fingerprints, device ids beyond what the UI already shows, file paths,
     or SHA-256 values.
   - Peer-controlled display strings (device name from `hello`, offer file
     name) are single-lined, control-character-stripped, and code-point
     truncated before entering notifications or semantics descriptions
     (1.4, 4.1). The wire-side bounds (1024-char offer name etc.) are
     unchanged.
   - Notification extras carry only `transferId` (an unguessable UUID the
     sender already knows); no SAS, code, fingerprint, or file content
     fields. PendingIntents are explicit to the non-exported service/activity
     with `FLAG_IMMUTABLE`.
8. **Failure direction is always "do not proceed".** Dialog timeout =
   reject (offers) / not-confirmed (SAS). Broker admission failure = reject.
   Notification failure = in-app only. Probe classification error = LAN
   fallback in AUTO, failure in forced-ADB. Every new `catch` introduced by
   this spec returns the safe value (`false`) and is covered by a test naming
   the case.

## 6. Test plan

No local builds on the dev laptop (`AGENTS.md`): all Gradle/test verification
runs in GitHub Actions; the Android session reports workflow run links. Device
proof runs on the Samsung A03 via phonedriver (section 6.3). Redact personal
data in screenshots; uninstall test clones when done.

### 6.1 Unit tests (JVM, `android/app/src/test/java/org/clopsie/app/link/`)

New/changed files per phase are listed in section 7; the cases:

- **Candidates and ports** (`LinkAdbCandidateTest.kt`, new):
  `endpointsFor` AUTO includes `adb://127.0.0.1:47925` and never 47923/47924;
  ADB preference yields only the reverse candidate; custom port honored;
  reserved configured port yields no ADB candidate; LAN at same host:port is
  deduplicated; `reversePortProblem` accepts 47925/1024/65535 and rejects
  47923 (own-listener reason), 47924 (bridge reason), 0, 65536.
- **Store** (same file): save/load round-trip via a fake or temp-file backed
  store seam; invalid save leaves the stored value unchanged; default is 47925.
- **Classifier** (`LinkAdbDiagnosticsTest.kt`, new, or same file): timeout /
  connect / TLS / protocol / self-connection exceptions map to the three
  problems; messages contain the configured port and the `adb reverse` /
  `--remove` commands; no message contains a fingerprint-like 64-hex string
  or a SAS-like echo of inputs.
- **Offer prompt logic** (`LinkOfferPromptTest.kt`, new): target is earliest
  deadline; snoozed earliest yields next; all snoozed yields null; empty
  yields null; pruning snoozed ids against current pending ids.
- **SAS broker** (`LinkSasConfirmationTest.kt`, new): resolve(true/false)
  unblocks `confirm` with the value and publishes/clears the pending value
  via `onPending`; timeout returns false (injected short timeout); second
  concurrent `confirm` returns false immediately; resolve with stale id
  returns false; `cancelAll` unblocks with false.
- **Gate interplay** (extend `LinkPairingGateTest.kt` only if the KDoc change
  in phase 3 touches behavior - it should not; logic is unchanged. The
  counting cases live in loopback tests below, which record callback calls.)
- **Notification planning** (extend `LinkServiceTimeoutTest.kt` or new
  `LinkOfferNotificationTest.kt`): plan posts only newly admitted ids,
  cancels only departed ids, id derivation is stable and never 2001;
  `onStartCommand` offer actions are covered by the policy tests plus the
  loopback resolve path (no Android `Service` instantiation in JVM tests -
  same limitation the existing timeout test works around with the pure
  lifecycle class).

Existing suites that must stay green unchanged in behavior:
`LinkPairingGateTest`, `LinkPairingLoopbackTest`, `LinkTransferTest`,
`LinkProtocolTest`, `LinkConformanceTest`, `LinkScoringTest`,
`LinkStoreTest`, `LinkCryptoTest`, `PairingQrTest`.

### 6.2 Loopback pairing/transfer tests (extend `LinkPairingLoopbackTest.kt`)

The fixture's `TestCallbacks` gains a recorded `confirmPairingSas` (configurable
result/timeout) and a recorded `failPairingAttempt` count. Cases:

1. Client confirm declines: `pair(...)` with broker-stub confirm returning
   false throws "SAS not confirmed"; neither store persists a peer; host
   `consumed == false`; host SAS callback never reached a completed pairing.
2. Host confirm declines: client `pair(...)` receives `pair.reject` with the
   SAS reason; neither store persists; `consumed == false`;
   `failPairingAttempt` recorded once; a second attempt with the same code
   and confirm=true then succeeds (invite not consumed by the decline).
3. Both confirm: happy path identical to today's assertions (SAS equal on
   both sides, both stores persisted, attempts == 1).
4. Confirm timeout (short injected broker timeout, no resolve): same
   outcomes as decline in both roles; no hang (test-bound timeout).
5. `expectedSas` mismatch still aborts before the confirm hook runs (hook
   invocation count 0), pinning the section 3.3 order.
6. Wrong code still fails with neither side persisted (existing case kept).

Transfer loopback coverage for offers already exists via `LinkTransferTest`;
the dialog/broker resolve path is the same `resolveIncomingOffer` the tests
exercise. A pure broker test for timeout-unblocks-with-false already follows
the `IncomingOfferBroker` shape; add the SAS broker equivalent (6.1) rather
than duplicating fixtures.

### 6.3 A03 device proof (parent/session executes; exact checklist)

Prereqs: CI-built APK installed as a test clone on the A03
(`android:192.168.1.2:5555`), PC CLI from CI on the Windows host, both on the
same LAN. Steps, each with screenshot evidence (redacted identifiers):

1. **Foreground offer.** Start Link service; leave the Link tab at the top.
   From the PC `clopsie link send <file> --to <phone>`: dialog appears without
   scrolling, on the Link tab, showing name/peer/size/countdown. Accept;
   file lands in Transfers. Repeat once from the Record tab (dialog must
   appear there too) and reject.
2. **Snooze.** PC sends; tap outside/"Decide later"; confirm the Record screen
   is usable, the Link tab banner + section show the offer with countdown,
   and "Review" reopens the dialog. Accept from the section button.
3. **Background offer.** Home screen (app backgrounded, service on). PC sends;
   HIGH heads-up/notification appears. Accept from the notification; file
   arrives; notification gone. Send again; let it expire untouched; sender
   sees reject and the phone notification is gone after expiry.
4. **Permission denied variant (API 33+).** Deny notification permission,
   restart service via the card; confirm the honest warning text is shown
   and that a background offer produces no alert while a foreground return
   shows the (expired or pending) state correctly. Re-grant afterwards.
5. **SAS both roles.** (a) Phone creates code; PC pairs as client with
   interactive CLI: phone host dialog shows matching SAS; tap "Numbers
   match"; pairing completes. (b) Repeat with "Don't match" on the phone:
   PC gets the SAS reject, phone paired-peers list unchanged, same code can
   pair successfully right after. (c) Phone pairs manually to the PC
   listener: client-role dialog appears before pairing completes; decline
   once (PC persists nothing), then accept.
6. **ADB reverse happy path.** On the PC:
   `adb -s <serial> reverse tcp:47925 tcp:47923` and `clopsie link listen`.
   On the phone: Measure transports for the paired PC shows ADB available at
   127.0.0.1:47925. Send text and a file phone-to-PC with transport preference
   ADB; PC receives both. Send a file PC-to-phone over LAN (`adb forward`
   path untouched) and confirm the section 1 dialog flow.
7. **Conflicts.** (a) Set phone reverse port to 47926 (PC still forwards
   47925): Measure shows ADB unavailable with the unreachable message naming
   47926 and the command. (b) Try to save 47923 and 47924: inline errors, no
   save. (c) On the PC, remove the listener (`clopsie link listen` stopped)
   with the tunnel still present: Measure shows the timeout message. Restore
   47925 everywhere; repeat step 6's measure to green.
8. **TalkBack pass.** With TalkBack on: offer dialog traversal order and
   threshold announcements (6.1/1.4 acceptance); SAS dialog digit reading
   and button order; countdown does not announce every second.
9. **Expiry honesty.** Let one offer and one SAS dialog expire; confirm no
   peer/file was persisted and the sender/client errors are the fixed
  strings, with no SAS/code in any visible text or screenshot.
10. Uninstall the test clone; confirm no Clopsie data remains on the A03
    beyond the user's own installs.

## 7. Phased roadmap

Sizes are for the Android implementer (excluding CI/device proof time in
phase 4): S ≈ half a day, M ≈ 1–2 days, L ≈ 2–3 days. Phases 0 and 1 are
independent. Phase 2 depends on 1 (shared pending-offer state, no shared code
until the diff collector). Phase 3 is code-independent of 0–2 but shares the
`ClopsieApp` root host with phase 1, so sequence 1 before 3 to avoid merge
conflict in `ClopsieApp.kt`. Phase 4 is proof only.

### Phase 0 - Reverse candidate 47925 + diagnostics (S)

Files:

- `android/app/src/main/java/org/clopsie/app/link/LinkProtocol.kt` (constants,
  `reversePortProblem`)
- `android/app/src/main/java/org/clopsie/app/link/LinkReversePortStore.kt` (new)
- `android/app/src/main/java/org/clopsie/app/link/LinkAdbDiagnostics.kt` (new,
  classifier + messages)
- `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt`
  (`endpointsFor` port, typed probe failure, `measurePeer` classified error)
- `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt`
  (`adbReversePort` state, load, `setAdbReversePort`)
- `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt`
  (`NearbyServiceCard` port field + corrected ADB copy)
- `android/app/src/test/java/org/clopsie/app/link/LinkAdbCandidateTest.kt` (new)
- `android/app/src/test/java/org/clopsie/app/link/LinkAdbDiagnosticsTest.kt` (new)

Acceptance: unit tests in 6.1 (candidates/ports/store/classifier) green in CI;
`Measure transports` on a device with a live reverse tunnel shows ADB at
127.0.0.1:47925 (full device proof is phase 4).

### Phase 1 - Foreground offer prompt (M)

Files:

- `android/app/src/main/java/org/clopsie/app/ui/LinkOfferPrompt.kt` (new:
  `LinkPromptHost` offer half, dialog, countdown leaf, pure target/prune helpers)
- `android/app/src/main/java/org/clopsie/app/ui/ClopsieApp.kt` (root host,
  snoozed-ids state, `onReviewOffer` threading; SAS slot left empty until
  phase 3)
- `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt` (section moved
  after `LinkFeedback`, per-offer countdown, snoozed banner + `onReviewOffer`
  parameter)
- `android/app/src/test/java/org/clopsie/app/link/LinkOfferPromptTest.kt` (new)

Acceptance: 6.1 prompt-logic tests green; proof steps 1–2 and 8 (offer half)
pass on the A03.

### Phase 2 - Background offer notifications (M)

Files:

- `android/app/src/main/java/org/clopsie/app/link/LinkService.kt` (HIGH
  channel, collector executing the plan, offer action handling, intent extras)
- `android/app/src/main/java/org/clopsie/app/link/LinkServicePolicy.kt`
  (`planOfferNotifications`, `offerNotificationId`, title/text builders)
- `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt`
  (`forgetPeer` cancels that peer's pending offers, section 5.6)
- `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt`
  (permission-denied honesty copy in `NearbyServiceCard`, section 4.3)
- `android/app/src/test/java/org/clopsie/app/link/LinkOfferNotificationTest.kt` (new)
- `android/app/src/main/AndroidManifest.xml` - **no change** (permission and
  non-exported service already correct; listed so the implementer does not
  go looking)

Acceptance: 6.1 notification-plan tests green; proof steps 3–4 pass.

### Phase 3 - SAS confirm both roles (L)

Files:

- `android/app/src/main/java/org/clopsie/app/link/LinkSasConfirmation.kt` (new:
  `PendingSasConfirmation`, `SasConfirmationBroker`, `SAS_CONFIRM_TIMEOUT_MS`)
- `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt`
  (`confirmSas` parameters on `pair`/`pairWithQr`/`pairInternal`, insertion
  before `PairConfirmMessage`)
- `android/app/src/main/java/org/clopsie/app/link/LinkServer.kt`
  (`confirmPairingSas` callback, insertion before consume/upsert, reject +
  `failPairingAttempt` path)
- `android/app/src/main/java/org/clopsie/app/link/LinkPairingGate.kt` (KDoc
  only: SAS-decline-after-verified-MAC counts as a failed guess; no logic change)
- `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt`
  (broker ownership, `pendingSasConfirmation` state,
  `resolveSasConfirmation`, always-pass broker hook in `pairPeer` /
  `pairPeerWithQr`, `lastPairingSas` clearing rules, operation copy)
- `android/app/src/main/java/org/clopsie/app/ui/LinkSasPrompt.kt` (new: dialog)
- `android/app/src/main/java/org/clopsie/app/ui/ClopsieApp.kt` (SAS priority
  slot in `LinkPromptHost`)
- `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt`
  (`PairingCard` confirmed-SAS copy)
- `android/app/src/test/java/org/clopsie/app/link/LinkSasConfirmationTest.kt` (new)
- `android/app/src/test/java/org/clopsie/app/link/LinkPairingLoopbackTest.kt`
  (fixture callback + cases in 6.2)

Acceptance: 6.1 broker tests + all 6.2 loopback cases green; a test pins
`SAS_CONFIRM_TIMEOUT_MS == 12_000` so a future raise is a deliberate, reviewed
change; proof step 5 passes.

### Phase 4 - Device proof + close-out (S, no code)

- Run section 6.3 end to end on the A03 against CI artifacts; attach workflow
  links and redacted screenshots to the implementing PR(s).
- Companion notes for the parent (parent-owned files, no Android edits):
  1. `docs/contracts/link-v1.md` constants: add the phone-side ADB reverse
     port 47925 (distinct from 47923 listener and 47924 bridge) once phase 0
     ships, mirroring `LINK_ADB_REVERSE_PORT`.
  2. TS pairing windows vs interactive SAS confirmation (3.4): consider
     raising `pairingTimeoutMs`/`timeoutMs` when an interactive `confirmSas`
     is configured. Android ships correct against today's 15 s defaults
     regardless.
  3. `node.ts` production paths allocate forward tunnels only; whoever wires
     `AdbTunnelManager.allocateReverse` into `listen`/`watch` owns that
     decision. The Android side works with the operator-run `adb reverse`
     command shown in the UI either way.

### Constants quick reference (implementer: do not change values silently)

| Constant | Value | Home |
| --- | --- | --- |
| `LinkProtocol.DEFAULT_PORT` | 47923 | `LinkProtocol.kt` (exists) |
| `LinkProtocol.BRIDGE_RESERVED_PORT` | 47924 | `LinkProtocol.kt` (phase 0) |
| `LinkProtocol.ADB_REVERSE_PORT` | 47925 | `LinkProtocol.kt` (phase 0) |
| `LinkInboxLimits.MAX_PENDING_OFFERS` | 8 | `LinkInboxLimits.kt` (exists, #33) |
| `LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS` | 120_000 | `LinkInboxLimits.kt` (exists, #33) |
| `LinkServer.MAX_ACTIVE_OFFERS_PER_SESSION` | 4 | `LinkServer.kt` (exists, #33) |
| `SAS_CONFIRM_TIMEOUT_MS` | 12_000 | `LinkSasConfirmation.kt` (phase 3) |
| Gate attempts / per-source / deadline | 5 / 2 / 60_000 | `LinkPairingGate.kt` (exists, #33) |
| Invite TTL | 10 min | `LinkRuntime.PAIRING_CODE_VALIDITY_MS` (exists) |

## 8. Ponytail audit of this spec

Applied to the spec itself before commit (bugs, risk, load, tests, leanness):

1. **The 12 s SAS budget is the top risk.** It is forced by shipped TS
   defaults, not chosen for comfort. Mitigation is honest countdown copy plus
   the flagged parent companion change; the Android side must not silently
   exceed peer windows and then blame pairing failures on the network.
2. **Three offer surfaces is the edge of justified.** Dialog (decide now),
   section (queue overview), notification (background) each have a distinct
   job and share one broker; if the implementer finds the section buttons
   redundant with the dialog in practice, deleting the section's buttons
   (keeping it as read-only history) is a safe simplification - deleting the
   section itself is not, because snoozed offers need a home.
3. **No notification repost job, no SAS notifications, no port scan, no
   settings-store field, no peer-SAS ownership field.** Each was considered
   and cut as speculative for a 120 s / 12 s problem. If device proof shows
   users missing background offers, the first addition to revisit is the
   30 s repost, not another surface.
4. **Counting SAS declines against the invite can burn a code in five
   declines.** That matches TS host behavior and #33's "completed guess"
   principle; the dialog copy says to create a new code. If proof shows
   legitimate users hitting this, the one-line reconsideration is host-role
   timeout -> `abort` (explicit reject stays counted).
5. **Not checked:** actual TalkBack focus order in Material `AlertDialog` on
   the A03 build (platform behavior varies; proof step 8 is the check, and
   1.4 states the required order as acceptance, not as a guarantee);
   `AdbTunnelManager.allocateReverse` has no production caller in `node.ts`
   today (verified by search; phase 4 note 3 covers it); compose UI tests do
   not exist in this repo, so dialog behavior is covered by pure-logic tests
   plus device proof, consistent with the existing test setup.
