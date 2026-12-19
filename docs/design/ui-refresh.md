# Clopsie UI refresh spec (issue #35)

Scope: Android app only, Jetpack Compose, Material 3 Expressive. This document changes no code.
It is the contract for later Android implementation sessions. Values are final unless marked
"verify on device" or "judgment call".

Ground truth in current code (`android/app/src/main/java/org/clopsie/app/ui/**`):

- `theme/Theme.kt`: `MaterialExpressiveTheme`, `MotionScheme.expressive()` with standard fallback
  for reduced motion, dynamic color on API 31+. Light fallback is `expressiveLightColorScheme()`;
  dark fallback is plain `darkColorScheme()` (asymmetry to fix, see 2.1).
- `ClopsieApp.kt`: 5 tabs (Record, Library, AI, Link, Settings), bottom bar under 600dp, rail at
  600dp and up, custom Canvas tab icons, nav container `surfaceContainer`.
- `Components.kt`: `ScreenList` (20dp horizontal padding, 880dp max width, 18dp vertical padding),
  `SectionCard` (extraLarge shape, `surfaceContainerLow`, 18dp padding), `StatusPill` (circle,
  4 tones, `labelSmall` bold, labels uppercased at call sites), `ChoiceChips`, `SkeletonLine`,
  `BrandWordmark`, `ScreenTitle` (`headlineMedium` Black).
- Record owns the one strong moment today: `RecordPulse` canvas plus monospace `displayMedium`
  timer. Library is a 300dp adaptive grid. Providers, Link, Settings, Power are long stacks of
  equal-weight `SectionCard`s. Settings already exposes theme mode, dynamic color, reduced motion.

## 1. Direction: hybrid, keep the shell, borrow only personalization and momentum

| Option | What it means | Verdict |
|---|---|---|
| Keep | Token-level tidy only | Rejected. Flat hierarchy (every card same weight), the wordmark repeats on all 5 screens and says nothing, six all-caps pills per screen read as noise, and only Record has a focal point. |
| Restyle after Orion Store | Hero carousels, swimlanes, category cards, palette maker | Rejected. Orion sells discovery across thousands of apps; Clopsie has 5 fixed jobs. Carousels would add scroll to screens that must answer "is it recording?" and "is the bridge on?" at a glance. Also a hard constraint: Orion Store is GPL-3.0, Clopsie is Apache-2.0. Patterns may be studied; no code, assets, or copy may be ported. |
| Hybrid | Keep M3 Expressive shell, pill vocabulary, monospace technical data. Borrow from Orion: (a) deep personalization, (b) one expressive hero moment per screen, (c) corrected hierarchy | **Chosen.** |

Hybrid in one paragraph: one hero block per screen carrying the screen's single most urgent
question, every other block demoted to quiet supporting cards. Wordmark leaves screen bodies
(identity lives in the rail header dot and launcher icon). Pills stay, labels go sentence case,
maximum 2 pills in any screen header. No carousels, no swimlanes, no gamification, no custom
fonts, no pixel pull-to-refresh.

## 2. Tokens

Add `ui/theme/ClopsieTokens.kt` holding spacing, density, and nav-style values. Color, type, and
shape stay on `MaterialTheme` tokens; no parallel design system.

### 2.1 Color

Resolution order, unchanged in spirit, one fix:

1. Dynamic color on and API 31+: `dynamicLightColorScheme` / `dynamicDarkColorScheme`. Never
   overridden. Default state, must not be blocked by any new setting.
2. Dynamic color off: scheme generated from the accent seed (section 4). Ship 6 preset seeds as
   pre-baked schemes first. A free-form picker needs seed-to-scheme generation (HCT tonal
   palettes, `material-color-utilities`); add that dependency only with its own review, and add
   it to `THIRD_PARTY_NOTICES.md`.
3. Fallback before generation exists: baseline M3 Expressive schemes. **Fix the asymmetry in
   `Theme.kt`: dark fallback becomes the expressive dark scheme for parity with light**
   (verify the symbol exists in the pinned BOM; if not, keep `darkColorScheme()` and log why).

