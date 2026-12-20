# Link Android half

## Problem

A paired Android user who receives a file offer can miss it entirely. The offer
prompt is a conditional row deep in the Link tab's scroll list, and only the
selected tab is composed, so an offer that arrives while the user is on Record,
Library, AI or Settings, or while the app is backgrounded, times out silently
after two minutes and the sender is rejected. Pairing has the inverse problem:
the SAS is shown only after both sides already persisted the peer, so a user who
notices a mismatch has nothing left to abort. Both defects are the Android half
of #39; the PC half shipped in #29, and the reverse-port half (P0, #42) is
merged.

## Evidence

- `android/app/src/main/java/org/clopsie/app/ui/LinkScreen.kt:349-358` -
  `IncomingOffersSection` renders only when `pendingOffers.isNotEmpty()` and
  sits after Send, paired peers, measurements and mDNS peers in the lazy list.
- `android/app/src/main/java/org/clopsie/app/ui/ClopsieApp.kt:123-135` -
  `saveableStateHolder.SaveableStateProvider` composes only the selected tab,
  so nothing inside `LinkScreen` can render while another tab is selected.
- `android/app/src/main/java/org/clopsie/app/link/LinkRuntime.kt:702-732` -
  an admitted offer blocks the server session thread in
  `IncomingOfferBroker.request` for
  `LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS = 120_000`; timeout returns
  `false` and the sender receives
  `RejectMessage("Declined or timed out on this device")`
  (`LinkServer.kt:443-451`). At most 8 offers wait globally and 4 per session.
- `android/app/src/main/java/org/clopsie/app/link/LinkClient.kt:424-430` -
  `onSas` fires, then the optional `expectedSas` check, then
  `PairConfirmMessage` is sent immediately. `LinkScreen` never supplies
  `expectedSas`, so no human gates the client role.
- `android/app/src/main/java/org/clopsie/app/link/LinkServer.kt:385-395` -
  the host persists the peer and fires `onPairingSas` before sending
  `pair.accept`; the SAS text in `PairingCard` is post-hoc and cannot abort.
- `docs/design/link-android-half.md` sections 1-4 (merged design spec) and
  `docs/contracts/link-v1.md:78`: "A numeric SAS can be compared out of band
  when both screens are visible."
- P0 is already in the tree: `LinkProtocol.ADB_REVERSE_PORT = 47925`,
  `LinkReversePortStore`, `LinkAdbDiagnostics`, and
  `LinkClient.endpointsFor` skipping reserved ports (`LinkClient.kt:129-133`).
- Assumption - needs validation via the A03 device proof: that users actually
  miss offers in these states and that the three surfaces are the right set.
  The spec's proof checklist is that validation.

## Users

- **Primary**: a paired Android user (Samsung A03 first) receiving files from a
  PC while using any tab or while the app is backgrounded, who must decide
  within 120 s or lose the transfer.
- **Same user, pairing**: they pair a PC by code or QR and must be able to
  compare a six-digit SAS and abort before either device saves trust.
- **Not for**: PC CLI operators (the PC half is parent-owned), and unpaired
  devices (the server still refuses all data before pairing).

## Hypothesis

We believe **app-root offer prompting, background offer notifications and a
blocking SAS confirm on both pairing roles** will **make every offer decidable
from any app state and make every pairing human-verified** for **paired Android
users**. We'll know we're right when the A03 proof shows offers accepted and
rejected from every tab and from the background notification, and loopback
tests show zero peer persistence on SAS decline or timeout.

## Success Metrics

| Metric | Target | How measured |
|---|---|---|
| Offers visible from any tab without scrolling | 100% of proof offers | A03 proof steps 1-2 |
| Background offers surfaced | HIGH notification posted at admission while backgrounded | A03 proof step 3 |
| Pairings persisted without SAS confirmation | 0 | `LinkPairingLoopbackTest` decline/timeout cases |
| Existing #33 bounds changed | 0 | constants diff plus existing suites green |
| TalkBack traversal | title, name, merged meta, countdown thresholds, Reject before Accept; no per-second announcement | A03 proof step 8 |
| Snooze never extends a deadline | `expiresAtMs` unchanged after snooze | unit test plus proof step 2 |
| Pairing windows respected | SAS confirm fits the peer's wait on every role | 12 s constant test plus proof step 5 |

