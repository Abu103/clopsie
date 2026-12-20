# Plan: Link Android half (issue #39 P1-P4)

## Summary

Implement the remainder of the Link Android half on top of the merged P0
(#42): an app-root incoming-offer dialog with snooze and a queue banner (P1), a
HIGH-importance background notification with Accept/Reject (P2), a blocking SAS
confirmation dialog on both pairing roles (P3), and the Samsung A03 device proof
(P4). The wire protocol, admission bounds and deadlines from #33 do not change.
No PC-side file is edited.

## User Story

As a paired Android user, I want to see and decide every incoming offer from
anywhere in the app - and to confirm the pairing numbers before trust is saved -
so that I never lose a file to an invisible two-minute deadline and never pair a
device whose SAS I did not verify.

## Problem -> Solution

Today: an offer is a row buried in the Link tab (invisible from other tabs and
from the background), and the SAS is displayed after both peers already
persisted. After: the oldest offer is a modal decision at the app root on every
tab, backgrounded offers become actionable notifications, and both pairing
roles block on one SAS dialog before consuming the invite or persisting.

## Metadata

- **Complexity**: Large (16 files across 4 phases; new UI host and broker)
- **Source PRD**: `docs/plans/link-android-half.prd.md`
- **Design spec (authoritative)**: `docs/design/link-android-half.md`
- **Protocol contract**: `docs/contracts/link-v1.md`
- **Estimated files**: 12 main + 4 test (see Files to Change)
- **Stack baseline**: Kotlin 2.5.0, AGP 9.5.3, Compose BOM 2026.12.00
  (Material 3 1.5.0), minSdk 26, targetSdk 36, compileSdk 37.1, JDK 17.
- **P0 already merged**: reverse candidate 47925, `LinkReversePortStore`,
  `LinkAdbDiagnostics`, `LinkAdbCandidateTest`. Do not redo it.

---

## UX Design

### Before

```
Record | Library | AI | Link | Settings          <- only one tab composed
                             |
                             +-- ... pairing, mDNS, peers, measurements, Send
                                 ... Incoming offers (conditional, below fold)
                                     [Accept] [Reject]
Background: no offer surface at all; offer times out after 120 s.
Pairing:    code/QR -> SPAKE2 -> peer saved -> "Last pairing SAS 123456"
            (nothing can abort after the SAS is shown)
```

### After

```
Any tab / app root:
  +--------------------------------------------------+
  | Incoming file                                     |  <- heading
  | take-2026-12-20.mp4                               |
  | From Pixel PC                                     |  <- merged meta
  | 84.2 MiB · File                                   |
  | +2 more waiting                                   |
  | Declined automatically in 01:47 if you do nothing.|
  | Decide later        [Reject] [Accept]             |
  +--------------------------------------------------+

Background (service running):
  HIGH notification "Incoming file from Pixel PC"
  "take.mp4 · 84.2 MiB · expires in about two minutes"
  [Accept] [Reject]        tap body -> opens Link tab

Pairing (both roles):
  +--------------------------------------------------+
  | Confirm pairing                                   |
  | Compare the numbers with the other device...      |
  | Device: Pixel PC                                  |
  | Fingerprint abcdef0123456789…deadbeef              |
  |            123 456                                |  <- spoken "123456"
  | Pairing is cancelled if you do nothing in 00:09.  |
  | Don't match              [Numbers match]          |
  +--------------------------------------------------+
```

### Interaction Changes

| Touchpoint | Before | After | Notes |
|---|---|---|---|
| Offer arrives, other tab | invisible | modal dialog at root | SAS dialog outranks it |
| Offer arrives, background | invisible | HIGH notification with actions | requires notification permission on 33+ |
| Offer dialog dismissed | n/a | snoozes that offer only; deadline unchanged | banner on Link tab reopens |
| Link tab offers | after Send | right after feedback, before Nearby service | queue overview |
| Client pairing | SAS recorded after success | SAS confirm blocks before `pair.confirm` | decline sends nothing |
| Host pairing | SAS recorded after persist | SAS confirm blocks before invite consume/persist | decline counts an attempt |
| Pairing card SAS line | "compare before first transfer" | "was confirmed" | digits only; peer name in last operation |

---

## Mandatory Reading

| Priority | File | Lines | Why |
|---|---|---|---|
| P0 | `docs/design/link-android-half.md` | all | The spec; sections 1-4 are the requirements, 6 the proof, 7 the phases |
| P0 | `docs/contracts/link-v1.md` | 12-40, 69-78 | Ports, pairing protocol, SAS statement |
| P0 | `AGENTS.md` | all | No local builds; hidden display first; skills every stage |
| P0 | `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt` | 92-171, 400-504, 678-744, 961-973 | State shape, offer broker, pairing/forget, singleton |
| P0 | `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt` | 120-200, 301-469, 774-780 | Candidates, pairing insertion point, timeouts |
| P0 | `android/app/src/main/java/org/clopsie/app/link/LinkServer.kt` | 20-40, 253-397, 548-558 | Callback interface, host pairing flow, windows |
| P0 | `android/app/src/main/java/org/clopsie/app/link/LinkInboxLimits.kt` | 23-68 | The broker shape to mirror |
| P0 | `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt` | 209-380, 400-580, 646-728, 1066-1123 | Tab list order, service card, countdown leaf, offer section |
| P0 | `android/app/src/main/java/org/clopsie/app/ui/ClopsieApp.kt` | 57-139 | Tab host and root layout |
| P0 | `android/app/src/main/java/org/clopsie/app/link/LinkService.kt` | all | Existing channel, notification, actions, lifecycle |
| P1 | `android/app/src/main/java/org/clopsie/app/link/LinkServicePolicy.kt` | all | Pure policy home for notification planning |
| P1 | `android/app/src/main/java/org/clopsie/app/link/LinkPairingGate.kt` | 1-135 | Attempt accounting the SAS decline feeds |
| P1 | `android/app/src/main/java/org/clopsie/app/MainActivity.kt` | 25-88 | Content-intent entry point |
| P1 | `android/app/src/main/java/org/clopsie/app/ui/SettingsScreen.kt` | 74-90 | ON_RESUME re-check pattern for permission state |
| P1 | `android/app/src/test/java/org/clopsie/app/link/LinkPairingLoopbackTest.kt` | all | Fixture to extend |
| P1 | `android/app/src/test/java/org/clopsie/app/link/LinkTransferTest.kt` | 478-513 | Broker test pattern |
| P2 | `android/app/src/test/java/org/clopsie/app/link/LinkAdbCandidateTest.kt` | 107-156 | Store/test seam pattern |
| P2 | `.github/workflows/ci.yml` | 54-104 | The only place Gradle runs |

## External Documentation

None needed. Material 3 `AlertDialog` is already used in this codebase
(`LinkScreen.kt:1191-1221`), and the stack is already pinned by the project.

Applied design gates (recorded, not re-run into the plan):

- `ui-ux-pro-max --stack jetpack-compose`: the search
  `accessible dialog focus` returns only the generic Accessibility
  "Content description" guideline. The merged spec documents that the
  modal-dialog dataset has no match, so Material 3 platform patterns are the
  fallback and the device TalkBack pass (proof step 8) is the real check.
- `design-taste-frontend`: applied as a taste bar only (hierarchy, one system,
  real content, no slop, accessible states). Its web gate and Chrome tooling do
  not run for Android work.
- `ponytail-audit` and the security pass are applied to the diff in each
  implementing PR; this plan already records their findings for the design in
  Risks and in the spec's section 8.

---

## Patterns to Mirror

### BLOCKING_BROKER
// SOURCE: android/app/src/main/java/org/clopsie/app/link/LinkInboxLimits.kt:24-68
```kotlin
class IncomingOfferBroker(private val maxPending: Int = LinkInboxLimits.MAX_PENDING_OFFERS) {
    private val pending = ConcurrentHashMap<String, CompletableFuture<Boolean>>()
    private val admission = Any()

    fun request(transferId: String, timeoutMs: Long = LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS): Boolean {
        val future = CompletableFuture<Boolean>()
        val admitted = synchronized(admission) {
            when {
                pending.containsKey(transferId) -> false
                pending.size >= maxPending -> false
                else -> { pending[transferId] = future; true }
            }
        }
        if (!admitted) return false
        return try {
            future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            false
        } finally {
            pending.remove(transferId, future)
        }
    }

    fun resolve(transferId: String, accept: Boolean): Boolean {
        val future = pending[transferId] ?: return false
        return future.complete(accept)
    }
}
```

### COUNTDOWN_LEAF
// SOURCE: android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt:707-728
```kotlin
@Composable
private fun PairingExpiryText(expiresAtMs: Long) {
    val remaining by produceState(
        initialValue = (expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L),
        expiresAtMs,
    ) {
        while (true) {
            value = (expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L)
            if (value <= 0L) break
            delay(1_000)
        }
    }
    Text(text = if (remaining > 0L) "Expires in ${Formats.duration(remaining)} · single use" else "Code expired · create a new one")
}
```

### LIFECYCLE_REFRESH
// SOURCE: android/app/src/main/java/org/clopsie/app/ui/SettingsScreen.kt:74-90
```kotlin
val lifecycleOwner = LocalLifecycleOwner.current
DisposableEffect(lifecycleOwner) {
    val observer = LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_RESUME) {
            accessibilityEnabled = InteractionAccessibilityService.isEnabled(context)
        }
    }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
}
```

### SERVICE_NOTIFICATION
// SOURCE: android/app/src/main/java/org/clopsie/app/link/LinkService.kt:154-200
```kotlin
private fun buildNotification(text: String): Notification {
    val contentIntent = PendingIntent.getActivity(
        this, 0,
        Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    ...
    return NotificationCompat.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_stat_clopsie)
        .setContentTitle("Clopsie Link is available nearby")
        .setContentIntent(contentIntent)
        .addAction(0, "Stop", stopIntent)
        .build()
}
```

### PURE_POLICY
// SOURCE: android/app/src/main/java/org/clopsie/app/link/LinkServicePolicy.kt:18-67
```kotlin
class LinkServiceLifecycle(
    private val host: LinkServiceHost,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    fun onStartCommand(intentPresent: Boolean): LinkServiceStartDecision { ... }
    fun onTimeout() { ... }
}
```

### RUNTIME_STATE
// SOURCE: android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt:167-171, 702-744
```kotlin
private fun updateState(transform: (LinkUiState) -> LinkUiState) {
    synchronized(stateLock) { _state.value = transform(_state.value) }
}

override fun requestOfferDecision(peer: PairedPeer, offer: OfferMessage): Boolean {
    ...
    return try {
        offerBroker.request(offer.transferId, LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS)
    } finally {
        removePendingOffer(offer.transferId)
    }
}

fun resolveIncomingOffer(transferId: String, accept: Boolean): Boolean {
    val resolved = offerBroker.resolve(transferId, accept)
    if (resolved) removePendingOffer(transferId)
    return resolved
}
```

### LOOPBACK_FIXTURE
// SOURCE: android/app/src/test/java/org/clopsie/app/link/LinkPairingLoopbackTest.kt:91-112
```kotlin
private class Fixture(root: File, code: String) {
    val hostIdentity = LocalLinkIdentity(UUID.randomUUID().toString(), "Host Android", LinkCrypto.generateIdentity("Clopsie host"))
    val clientIdentity = LocalLinkIdentity(UUID.randomUUID().toString(), "Client Android", LinkCrypto.generateIdentity("Clopsie client"))
    val hostStore = LinkPeerStore(File(root, "host-peers.json"))
    val clientStore = LinkPeerStore(File(root, "client-peers.json"))
    val callbacks = TestCallbacks(code)
    val server = LinkServer(hostIdentity, hostStore, File(root, "inbox"), callbacks).also { it.start(0) }
    val client = LinkClient(clientIdentity, clientStore)
    val port: Int get() = callbacks.listeningPort
    fun close() { server.stop() }
}
```

### BROKER_TEST
// SOURCE: android/app/src/test/java/org/clopsie/app/link/LinkTransferTest.kt:478-513
```kotlin
val broker = IncomingOfferBroker()
val accepted = CompletableFuture<Boolean>()
val acceptThread = Thread { accepted.complete(broker.request("offer-1", 2_000)) }
acceptThread.start()
waitForPending(broker, "offer-1")
assertTrue(broker.resolve("offer-1", true))
acceptThread.join(2_000)
assertTrue(accepted.get(1, TimeUnit.SECONDS))
```

---

## Files to Change

| File | Action | Phase | Justification |
|---|---|---|---|
| `android/app/src/main/java/org/clopsie/app/ui/LinkOfferPrompt.kt` | CREATE | 1 | `LinkPromptHost`, offer dialog, countdown and announcer leaves, pure target/prune/banner helpers |
| `android/app/src/main/java/org/clopsie/app/ui/ClopsieApp.kt` | UPDATE | 1,2,3 | Root host, snooze state, `onReviewOffer`, OPEN_LINK tab select, SAS slot |
| `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt` | UPDATE | 1,2,3 | Section move, per-offer countdown, banner param, permission honesty, SAS copy |
| `android/app/src/test/java/org/clopsie/app/link/LinkOfferPromptTest.kt` | CREATE | 1 | Pure dialog target/snooze/banner/countdown cases |
| `android/app/src/main/java/org/clopsie/app/link/LinkServicePolicy.kt` | UPDATE | 2 | `OfferNotificationPlan`, id derivation, title/text builders, display sanitizer |
| `android/app/src/main/java/org/clopsie/app/link/LinkService.kt` | UPDATE | 2 | HIGH channel, collector executing the plan, offer actions, defensive cancel |
| `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt` | UPDATE | 2,3 | `forgetPeer` cancels offers; SAS broker, state, hooks, copy, clearing |
| `android/app/src/main/java/org/clopsie/app/MainActivity.kt` | UPDATE | 2 | Receive `OPEN_LINK` extra via `onCreate`/`onNewIntent` |
| `android/app/src/test/java/org/clopsie/app/link/LinkOfferNotificationTest.kt` | CREATE | 2 | Plan/id/sanitizer cases |
| `android/app/src/main/java/org/clopsie/app/link/LinkSasConfirmation.kt` | CREATE | 3 | `PendingSasConfirmation`, `SasConfirmationBroker`, `SAS_CONFIRM_TIMEOUT_MS` |
| `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt` | UPDATE | 3 | `confirmSas` hook before `pair.confirm` |
| `android/app/src/main/java/org/clopsie/app/link/LinkServer.kt` | UPDATE | 3 | `confirmPairingSas` callback and insertion before consume/persist |
| `android/app/src/main/java/org/clopsie/app/link/LinkPairingGate.kt` | UPDATE | 3 | KDoc only: SAS decline after a verified MAC counts as a failed guess |
| `android/app/src/main/java/org/clopsie/app/ui/LinkSasPrompt.kt` | CREATE | 3 | SAS dialog |
| `android/app/src/test/java/org/clopsie/app/link/LinkSasConfirmationTest.kt` | CREATE | 3 | Broker cases |
| `android/app/src/test/java/org/clopsie/app/link/LinkPairingLoopbackTest.kt` | UPDATE | 3 | Fixture callback/counters plus the 6 cases in spec 6.2 |

`android/app/src/main/AndroidManifest.xml`: **no change**. `POST_NOTIFICATIONS`
and the non-exported `LinkService` already exist (manifest lines 7, 86-89).

## NOT Building

- PC-side (`packages/link-core`, `packages/cli-foss`) changes of any kind.
- Port scanning, alternate reverse ports, or stopping the phone listener.
- SAS notification actions or a SAS notification channel.
- New admission paths, deadline changes, or a notification repost job.
- A settings entry for the reverse port (it stays in `NearbyServiceCard`).
- Peer-SAS ownership state (forget always clears).
- Compose UI/instrumentation tests (none exist in this repo).

---

## Step-by-Step Tasks

### Phase 1 - Foreground offer prompt (P1)

#### Task 1.1: Pure prompt logic
- **ACTION**: Create `ui/LinkOfferPrompt.kt` with the pure helpers and unit-test
  them before any Compose code.
- **IMPLEMENT**:
```kotlin
fun pendingOfferDialogTarget(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): PendingIncomingOffer? =
    offers.filterNot { it.transferId in snoozedIds }.minByOrNull { it.expiresAtMs }

fun pruneSnoozedIds(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): Set<String> = snoozedIds intersect offers.map { it.transferId }.toSet()

/** The oldest offer is snoozed, so the Link tab should show its Review banner. */
fun snoozedBannerOffer(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): PendingIncomingOffer? =
    offers.minByOrNull { it.expiresAtMs }?.takeIf { it.transferId in snoozedIds }

fun offerCountdownText(remainingMs: Long): String
fun offerThresholdAnnouncement(remainingMs: Long): String?
```
  `offerCountdownText` uses `Formats.duration`, with the "if you do nothing"
  clause above 30 s and the shorter wording below. `offerThresholdAnnouncement`
  returns one stable band string (60 s, 30 s, 10 s) so the live region changes
  only at thresholds, never per second.
- **MIRROR**: `PURE_POLICY`; the spec's rule that selection helpers need no
  Compose to test.
- **IMPORTS**: `org.clopsie.app.core.Formats`, `PendingIncomingOffer`.
- **GOTCHA**: deadline order (`minByOrNull(expiresAtMs)`), not list order.
  Snooze never mutates `expiresAtMs`.
- **VALIDATE**: `LinkOfferPromptTest` cases in Testing Strategy.

#### Task 1.2: Root prompt host and offer dialog
- **ACTION**: Add `LinkPromptHost` and the offer dialog to the same file and
  mount the host at the app root.
- **IMPLEMENT**:
```kotlin
@Composable
fun LinkPromptHost(
    graph: AppGraph,
    state: LinkUiState,
    snoozedOfferIds: Set<String>,
    onSnoozeOffer: (String) -> Unit,
    onOpenLinkTab: () -> Unit,
) {
    state.pendingSasConfirmation?.let { pending ->
        LinkSasDialog(graph.link, pending)   // phase 3
        return
    }
    val target = pendingOfferDialogTarget(state.pendingOffers, snoozedOfferIds) ?: return
    LinkOfferDialog(graph.link, target, state.pendingOffers.size, onSnoozeOffer, onOpenLinkTab)
}
```
  Dialog contract:
  - `AlertDialog(onDismissRequest = { onSnoozeOffer(target.transferId) }, ...)`.
  - Title: `Incoming file` for `kind == "file"`, `Incoming recording file` for
    `"bundle-member"`, with `Modifier.semantics { heading() }`.
  - Text column: name (`bodyMedium`, semi-bold, `maxLines = 3`, ellipsis,
    control-stripped); a meta `Column` with `semantics(mergeDescendants = true)`
    reading `From <peerName>` then `<size> · File|Recording bundle member`
    (`bundleId` never shown); `+<n> more waiting` as a `TextButton` to
    `onOpenLinkTab` when `pendingCount > 1`; the countdown leaf; the threshold
    announcer leaf; `TextButton("Decide later") { onSnoozeOffer(id) }`.
  - `confirmButton`: `Button("Accept")`, `testTag("offer_accept_$id")`,
    `contentDescription = "Accept <name> from <peer>"`.
  - `dismissButton`: `TextButton("Reject")`, `testTag("offer_reject_$id")`,
    `contentDescription = "Reject <name> from <peer>"`.
  - Resolve off the main thread and never surface an error:
    `scope.launch { withContext(Dispatchers.IO) { link.resolveIncomingOffer(id, accept) } }`.
- **MIRROR**: `COUNTDOWN_LEAF` for the countdown and announcer leaves;
  `AlertDialog` in `LinkScreen.kt:1191-1221` for dialog structure.
- **IMPORTS**: `androidx.compose.material3.AlertDialog`, `Button`,
  `TextButton`, `Text`, `produceState`, `testTag`, `semantics`, `heading`,
  `liveRegion`, `LiveRegionMode.Polite`.
- **GOTCHA**: the per-second countdown text must not be the live region, or
  TalkBack reads every second for two minutes. `AlertDialog` composes the
  dismiss slot before the confirm slot; verify the real TalkBack order on the
  device instead of assuming it.
- **VALIDATE**: compiles in CI; A03 proof step 1.

#### Task 1.3: Snooze ownership and root mounting
- **ACTION**: Own the snoozed set in `ClopsieApp`, prune it, and thread the
  review callback into `LinkScreen`.
- **IMPLEMENT**:
```kotlin
var snoozedIds by rememberSaveable(
    stateSaver = listSaver(
        save = { it.toList() },
        restore = { it.toSet() },
    ),
) { mutableStateOf(emptySet<String>()) }

val linkState by graph.link.state.collectAsStateWithLifecycle()
val pendingOffers = linkState.pendingOffers
LaunchedEffect(pendingOffers) {
    snoozedIds = pruneSnoozedIds(pendingOffers, snoozedIds)
}
val reviewTarget = snoozedBannerOffer(pendingOffers, snoozedIds)

// inside the root BoxWithConstraints, sibling of Scaffold:
LinkPromptHost(
    graph = graph,
    state = linkState,
    snoozedOfferIds = snoozedIds,
    onSnoozeOffer = { snoozedIds = snoozedIds + it },
    onOpenLinkTab = { selectedIndex = ClopsieTab.LINK.ordinal },
)

// in the tab dispatch:
ClopsieTab.LINK -> LinkScreen(
    graph,
    onReviewOffer = reviewTarget?.let { target -> { snoozedIds = snoozedIds - target.transferId } },
)
```
- **MIRROR**: `PairingFormState.Saver` (`LinkScreen.kt:108-121`) for a
  `listSaver` over strings.
- **GOTCHA**: `Set<String>` is not directly Bundle-saveable; save a list.
  Selecting the Link tab must not unsnooze - only Review, resolve, expiry, or a
  newer target does. This is the one deliberate deviation from the spec's
  pseudocode: `ClopsieApp` collects once and passes `state` down, because
  pruning and the banner decision need the same list.
- **VALIDATE**: `LinkOfferPromptTest` prune case; proof step 2.

#### Task 1.4: Link tab section move, countdown, banner
- **ACTION**: Move `IncomingOffersSection` above the fold and extend it.
- **IMPLEMENT**:
  - Move the conditional item from `LinkScreen.kt:349-358` to immediately after
    `LinkFeedback` (line 217) and before `NearbyServiceCard` (line 219).
  - Add the per-offer countdown leaf under the meta text of each offer row.
  - Add the banner as the first child of the section card when
    `snoozedBannerOffer` is non-null: `"An incoming file is waiting. Review it
    before it expires."` plus `TextButton("Review") { onReviewOffer?.invoke() }`.
  - `LinkScreen(graph: AppGraph, onReviewOffer: (() -> Unit)? = null)`; nothing
    else in the screen changes.
- **MIRROR**: `COUNTDOWN_LEAF`; existing `IncomingOffersSection` buttons.
- **GOTCHA**: keep the section conditional on `pendingOffers.isNotEmpty()`;
  keep its Accept/Reject buttons in this phase (the spec's audit says removing
  them is a possible later simplification, not a requirement).
- **VALIDATE**: proof steps 1-2.

#### Task 1.5: Prompt tests
- **ACTION**: Create `LinkOfferPromptTest.kt`.
- **IMPLEMENT**: cases in Testing Strategy (target order, snooze fallback, all
  snoozed, empty, prune, banner, countdown wording at 61 s/30 s/29 s/0,
  threshold bands at 61 s/60 s/31 s/30 s/11 s/10 s).
- **GOTCHA**: no Compose test rule in this repo - test only pure functions.
- **VALIDATE**: CI `:app:testDebugUnitTest`.

### Phase 2 - Background offer notifications (P2)

#### Task 2.1: Pure notification policy
- **ACTION**: Extend `link/LinkServicePolicy.kt`.
- **IMPLEMENT**:
```kotlin
data class OfferNotificationPlan(
    val post: List<PendingIncomingOffer>,
    val cancelIds: List<Int>,
)

fun planOfferNotifications(
    previous: List<PendingIncomingOffer>,
    current: List<PendingIncomingOffer>,
): OfferNotificationPlan

/** Stable per offer; base 2002 so it can never be the 2001 service id. */
fun offerNotificationId(transferId: String): Int = 2002 + (transferId.hashCode() and 0xFFFF)

fun offerNotificationTitle(offer: PendingIncomingOffer): String
fun offerNotificationText(offer: PendingIncomingOffer): String
fun sanitizeDisplayText(raw: String, maxCodePoints: Int = 80): String
```
  Title: `Incoming file from <peer>` / `Incoming recording file from <peer>`.
  Text: `<name> · <size> · expires in about two minutes` (`Formats.bytes`).
  `planOfferNotifications`: `post` = ids in `current` absent from `previous`
  (distinct, current order); `cancelIds` = ids for offers in `previous` absent
  from `current`, distinct.
- **MIRROR**: `AccessibilityEventMapper.sanitizeLabel`
  (`interactions/AccessibilitySignalMapper.kt:138-156`) for control/whitespace
  collapsing - reimplemented locally so Link does not depend on the
  interaction-capture domain.
- **GOTCHA**: truncate by code points, never by UTF-16 units, or an emoji
  becomes a broken surrogate. Cap at 80 code points for both name and peer.
- **VALIDATE**: `LinkOfferNotificationTest`.

#### Task 2.2: Service channel, collector, actions
- **ACTION**: Wire the plan into `LinkService`.
- **IMPLEMENT**:
  - Companion: `ACTION_OFFER_ACCEPT`, `ACTION_OFFER_REJECT`,
    `EXTRA_TRANSFER_ID`, `CHANNEL_OFFERS_ID = "clopsie_link_offers"`.
  - `onCreate`: keep `clopsie_link` (LOW, 2001) and create
    `clopsie_link_offers` (HIGH, name "Incoming Link files", description
    "Files offered by paired devices. Nothing is saved until you accept.").
    Start a collector in `scope` over `runtime.state`:
```kotlin
var previous = emptyList<PendingIncomingOffer>()
runtime.state.collect { state ->
    val plan = planOfferNotifications(previous, state.pendingOffers)
    previous = state.pendingOffers
    plan.post.forEach(::notifyOffer)
    plan.cancelIds.forEach { id ->
        manager?.cancel(id)
        postedOfferIds.remove(id)
    }
}
```
  - `onStartCommand`, before `ACTION_STOP` handling:
```kotlin
if (intent?.action == ACTION_OFFER_ACCEPT || intent?.action == ACTION_OFFER_REJECT) {
    val transferId = intent.getStringExtra(EXTRA_TRANSFER_ID)
    val accept = intent.action == ACTION_OFFER_ACCEPT
    if (transferId != null) {
        scope.launch(Dispatchers.IO) {
            try { runtime.resolveIncomingOffer(transferId, accept) } catch (_: Exception) { }
        }
    }
    return START_NOT_STICKY
}
```
  - `notifyOffer`: `NotificationCompat` with
    `setContentIntent` (MainActivity + `FLAG_ACTIVITY_SINGLE_TOP` +
    `EXTRA_OPEN_LINK = transferId`), accept/reject actions as
    `PendingIntent.getService` with the offer's id as request code (accept),
    id + 1 (reject), id + 2 (content), all `FLAG_UPDATE_CURRENT or
    FLAG_IMMUTABLE`, `.setAutoCancel(true)`, channel `clopsie_link_offers`,
    small icon `R.drawable.ic_stat_clopsie`. Track posted ids.
  - `onDestroy`: cancel the collector job and cancel every tracked offer
    notification before `super.onDestroy()`.
  - Wrap notify/cancel in `try/catch` exactly like `notifyListening`; a denied
    permission must never stop the listener.
- **MIRROR**: `SERVICE_NOTIFICATION` for PendingIntent flags and the
  best-effort catch.
- **IMPORTS**: `androidx.core.app.NotificationCompat`, `android.app.PendingIntent`,
  `kotlinx.coroutines.Job`, `Dispatchers`.
- **GOTCHA**: `PendingIntent` equality ignores extras, so every action and
  every offer needs a distinct request code or offers clobber each other. The
  collector may be cancelled before it observes the final empty list
  (`stopEngine` on destroy or timeout), so `onDestroy` must cancel tracked ids
  itself; do not rely on the diff alone.
- **VALIDATE**: `LinkOfferNotificationTest`; proof steps 3-4.

#### Task 2.3: Content intent and tab selection
- **ACTION**: Handle the `OPEN_LINK` extra.
- **IMPLEMENT** in `MainActivity`:
```kotlin
companion object { const val EXTRA_OPEN_LINK = "org.clopsie.app.extra.OPEN_LINK" }
private val openLinkRequest = mutableStateOf<String?>(null)
// onCreate, before setContent:
openLinkRequest.value = intent?.getStringExtra(EXTRA_OPEN_LINK)
// new:
override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    openLinkRequest.value = intent.getStringExtra(EXTRA_OPEN_LINK)
}
```
  Pass `openLinkTransferId = openLinkRequest.value` and
  `onOpenLinkHandled = { openLinkRequest.value = null }` to `ClopsieApp`; add
  `LaunchedEffect(openLinkTransferId) { if (openLinkTransferId != null) { selectedIndex = ClopsieTab.LINK.ordinal; onOpenLinkHandled() } }`.
  The dialog renders regardless of tab; the tab selection just lands on the
  queue overview.
- **MIRROR**: `MainActivity`'s existing single-activity setup; no manifest
  change.
- **GOTCHA**: `onNewIntent` only fires when the activity is already on top;
  `onCreate` must handle the cold-start case or the tap does nothing after the
  process died. `collectAsStateWithLifecycle` semantics of the state value make
  the selection happen when the activity is resumed.
- **VALIDATE**: proof step 3 (tap body opens Link tab).

#### Task 2.4: Revocation cancels pending offers
- **ACTION**: In `LinkRuntime.forgetPeer`, before removing the peer, resolve
  that peer's pending offers with `false`.
- **IMPLEMENT**:
```kotlin
val pendingForPeer = _state.value.pendingOffers.filter { it.peerId == peerId }
pendingForPeer.forEach { offerBroker.cancel(it.transferId) }
```
  The state rows are removed by the existing broker `finally` path
  (`requestOfferDecision` removes each on unblock), and the service diff
  cancels the notifications.
- **GOTCHA**: `offerBroker.cancel` completes the future with `false`, which is
  the same path as reject - the server thread unblocks and sends the existing
  reject. Do not remove the state row directly; the `finally` owns it.
- **VALIDATE**: code review; the diff/plan tests; existing suites green.

#### Task 2.5: Permission honesty
- **ACTION**: Show the denied state persistently and extend the post-start
  message.
- **IMPLEMENT** in `NearbyServiceCard`:
  - `var notificationsGranted by remember { mutableStateOf(notificationsAllowed(context)) }`
    with a `DisposableEffect` ON_RESUME refresh mirroring `LIFECYCLE_REFRESH`
    (`SDK_INT >= 33` only; below 33 it is install-time).
  - When `serviceActive && SDK_INT >= 33 && !notificationsGranted`, a small
    error-colored line: `"Notifications are off, so incoming-file alerts won't
    reach you in the background; offers expire after two minutes if you are not
    looking."`
  - The permission-launcher result message appends the same sentence when
    denied.
- **GOTCHA**: never launch a permission request from the warning; only the
  Start button flow asks (existing behavior).
- **VALIDATE**: proof step 4.

#### Task 2.6: Notification tests
- **ACTION**: Create `LinkOfferNotificationTest.kt`.
- **IMPLEMENT**: cases in Testing Strategy.
- **VALIDATE**: CI.

### Phase 3 - SAS confirm on both roles (P3)

#### Task 3.1: SAS broker
- **ACTION**: Create `link/LinkSasConfirmation.kt`.
- **IMPLEMENT**:
```kotlin
// Parent decision (2026-12-20): 105 s sits under the 120 s interactive
// pairing windows merged in #40, leaving 15 s for the confirm/reject round trip.
const val SAS_CONFIRM_TIMEOUT_MS = 105_000L

@Immutable
data class PendingSasConfirmation(
    val id: Long,
    val sas: String,
    val peerName: String,
    val peerFingerprint: String,
    val role: String,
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
  `confirm` allocates `AtomicLong` ids, refuses immediately if one is pending
  (`false`), publishes the pending value, blocks on a `CompletableFuture` with
  `timeoutMs`, and in `finally` clears the publication only when the pending id
  still matches (call `onPending(null)` outside the lock).
- **MIRROR**: `BLOCKING_BROKER`.
- **GOTCHA**: timeout and a stale resolve both return `false` - the safe
  default. Never publish the SAS anywhere but `onPending` and never persist it.
- **VALIDATE**: `LinkSasConfirmationTest`.

#### Task 3.2: Client confirm hook
- **ACTION**: Gate `pair.confirm` in `LinkClient`.
- **IMPLEMENT**: add
  `confirmSas: (sas: String, peerName: String, peerFingerprint: String) -> Boolean = { _, _, _ -> true }`
  to `pair`, `pairWithQr` and `pairInternal` (last parameter, so named callers
  keep compiling). Insert after the `expectedSas` check:
```kotlin
if (!confirmSas(keyResult.sas, session.remoteDevice.name,
        LinkCrypto.normalizeFingerprint(remoteFingerprint))) {
    throw LinkOperationException("SAS not confirmed: pairing cancelled before saving the peer.")
}
session.send(PairConfirmMessage(keyResult.confirmAHex))
```
- **GOTCHA**: keep the existing persist-after-host-MAC order untouched. The
  default exists only so tests/callers compile; production (`LinkRuntime`)
  always passes the broker hook.
- **VALIDATE**: loopback cases 1, 5, 6.

#### Task 3.3: Host confirm callback
- **ACTION**: Add the callback and insertion to `LinkServer`.
- **IMPLEMENT**: `LinkServerCallbacks` gains, with no default:
```kotlin
/** Blocking: true confirms the SAS shown to the human; false aborts before the invite is consumed. */
fun confirmPairingSas(peerName: String, peerFingerprint: String, sas: String): Boolean
```
  In `handleConnection`, after `verifyConfirmation("A", confirm.mac)` succeeds
  and before `consumePairingInvite`:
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
```
- **MIRROR**: the existing verify-failure branch (`LinkServer.kt:358-363`).
- **GOTCHA**: set `pairingAttemptId = null` after `failPairingAttempt`, or the
  `finally` aborts the attempt that was just counted. The callback runs on the
  session thread and may block for up to 105 s. Task 3.7 raises Android's own
  pairing windows to 120 s (matching #40) and the gate attempt deadline to
  135 s, so the dialog always resolves before either bound.
- **VALIDATE**: loopback cases 2-4.

#### Task 3.4: Runtime wiring and copy
- **ACTION**: Own the broker and change the SAS copy in `LinkRuntime`.
- **IMPLEMENT**:
  - `LinkUiState` gains `pendingSasConfirmation: PendingSasConfirmation? = null`.
  - `private val sasBroker = SasConfirmationBroker(onPending = { pending ->
    updateState { it.copy(pendingSasConfirmation = pending) } })`.
  - `pairPeer`/`pairPeerWithQr` pass
    `confirmSas = { sas, peerName, fingerprint -> sasBroker.confirm(peerName, fingerprint, sas, "client") }`.
  - `override fun confirmPairingSas(...) = sasBroker.confirm(peerName, peerFingerprint, sas, "host")`.
  - `fun resolveSasConfirmation(id: Long, confirmed: Boolean) = sasBroker.resolve(id, confirmed)`.
  - `stopEngine` and `onServiceTimeout` call `sasBroker.cancelAll()` and clear
    `pendingSasConfirmation` (a blocked pairing thread must never outlive the
    service).
  - `pairPeer`/`pairPeerWithQr` success copy: `"Paired with <name> · SAS confirmed"`;
    `onPairingSas` (host) sets the same and keeps `lastPairingSas = sas`.
  - `createPairingCode` and `forgetPeer` set `lastPairingSas = null`.
- **MIRROR**: `RUNTIME_STATE`.
- **GOTCHA**: `onPending` is called from a pairing thread; `updateState` is
  already synchronized. Never put the SAS in a notification, log, error string
  or persistent store.
- **VALIDATE**: loopback cases plus code review.

#### Task 3.5: SAS dialog
- **ACTION**: Create `ui/LinkSasPrompt.kt`, rendered first by `LinkPromptHost`.
- **IMPLEMENT**:
  - `AlertDialog(onDismissRequest = { resolve(false) }, ...)`.
  - Title `Confirm pairing` with `heading()`.
  - Body: instructions; `Device: <peerName>`; `Fingerprint <first16>…<last8>`;
    the SAS `displaySmall`, `FontWeight.Black`, monospace,
    `letterSpacing = 6.sp`, grouped `123 456` for display, with
    `contentDescription = "Confirmation number 123456"` (ungrouped);
    countdown leaf `"Pairing is cancelled if you do nothing in <duration>."`;
    threshold announcer at 60 s, 30 s and 10 s only.
  - Buttons: `TextButton("Don't match")` `testTag("sas_reject")` ->
    `resolve(false)`; `Button("Numbers match")` `testTag("sas_confirm")` ->
    `resolve(true)`.
  - Host only (`pending.role == "host"`): `"If the numbers don't match, create a
    new pairing code and check the code on both devices."`
  - Resolve off the main thread:
    `withContext(Dispatchers.IO) { link.resolveSasConfirmation(pending.id, confirmed) }`.
- **MIRROR**: `COUNTDOWN_LEAF`; `PairingCard` code style
  (`LinkScreen.kt:672-680`).
- **GOTCHA**: back and outside tap mean "do not confirm" - there is no safe
  "later" for a 105 s window. Announce at 60/30/10 s only; the countdown is not
  the live region.
- **VALIDATE**: proof step 5 and 8.

#### Task 3.6: Pairing tests
- **ACTION**: Extend the loopback fixture and create the broker test.
- **IMPLEMENT**: `TestCallbacks` implements `confirmPairingSas` recording
  `confirmCalls` and returning a configurable result, and `failPairingAttempt`
  increments `failedAttempts`. Cases 1-6 in Testing Strategy.
- **GOTCHA**: case 1 (client declines) closes the client session before
  `pair.confirm`; the host read gets EOF and aborts uncounted, so the test must
  not wait for a timeout. Always `fixture.close()` in `finally` to avoid the
  known teardown flake.
- **VALIDATE**: CI, all loopback cases.

#### Task 3.7: Align Android pairing windows with #40
- **ACTION**: `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt:777`,
  `LinkServer.kt:550`, `LinkPairingGate.kt:133`.
- **IMPLEMENT**: raise `PAIRING_TIMEOUT_MS` 15_000 -> 120_000 and
  `PAIRING_WINDOW_MS` 30_000 -> 120_000; raise
  `DEFAULT_ATTEMPT_DEADLINE_MS` 60_000 -> 135_000 so a pending attempt is not
  marked stale while a 105 s dialog is still open. Non-interactive behaviour is
  unchanged because these are upper bounds, not delays.
- **MIRROR**: `packages/link-core/src/node.ts`
  `LINK_INTERACTIVE_PAIRING_TIMEOUT_MS = 120_000` (merged in #40).
- **GOTCHA**: the gate's stale-attempt recovery is what made a 60 s deadline
  safe; keeping it below the dialog would let a second pairing attempt start
  and count against the same source while the first dialog is open.
- **VALIDATE**: unit test pins all three constants and that an explicit attempt
  deadline still overrides; loopback delayed-confirm case at 90 s succeeds;
  non-interactive pairing still times out at its existing value.

### Phase 4 - A03 device proof (P4, no code)

Run spec 6.3 end to end against CI artifacts. Use phonedriver for the phone
(default A03) and raw adb only where the tunnel commands require it, with
`-s <serial>`. The app UI runs on the hidden display; notification/heads-up
steps use the main display because system notifications are not on the virtual
display (allowed on the A03 when the hidden display cannot do the action).
Uninstall the test clone when done and redact identifiers in screenshots.

1. **Foreground offer**: service on, Link tab at top. PC
   `clopsie link send <file> --to <phone>`: dialog appears without scrolling
   with name/peer/size/countdown; accept lands in Transfers. Repeat from the
   Record tab (dialog there too) and reject.
2. **Snooze**: send; tap outside or "Decide later"; Record stays usable; the
   Link tab banner + section show the countdown; "Review" reopens; accept from
   the section.
3. **Background offer**: home screen, service on. Send: HIGH heads-up appears;
   accept from the notification; file arrives and the notification clears.
   Send again, let it expire: the sender sees reject and the notification
   disappears.
4. **Permission denied (API 33+)**: deny notifications, restart the service
   from the card; confirm the honest warning text and that a background offer
   produces no alert while a foreground return shows the correct state.
   Re-grant afterwards.
5. **SAS both roles**: (a) phone creates a code, PC pairs as client with the
   interactive CLI; the phone host dialog shows the matching SAS; "Numbers
   match" completes pairing. (b) Repeat with "Don't match": PC gets the SAS
   reject, paired peers unchanged, the same code pairs successfully right
   after. (c) Phone pairs manually to the PC listener: the client dialog
   appears before completion; decline once (PC persists nothing), then accept.
6. **ADB reverse happy path**: PC
   `adb -s <serial> reverse tcp:47925 tcp:47923` and `clopsie link listen`;
   on the phone Measure transports shows ADB available at 127.0.0.1:47925;
   send text and a file phone-to-PC with ADB preference; PC receives both;
   send PC-to-phone over LAN and confirm the offer dialog.
7. **Conflicts**: (a) phone port 47926 while the PC forwards 47925: Measure
   shows ADB unavailable with the unreachable message naming 47926 and the
   command. (b) Try to save 47923 and 47924: inline errors, no save. (c) Stop
   the PC listener with the tunnel still present: Measure shows the timeout
   message. Restore 47925 and re-measure green.
8. **TalkBack pass**: offer traversal order and threshold announcements; SAS
   digit reading and button order; countdown does not announce every second.
9. **Expiry honesty**: let one offer and one SAS dialog expire; nothing is
   persisted and the fixed strings appear with no SAS or code in any visible
   text or screenshot.
10. Uninstall the test clone; confirm no Clopsie data remains on the A03.

---

## Testing Strategy

| Test file | Cases | Type |
|---|---|---|
| `LinkOfferPromptTest.kt` (new) | target is earliest deadline; snoozed earliest yields the next; all snoozed -> null; empty -> null; prune drops resolved ids; banner only when the oldest is snoozed; countdown wording at 61 s / 30 s / 29 s / 0; announcement bands at 61/60/31/30/11/10 s and null elsewhere | unit |
| `LinkOfferNotificationTest.kt` (new) | plan posts only newly admitted ids; cancels only departed ids; ids are stable and never 2001; duplicate current ids post once; title/text for file and bundle-member; sanitizer strips newlines/control chars, collapses spaces, keeps emoji whole and caps at 80 code points | unit |
| `LinkSasConfirmationTest.kt` (new) | resolve(true/false) unblocks `confirm` with that value and publishes/clears via `onPending`; timeout returns false (injected short timeout); a second concurrent `confirm` returns false immediately; stale id resolve returns false; `cancelAll` unblocks with false; id never reused | unit |
| `LinkPairingWindowTest.kt` (new) | `PAIRING_TIMEOUT_MS` and `PAIRING_WINDOW_MS` are 120_000, gate deadline 135_000, explicit deadline overrides, 105 s SAS budget is below both windows | unit |
| `LinkPairingLoopbackTest.kt` (extend) | (1) client declines: throws "SAS not confirmed", neither store persists, host invite not consumed; (2) host declines: client gets the SAS reject, neither store persists, `failedAttempts == 1`, the same code succeeds on retry; (3) both confirm: existing happy-path assertions plus `confirmCalls == 1` per role; (4) timeout via a short-timeout broker: same as decline for both roles, no hang; (5) `expectedSas` mismatch aborts before the hook (invocation count 0); (6) wrong code still persists nothing | integration |
| Existing suites | `LinkPairingGateTest`, `LinkTransferTest`, `LinkProtocolTest`, `LinkConformanceTest`, `LinkScoringTest`, `LinkStoreTest`, `LinkCryptoTest`, `PairingQrTest`, `LinkAdbCandidateTest`, `LinkAdbDiagnosticsTest`, `LinkServiceTimeoutTest` stay green unchanged | regression |

### Edge Cases Checklist

- [ ] Offer expires while its dialog is open -> target advances, no app-wide error
- [ ] Eighth offer pending -> ninth is rejected before the dialog (existing bound)
- [ ] Snoozed offer resolves/expires -> snoozed id pruned
- [ ] New offer arrives while an older one is snoozed -> newer urgent one becomes the target
- [ ] Service stopped or six-hour timeout -> every offer notification cancelled, brokers released
- [ ] Peer forgotten while its offer dialog is open -> offer resolved false, notification cancelled
- [ ] Notification permission denied -> no crash, in-app surfaces still work
- [ ] SAS dialog open when the app is backgrounded -> 105 s timeout rejects (host) / aborts locally (client)
- [ ] Second pairing attempt while a SAS dialog is pending -> broker returns false immediately
- [ ] Stale SAS resolve (dialog from a previous attempt) -> returns false, changes nothing

## Validation Commands

No local Gradle on the dev laptop (`AGENTS.md`). Local checks are limited to:

```bash
git diff --check
git status --short
```

The required suite runs in GitHub Actions, `.github/workflows/ci.yml` android job:

```bash
./gradlew --no-daemon --stacktrace :app:testDebugUnitTest :app:lintDebug :app:assembleDebug :app:assembleBenchmarkRelease :benchmark:assembleBenchmarkRelease
```

EXPECT: `testDebugUnitTest` green including every new case above,
`lintDebug` with no new errors, both APKs assembled. Attach the workflow run
link to the PR; do not claim green without reading the run.

`.github/` is not touched, so `node scripts/workflow-pins.test.mjs` is not
required by this change (run it anyway if a workflow file ever changes).

## Acceptance Criteria

- [ ] P1: dialog appears on every tab for the oldest offer; snooze hides only that
      offer, never changes a deadline; the Link tab banner reopens it; the
      section sits above `NearbyServiceCard` with a countdown.
- [ ] P2: one HIGH notification per offer while the service runs; Accept/Reject
      resolve through the broker; every exit path cancels it; tapping the body
      opens the Link tab; permission denial is stated honestly.
- [ ] P3: no peer persists on either role without `confirm` returning true;
      decline and timeout send no confirm (client) or reject and count an
      attempt (host); a second attempt with the same code can succeed after a
      host decline.
- [ ] P4: all ten proof steps pass with evidence.
- [ ] Existing #33 bounds unchanged; all existing suites green.
- [ ] No SAS, code, QR secret or fingerprint beyond the existing truncated
      display appears in notifications, logs, errors or screenshots.
- [ ] No PC-side file changed; no manifest change; no new dependency.

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| SAS dialog budget vs peer windows | Low | High | Decided: 105 s dialog under 120 s windows (Task 3.7), 135 s gate deadline; test pins all three |
| Pairing thread blocked forever | Low | High | Broker timeout always completes with false; service stop/timeout cancels all |
| SAS declines burn the invite | Medium | Medium | Dialog copy tells the user to create a new code |
| Notification diff misses the final empty state | Medium | Medium | `onDestroy` cancels tracked ids directly |
| PendingIntent extras clobbered across offers | Medium | Medium | Unique request code per offer and action |
| Loopback teardown flake | Medium | Medium | Fixture close in `finally`, bounded waits |
| Snooze state restored but offer gone | Low | Low | Prune on every pending list change |

## Notes and Open Decisions

- **SAS timeout (decided 2026-12-20)**: #40 merged 120 s interactive pairing
  windows on the TS side. Parent decision: `SAS_CONFIRM_TIMEOUT_MS` is 105 s
  and Task 3.7 raises Android's own client/server windows to 120 s and the gate
  attempt deadline to 135 s. No longer open.
- **Pairing card copy**: the spec asks for "was confirmed with <peerName>", but
  the state deliberately has no peer field for the SAS. The plan puts the
  digits in the card ("Last pairing SAS <digits> was confirmed.") and the peer
  name in `lastOperation` ("Paired with <name> · SAS confirmed"). A parent
  decision can add a field if the combined line is required.
- **Spec file-list correction**: section 4.1 requires `MainActivity` and
  `ClopsieApp` changes for the content intent, but the phase 2 list omits them.
  This plan includes them.
- **Section buttons**: retained; removing them is a follow-up only if proof
  shows they are redundant with the dialog.
- **Queue line affordance**: the spec passes `onOpenLinkTab` into the host but
  does not say what uses it. The plan makes the `+<n> more waiting` queue line
  a `TextButton` to the Link tab so the parameter has a real consumer; revert
  it to plain text if the parent prefers no extra affordance.