Baseline fallback roles (seed `#6750A4`, the M3 baseline; implementations take these from the
library schemes, this table pins intent, not hex to hand-copy):

| Role | Light | Dark | Clopsie binding |
|---|---|---|---|
| primary | `#6750A4` | `#D0BCFF` | Start action, selected nav indicator |
| secondaryContainer / onSecondaryContainer | `#E8DEF8` / `#1D192B` | `#4A4458` / `#E8DEF8` | Idle RecordPulse, quiet accents |
| tertiary | `#7D5260` | `#EFB8C8` | Transitional states only: Starting, Saving, bridge starting |
| error / errorContainer | `#B3261E` / `#F9DEDC` | `#F2B8B5` / `#8C1D18` | Recording state, destructive actions, kill switch |
| background | `#FEF7FF` | `#141218` | Screen ground |
| surfaceContainerLow | `#F7F2FA` | `#1D1B20` | `SectionCard` (current) |
| surfaceContainer / High | `#F3EDF7` / `#ECE6F0` | `#211F26` / `#2B2930` | Nav container / hero cards |
| onSurface | `#1D1B20` | `#E6E0E9` | Primary text |
| onSurfaceVariant | `#49454F` | `#CAC4D0` | Secondary text, subtitles |
| outline | `#79747E` | `#938F99` | Input outlines, dividers |

Rules that survive every scheme (dynamic, seed, AMOLED, high contrast):

- **Recording = error role, always.** Never primary, never seed-dependent. The pill text
  ("Recording") is the second channel; color is never the only signal.
- AMOLED black (setting, dark only): `background`, `surface`, `surfaceContainerLowest`,
  `surfaceContainerLow` become `#000000`. `SectionCard` sits on Low, which would be
  black-on-black, so when AMOLED is active the card container role is remapped one step up to
  `surfaceContainer` (one token change in `Components.kt`, driven by a theme flag) and hero
  cards step up to `surfaceContainerHigh`. Verify separation on the A03 OLED-class display
  before calling it done.
- High contrast (setting): post-process the resolved `ColorScheme`. `onSurfaceVariant` is
  replaced by `onSurface` for text, `outline` darkened/lightened to at least 7:1 against
  `surface`, and outlined components get 2dp borders. One place, `Theme.kt`, no call-site edits.
- Dynamic color on Android 12+ is Google-guaranteed for role contrast; still verify
  `onSurfaceVariant` on `surfaceContainerHigh` (hero cards) on device, cheapest dark pairing.

### 2.2 Typography

M3 Expressive scale as shipped. Bindings only:

| Style | Binding |
|---|---|
| `displayMedium` | Recording timer only, monospace, keep |
| `displaySmall` | Hero numerals and hero titles, one per screen |
| `headlineMedium` | `ScreenTitle`; drop the extra `FontWeight.Black` override (Bold is the M3E intent) |
| `titleLarge` | Hero card titles, Library featured-card date |
| `titleMedium` | `SectionCard` titles (current), `BrandWordmark` if reused |
| `bodyLarge` | Settings switch titles, primary body |
| `bodyMedium` | Card body text (today almost everything is `bodySmall`; promote prose, keep `bodySmall` for helper text) |
| `labelMedium` | `StatusPill` text |
| `labelSmall` | Counts and metadata captions |

- Monospace only for technical values: duration, dimensions, bytes, hashes, file names, model
  ids, ports. Never for prose.
- Pill labels sentence case. Remove `.uppercase()` at call sites (Record, Library, Settings,
  Providers, Power). "Recording", "Shizuku ready", "3 saved".
- System font scale is respected in full. No in-app cap, no auto-shrink. Layouts must survive
  200% (section 5).

### 2.3 Shape, spacing, elevation, motion