## Scope

**MVP**: P1 app-root offer dialog with snooze and queue banner; P2 HIGH
background offer notification with Accept/Reject and permission honesty; P3 SAS
confirm dialog gating both pairing roles; P4 A03 device proof.

**Out of scope**

- PC-side changes - parent-owned (spec section 7 companion notes).
- Port scanning or fallback reverse ports - P0 settled 47925 with honest
  diagnostics.
- SAS notification actions - pairing starts in the foreground (spec 3.5).
- Any new admission path, deadline, or notification repost job - speculative
  until proof shows misses.
- A settings entry for the reverse port - the field lives in
  `NearbyServiceCard`.
- A peer-SAS ownership field - forget always clears the SAS (spec 3.6).
- Compose UI tests - the repo has none; pure-logic tests plus device proof.

## Delivery Milestones

| # | Milestone | Outcome | Status | Plan |
|---|---|---|---|---|
| 1 | P1 Offer prompt | The oldest offer is a modal decision on any tab; snooze and a queue banner keep it recoverable | pending | `docs/plans/link-android-half.plan.md` |
| 2 | P2 Background notifications | Offers surface as HIGH notifications with Accept/Reject while the service runs, with honest permission copy | pending | same |
| 3 | P3 SAS confirm both roles | No peer is saved on either side unless the human confirmed the matching numbers | pending | same |
| 4 | P4 A03 proof | Every proof step passes on the A03 against CI artifacts, with workflow links and redacted screenshots | pending | same |

## Open Questions

- [ ] **SAS budget**: the spec pins `SAS_CONFIRM_TIMEOUT_MS = 12_000` against
  15 s peer windows, but #40 has since merged 120 s interactive pairing windows
  on the TS side (`packages/link-core/src/node.ts`,
  `LINK_INTERACTIVE_PAIRING_TIMEOUT_MS`). Keep 12 s or raise it? TBD - needs
  validation via reading `node.ts` and the CLI pairing prompt, then a parent
  decision. The plan pins 12 s per the merged spec until decided.
- [ ] Do the offer section's Accept/Reject buttons stay now that the dialog
  exists? TBD - needs validation via proof steps 1-2 (the spec's ponytail audit
  says removing them is a safe simplification).
- [ ] Actual TalkBack order inside Material 3 `AlertDialog` on the A03 build.
  TBD - needs validation via proof step 8.
- [ ] Is a 30 s notification repost needed? TBD - needs validation via proof
  step 3.
- [ ] Exact wording of the "last pairing SAS" card line: the spec wants "with
  `<peerName>`" but the state deliberately has no peer field. TBD - needs
  validation via a parent decision (plan proposes digits in the card, peer name
  in `lastOperation`).

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| 12 s SAS budget is tight for TalkBack users | Medium | High | Honest countdown; #40 makes raising the constant viable; a test pins the current value |
| SAS declines burn the invite (5 global, 2 per source) | Medium | Medium | Dialog copy says to create a new code; the spec flags abort-vs-count as a one-line reconsideration |
| A blocked pairing thread never releases | Low | High | Broker timeout always completes with `false`; no UI resolve path means timeout |
| Notification permission denied on API 33+ | Medium | Medium | Honest persistent warning; in-app dialog and section remain the fallback |
| Loopback pairing test teardown flake | Medium | Medium | Fixture close in `finally`; keep timeouts short and bounded |
| Snoozed ids pruned incorrectly or saved across restart | Low | Low | Pure helper tests; `listSaver` over strings |

---

*Status: DRAFT - requirements only. Implementation planning:
`docs/plans/link-android-half.plan.md`.*