| Token | Value | Binding |
|---|---|---|
| `shapes.extraLarge` | 28dp | `SectionCard`, hero cards (current) |
| `shapes.large` | 16dp | Primary buttons (Record 58dp button already), text fields |
| `shapes.medium` | 12dp | Chips inside cards |
| `shapes.small` | 8dp | Small containers |
| `shapes.extraSmall` | 4dp | `SkeletonLine` corners (7dp to 4dp, rhythm) |
| `CircleShape` | 50% | `StatusPill`, `RecordPulse`, nav indicator, brand dot |
| Screen horizontal padding | 20dp | `ScreenList` (current, keep) |
| Content max width | 880dp | `ScreenList` (current, keep) |
| Card inner padding | 16dp | `SectionCard` 18dp to 16dp |
| Inter-card spacing | 16dp comfortable, 12dp on dense screens | Link and Providers already pass 12dp; density setting scales these (2.4) |
| Section group spacing | 24dp | Between logical groups, not between every card |
| Rail breakpoint | 600dp | `ClopsieApp` (current, keep for Auto nav) |

Elevation: tonal only, no drop shadows on mobile. Ground `background`, nav `surfaceContainer`,
cards `surfaceContainerLow`, heroes `surfaceContainerHigh`, dialogs and sheets
`surfaceContainerHigh` over the default scrim. State layers come from M3E defaults; do not
hand-roll opacity overlays.

Motion: `MotionScheme.expressive()` default, `standard()` for reduced motion (already wired).
Add exactly three new motions, each with a reduced-motion branch that removes it:

1. Record control card shape morphs extraLarge to a rounder, taller emphasis while recording
   (`animateShapeAsState` with the expressive spring). Skipped under reduced motion.
2. Hero block enters once per screen on first composition (fade plus 8dp rise, emphasized
   decelerated, about 400ms). Never on scroll, never on revisit.
3. Link transfer dot travels the connection band line while a transfer runs; static dot under
   reduced motion.

Hard rules: nothing animates because the user scrolled; no loop except the existing
`RecordPulse` (900ms, already reduced-motion gated); state changes are immediate, motion is
decoration on top and must never delay feedback past perception.

## 3. Screens

Shared: wordmark removed from screen bodies; header row is screen title left, at most 2 pills
right; `ScreenTitle` merges into the hero on Record and Library.

### 3.1 Record

Order: backend-fix card (only when backend not ready, keep above control, it is actionable),
hero control card, capture quality chips, microphone switch, saved-files reference text.

Hero (`RecordControlCard`, one card, every state inside it):

- Idle: hero title "Record it. Keep it local." replaces the separate `ScreenTitle`. Timer
  `00:00` monospace. Start button 58dp, `shapes.large` (keep).
- Starting/Stopping: tertiary pill and button label, controls disabled (current behavior, keep).
- Recording: shape morph (2.3), `RecordPulse` in error role, timer is the focal numeral,
  Stop is full-width error-filled (keep).
- Saved: card tints to `primaryContainer`, "Saved to Library" plus Share and Dismiss inline.
  The separate `LatestTakeCard` below the control is deleted; one card, the user never chases
  the result down the scroll.
- Error: `errorContainer` tint, message, Start stays enabled for retry.

Hero moment: the morphing control card with the pulsing ring and monospace timer. Already the
app signature; the refresh protects it and removes competition around it.

### 3.2 Library

Order: header pill ("N saved"), featured latest take (hero, only when recordings exist),
adaptive grid (min cell 300dp today; try 280dp so 360dp-wide phones get 2 columns, verify on
device), AREC preview dialog and delete dialog unchanged (both are well scoped already).

Featured card: relative time in `displaySmall` ("2 hours ago"), then one `bodySmall` meta line:
duration, size, dimensions, profile, audio, storage; Share / AREC / Delete. `RecordingCard`
gets the same treatment: the five-pill cluster collapses to title plus one meta line plus
actions. Warnings stay as error-colored text, sha256 prefix stays monospace.

States: loading skeleton (keep), empty ("No recordings yet" card, keep, it is honest),
populated, error inline (keep), deleting in-flight label (keep "Deleting..." pattern).
Hero moment: the featured latest take. The newest recording is the object the user came back for.

### 3.3 AI providers

Order: catalog search card, hero provider card, analyze card, privacy note.

Hero (`ActiveProviderCard` promoted, default collapsed to status):

- Identity row: provider name `titleLarge`, protocol chip, model id monospace.
- Key status line, plain words: "Key saved in Android Keystore", "No key yet", or
  "Key kept in memory only on this device". Storage mode already exists in code; surface it here
  instead of as a pill.
- Test connection button with inline result (current, keep). Save button.
- "Edit provider" expansion holds the six fields (name, protocol chips, model, endpoint,
  headers, key). Default view answers "which provider, is my key safe" before it asks for input.

States: catalog loading skeleton and refresh failure (keep both), no key hint in hero, testing
progress, test result, analyze running and result (keep). Network calls stay tap-only (AGENTS.md
network rule, unchanged).
Hero moment: the provider identity card. One glance must answer the trust question.

### 3.4 Link

Order: connection band (hero), incoming offers (when any, time-sensitive, above send), service
and pairing cards, discovered peers, paired peers and measurements, send, transfers, messages.

Hero (replaces `LinkHeader` plus scattered status): device name, service pill ("Listening :5555"
or "Service off"), selected peer name, active transport in words ("ADB loopback" or
"TLS 1.3, certificate pinned"), transfer dot per 2.3 while sending. Transport and pinning state
in text, never color alone.

States: service off, listening, pairing busy labels (keep), paired, transferring (progress plus
dot), failed (inline `errorContainer` with retry), offer pending.
Hero moment: the connection band. Link's product is visible protocol state; the band is that
state made literal.

### 3.5 Settings

Order after refresh: appearance (hero), default recording quality, interaction capture,
recording backend, Shizuku, Root, privileged capture notes, Power tools entry, privacy, about.

Hero: live appearance preview. Three chips rendered from the currently resolved scheme (ground,
card surface, primary) beside the theme-mode chips and dynamic-color switch. Every appearance
toggle below updates the preview immediately; that immediacy is the point and dynamic color
already behaves this way today.

Below the hero, in this order: theme mode, dynamic color, accent seed presets (enabled state and
subtitle explain the wallpaper-wins rule on API 31+), AMOLED black, high contrast, reduced
motion, density, navigation style, font-scale info row (section 4). Shizuku and Root cards
collapse to their status line when ready, expand on tap; today both are fully expanded always,
which is most of the screen's length.

States: ready and not-ready backend lines keep current honest copy; accessibility-service
three-way status in interaction capture keeps current logic and wording.
Hero moment: the live preview. Settings is where personalization is felt; show, do not describe.

### 3.6 Power tools

Power must not look like the friendly screens. Same tokens, stricter punctuation: more
`surfaceContainerHigh`, error accents reserved for danger, no hero numerals, no playful motion.

Hub order: bridge status and controls, kill-switch card (hero), tool grid (Debloat, Permissions,
App-ops, Network, Backup, Logs, Input, Root helper, Audit, Restore), unchanged routes below.

Kill switch: full-width `errorContainer` card, `titleLarge` label, one tap, no confirmation.
Killing is the safe direction; confirmations belong to starting the bridge and to destructive
targets, which keep their existing flows. The five bridge states keep their labels; "Kill switch
used" stays persistent (current behavior).

Gate screen unchanged: warning copy, understanding checkbox, acknowledge disabled until checked.
Every tool screen keeps `BridgeRequiredCard` when the bridge is stopped, its back button, an
audit entry per action, and restore-list affordance on reversible actions.
Hero moment: the kill switch. Trust in this panel is "I can stop everything now"; that control
is the most reachable object on the screen after Stop recording.

## 4. Customization settings

All persist in the existing `SettingsStore` (SharedPreferences), applied immediately, no restart.
Control pattern follows existing rows: `ChoiceChips` for enums, `SettingSwitchRow` for booleans.

| Setting | Control | Default | Behavior | Safe to ship? |
|---|---|---|---|---|
| Theme mode | Chips: System / Light / Dark (exists) | System | Unchanged | Yes, exists |
| Dynamic color | Switch (exists) | On | API 31+; below that disabled with current honest subtitle | Yes, exists |
| Accent seed | 6 preset swatches; free picker only after the generation dependency is reviewed | Baseline scheme | Applies when dynamic color off. On API 31+ with dynamic on, wallpaper wins; subtitle says so. Swatch selected state shown with ring plus check, not color alone | Yes, presets first |
| AMOLED black | Switch | Off | Dark themes only; section 2.1 role swap | Yes |
| High contrast | Switch | Off | Scheme post-processing in `Theme.kt`; subtitle states it raises text and outline contrast | Yes |
| Reduced motion | Switch (exists) | Off | Standard motion scheme, pulse and new motions gated; system animator scale 0 also respected (current) | Yes, exists |
| Density | Chips: Comfortable / Compact | Comfortable | Spacing tokens only: inter-card 16 to 12dp, group 24 to 16dp, card padding 16 to 12dp. Never below 48dp targets, never below 12sp text, never changes component structure | Yes |
| Navigation style | Chips: Auto / Bar / Rail | Auto | Auto is the current 600dp rule. Bar forces bottom bar on wide screens. Rail forces rail on narrow screens (costs about 80dp width; user's choice, stated in subtitle) | Yes |
| Font scale | Info row, no control | System | Row text: "Clopsie follows your system font size" plus a button opening system display settings | Yes as info only |

Not safe, or not shipping in this refresh, and why:

- In-app font size override: fights system accessibility settings (section 5). Info row only.
- Custom or downloaded fonts: network dependency and licensing surface; AGENTS.md allows network
  only on explicit user action and this setting cannot justify it.
- Per-screen themes: 6x theme matrix for zero user demand.
- Hiding or disabling the recording indicator or its pill: safety and OS compliance feature.
- Softening the Power gate or adding friction to the kill switch: both exist because actions can
  break apps. Not customization.
- Seed picker before preset schemes ship: generation dependency needs review and a
  `THIRD_PARTY_NOTICES.md` entry. Presets first, picker as its own issue.

## 5. Accessibility checklist

Items marked fix are defects in current code, do them in phase P0 regardless of redesign.

- [ ] fix: `TabIcon` sets `contentDescription = tab.label` on the Canvas while the nav item also
  announces its visible label. TalkBack speaks twice. Canvas semantics become null (decorative);
  the item label is the single announcement. Same rule for `RecordPulse`: decorative canvas gets
  no description; meaning lives in pill and state text.
- [ ] fix: the recording timer recomposes 4x per second. Mark it live-region off so TalkBack
  does not chase it. Announce transitions once ("Recording started", "Saved to Library") via a
  polite live region wrapping only the state text.
- [ ] fix: every error path (`MessageText(isError)`, backend failures, Link failures, provider
  test failures) is announced, not only colored. Errors get an assertive live region; success
  messages a polite one. Red text alone fails WCAG 4.1.3.
- [ ] 48dp minimum targets for every button, switch, chip, and nav item, with at least 8dp
  between adjacent targets. Record's 58dp button passes. Risk spots: Library card action row,
  Settings text buttons ("Refresh", "Dismiss"). Verify with layout inspection, not by eye.
- [ ] 4.5:1 contrast for body text on its actual surface, in light, dark, dynamic, seed, AMOLED,
  and high-contrast modes. Weakest pairing to check first: `onSurfaceVariant` on
  `surfaceContainerHigh` in hero cards.
- [ ] Color is never the only indicator: pills carry text (keep), transport states carry words
  (3.4), delete says "Delete" (keep), seed swatches show a check (section 4), recording adds
  button label and timer to the red ring.
- [ ] Focus and TalkBack order follow visual order on every screen. The Saved state inside the
  Record hero composes its actions after the state text, not overlaid.
- [ ] Large text at 200% system scale: hero numerals may grow their card (`displayMedium` timer
  is the test case), pills and chips wrap or scroll (they do today), no fixed-height rows around
  text. The 58dp Record button scales its label inside, fine.
- [ ] Reduced motion covers the pulse (already), the shape morph, hero entrance, and transfer
  dot (section 2.3). System animator scale 0 respected (current behavior, keep).
- [ ] No gesture-only paths: horizontally scrolling chip rows have visible selected state;
  grid cards are tappable, not swipe-actions.
- [ ] Power tapjacking posture unchanged (`PowerSensitiveEffect`); extend touch filtering to
  the Record screen while recording in P0 (judgment call, cheap, consistent).

## 6. Component inventory and roadmap

Existing, keep names, change internals only:

| Component | Change |
|---|---|
| `ClopsieTheme` | Expressive dark fallback fix; seed schemes; AMOLED override; high-contrast post-processing |
| `ClopsieApp` shell | Nav style setting (Auto/Bar/Rail around the existing 600dp rule) |
| `TabIcon` | Canvas semantics null (5.1) |
| `ScreenList` | Density-aware spacing parameters |
| `SectionCard` | 18dp to 16dp padding; title `titleMedium` to `titleLarge` when used as hero |
| `StatusPill` | Sentence-case labels; drop call-site `.uppercase()` |
| `MessageText` | Live-region semantics for errors and success |
| `SkeletonLine` | Corner 7dp to 4dp |
| `BrandWordmark` | Stop calling it from screen bodies; keep the composable for a future onboarding |
| `RecordPulse`, `RecordingDuration`, `RecordControlCard` | Morph and Saved-state merge (3.1); timer live-region off |
| `RecordingCard` | Pill cluster to one meta line (3.2) |
| `SettingSwitchRow` | Promote from `SettingsScreen.kt` to `Components.kt` |

New, four only (lean rule: no component earns existence without two call sites or one hero):

| Component | Call sites |
|---|---|
| `HeroCard` (idle / positive / warning / danger tints) | Record control, Library featured, Provider identity, Link band, Settings preview, Power kill switch |
| `FeaturedTakeCard` | Library hero |
| `ConnectionBand` | Link hero, replaces `LinkHeader` |
| `AppearancePreview` plus `SeedSwatchRow` | Settings hero and seed row |

Roadmap, each phase independently shippable, CI-verified (no local builds per AGENTS.md), device
proven on the A03 via phonedriver, test clones uninstalled after proof:

| Phase | Contents | Why here |
|---|---|---|
| P0 | Section 5 fixes: TabIcon double announcement, live regions, timer, 48dp audit, Record touch filtering | Correctness defects; independent of any visual change |
| P1 | `ClopsieTokens.kt`; theme fallback fix, seed presets, AMOLED, high contrast; density and nav-style tokens; pill sentence case; `SkeletonLine` radius | Foundation everything else stands on; low risk |
| P2 | Settings: new rows, `AppearancePreview`, `SeedSwatchRow`, Shizuku/Root collapse-when-ready, reorder per 3.5 | Personalization ships early and doubles as the token smoke test |
| P3 | Record hero (morph, Saved merge, delete `LatestTakeCard`); Library featured card and card meta rework | Validates `HeroCard` on the two screens with real content |
| P4 | Providers hero with edit expansion; Link `ConnectionBand`; Power kill-switch card and hub grid | Highest-complexity screens last, pattern already proven |
| P5 | Sweep: pill count in headers (max 2), 200% text and 320dp width checks, reduced-motion pass over all new motion, TalkBack pass | Final gate before calling the refresh done |

Out of scope: Windows CLI and desktop Link surfaces (other sessions own them), tablet layouts
beyond the existing rail rule and 880dp cap, replacing Canvas tab icons with Material Symbols,
onboarding (no issue yet; `BrandWordmark` stays available for it).
