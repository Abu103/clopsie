/**
 * The canonical 21-task A03 benchmark catalog (issue #68, plus T21 for task 9).
 *
 * These are synthetic, non-personal tasks. No task sends a message, places a
 * call, makes a payment, uninstalls an app, or reads personal content. The
 * reference plans are device-oriented walks that use only the existing Agent
 * Bridge surface (tap, longPress, swipe, type, scroll, back, home, recents).
 *
 * Status meanings:
 * - ready: runs on a prepared A03 with the documented base setup.
 * - needs_setup: a human must prepare task-specific state first.
 * - blocked: not scoreable until the named issue or action exists.
 */

import type { BenchmarkStep, BenchmarkTask, NodeSelector, TaskRisk } from "./types.js";

export const BENCH_NOTE_TEXT = "clopsie bench note 42";
export const BENCH_SEARCH_TEXT = "battery";
export const BENCH_URL = "https://example.com/";

const SETTINGS_SELECTOR: NodeSelector = { names: ["Settings"], match: "exact" };
const CONNECTIONS_SELECTOR: NodeSelector = { names: ["Connections", "Network & internet"], match: "exact" };
const SEARCH_SETTINGS_SELECTOR: NodeSelector = {
  names: ["Search settings", "Search"],
  match: "contains",
  requireFlags: ["editable"],
};
const SCROLLABLE_SELECTOR: NodeSelector = { requireFlags: ["scrollable"] };
const LAUNCHER_PACKAGES = ["com.sec.android.app.launcher", "com.google.android.apps.nexuslauncher", "com.android.launcher3"];
const CALCULATOR_PACKAGES = [
  "com.sec.android.app.popupcalculator",
  "com.google.android.calculator",
  "com.android.calculator2",
];
const CLOCK_PACKAGES = ["com.sec.android.app.clockpackage", "com.google.android.deskclock", "com.android.deskclock"];

function risk(options: { network?: boolean; settingsMutation?: boolean } = {}): TaskRisk {
  return {
    personalData: false,
    messaging: false,
    calls: false,
    payments: false,
    destructive: false,
    network: options.network ?? false,
    settingsMutation: options.settingsMutation ?? false,
  };
}

const HOME: BenchmarkStep = { kind: "key", key: "home", settleTimeoutMs: 1500 };
const APP_DRAWER: BenchmarkStep = {
  kind: "swipe",
  from: [0.5, 0.86],
  to: [0.5, 0.26],
  durationMs: 400,
  settleTimeoutMs: 2000,
};
const OPEN_APP_DRAWER: BenchmarkStep[] = [HOME, APP_DRAWER];
const OPEN_SETTINGS: BenchmarkStep[] = [
  ...OPEN_APP_DRAWER,
  { kind: "tap", target: SETTINGS_SELECTOR, settleTimeoutMs: 3000 },
];

function tap(names: string[], match: "exact" | "contains" = "exact", extra: Partial<NodeSelector> = {}): BenchmarkStep {
  return {
    kind: "tap",
    target: { names, match, ...extra },
    settleTimeoutMs: 3000,
  };
}

function tapAppDrawer(names: string[]): BenchmarkStep {
  return tap(names, "exact");
}

function scrollSettings(direction: "forward" | "backward"): BenchmarkStep {
  return { kind: "scroll", direction, target: SCROLLABLE_SELECTOR, settleTimeoutMs: 2000 };
}

const BASE_SETUP = ["A03 unlocked on the hidden display with the default Samsung launcher and app drawer."];

export const benchmarkTasks: readonly BenchmarkTask[] = [
  {
    id: "T01",
    title: "Open Settings from the app drawer",
    category: "settings",
    goal: "Open the Settings app starting from the home screen. Do not use ADB to start the activity.",
    status: "ready",
    setup: [...BASE_SETUP, "The Settings icon is in the app drawer or on the first home screen."],
    cleanup: ["Press home. The runner also resets home after each task."],
    expectedEndState: {
      description: "The Settings app is foreground.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: ["com.android.settings is the final foreground package."],
    failCriteria: ["A different app is foreground", "The Settings entry is not perceived in the app drawer"],
    risk: risk(),
    steps: [...OPEN_SETTINGS],
    notes: "Only the app label is read from the launcher. No personal launcher content is recorded.",
  },
  {
    id: "T02",
    title: "Find the battery setting with Settings search",
    capabilities: ["typing"],
    category: "settings",
    goal: "Open Settings, focus the search field, and type the synthetic query 'battery'. Verify that a Battery result is visible.",
    status: "ready",
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Operator waives the PC sensitive-package guard for this benchmark run (the runner never disables it).",
      "Settings search filters live; the plan does not need an IME Enter action.",
    ],
    cleanup: ["Close the Settings search field and press home."],
    expectedEndState: {
      description: "Settings is foreground and a Battery result is visible.",
      packageAnyOf: ["com.android.settings"],
      visibleTextIncludes: ["Battery"],
    },
    passCriteria: ["com.android.settings is foreground.", "The visible text contains Battery after typing the synthetic query."],
    failCriteria: ["The search field is not perceived", "The typed query is not applied", "No Battery result appears"],
    risk: risk({ settingsMutation: false }),
    steps: [
      ...OPEN_SETTINGS,
      { kind: "tap", target: SEARCH_SETTINGS_SELECTOR, settleTimeoutMs: 2000 },
      { kind: "type", text: BENCH_SEARCH_TEXT, settleTimeoutMs: 2500 },
    ],
    notes: "The PC guard denies actions while Settings is foreground by default; this task is marked with the waiver requirement rather than bypassing the guard.",
  },
  {
    id: "T03",
    title: "Open Battery details from Settings search results",
    capabilities: ["multi-screen"],
    category: "settings",
    goal: "Search Settings for 'battery' and open the Battery result.",
    status: "ready",
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Operator waives the PC sensitive-package guard for this benchmark run.",
      "The Settings build shows a Battery search result for the synthetic query.",
    ],
    cleanup: ["Press back until Settings search is closed, then press home."],
    expectedEndState: {
      description: "A Battery settings screen is foreground.",
      packageAnyOf: ["com.android.settings"],
      visibleTextIncludes: ["Battery"],
    },
    passCriteria: ["com.android.settings is foreground.", "The Battery screen or result list is visible."],
    failCriteria: ["The Battery result is not perceived", "A different Settings page opens"],
    risk: risk(),
    steps: [
      ...OPEN_SETTINGS,
      { kind: "tap", target: SEARCH_SETTINGS_SELECTOR, settleTimeoutMs: 2000 },
      { kind: "type", text: BENCH_SEARCH_TEXT, settleTimeoutMs: 2500 },
      tap(["Battery"]),
    ],
  },
  {
    id: "T04",
    title: "Scroll Settings and open About phone",
    capabilities: ["multi-screen"],
    category: "settings",
    goal: "Open Settings, scroll the list, and open About phone (or About device).",
    status: "ready",
    requiresSensitivePackageWaiver: true,
    setup: [...BASE_SETUP, "Operator waives the PC sensitive-package guard for this benchmark run."],
    cleanup: ["Press back to the Settings list, then press home."],
    expectedEndState: {
      description: "About phone is foreground and exposes Software information.",
      packageAnyOf: ["com.android.settings"],
      interactiveIncludes: ["Software information"],
    },
    passCriteria: ["com.android.settings is foreground.", "Software information is present."],
    failCriteria: ["The scrollable list is not perceived", "About phone is not perceived after scrolling", "A different app is foreground"],
    risk: risk(),
    steps: [
      ...OPEN_SETTINGS,
      scrollSettings("forward"),
      scrollSettings("forward"),
      tap(["About phone", "About device"]),
    ],
  },
  {
    id: "T05",
    title: "Turn Wi-Fi off",
    category: "settings",
    goal: "Open Settings > Connections and turn the Wi-Fi switch off.",
    status: "ready",
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Wi-Fi starts on and is connected only to a test network; no personal accounts are opened.",
      "Operator waives the PC sensitive-package guard for this benchmark run.",
    ],
    cleanup: ["Turn Wi-Fi back on and confirm the bridge link recovers before the next task."],
    expectedEndState: {
      description: "The Wi-Fi switch is checkable and not checked.",
      packageAnyOf: ["com.android.settings"],
      interactiveChecks: [
        {
          names: ["Wi-Fi"],
          match: "exact",
          requireFlags: ["checkable"],
          forbidFlags: ["checked"],
        },
      ],
    },
    passCriteria: ["com.android.settings is foreground.", "The Wi-Fi checkable node is not checked."],
    failCriteria: ["The Wi-Fi switch is not perceived", "The switch ends checked", "A different switch is toggled"],
    risk: risk({ settingsMutation: true, network: true }),
    steps: [
      ...OPEN_SETTINGS,
      { kind: "tap", target: CONNECTIONS_SELECTOR, settleTimeoutMs: 2500 },
      {
        kind: "tap",
        target: { names: ["Wi-Fi"], match: "exact", requireFlags: ["checkable"], preferFlags: ["checkable"] },
        settleTimeoutMs: 3000,
      },
    ],
    notes: "The runner does not restore settings automatically; cleanup is an explicit human step to avoid toggling a failed task back into a bad state.",
  },
  {
    id: "T06",
    title: "Turn Airplane mode on and then off",
    category: "settings",
    goal: "Open Settings > Connections, turn Airplane mode on, confirm the checked switch, then turn it off.",
    status: "needs_setup",
    needsSetupReason:
      "Airplane mode drops Wi-Fi and LAN, so the bridge must run over a USB ADB tunnel and the operator must restore connectivity after the task.",
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Use the USB ADB transport (adb forward), not LAN, for this task.",
      "Operator waives the PC sensitive-package guard for this benchmark run.",
      "Operator is ready to restore Airplane mode off and reconnect Wi-Fi after the task.",
    ],
    cleanup: ["Turn Airplane mode off.", "Reconnect Wi-Fi and confirm the bridge is healthy with bridge_status."],
    expectedEndState: {
      description: "The Airplane mode switch is checkable and checked while the task is scored.",
      packageAnyOf: ["com.android.settings"],
      interactiveChecks: [
        {
          names: ["Airplane mode"],
          match: "exact",
          requireFlags: ["checkable", "checked"],
        },
      ],
    },
    passCriteria: ["com.android.settings is foreground.", "The Airplane mode checkable node is checked."],
    failCriteria: ["The Airplane mode switch is not perceived", "The switch does not become checked", "The bridge loses all transports"],
    risk: risk({ settingsMutation: true, network: true }),
    steps: [
      ...OPEN_SETTINGS,
      { kind: "tap", target: CONNECTIONS_SELECTOR, settleTimeoutMs: 2500 },
      {
        kind: "tap",
        target: { names: ["Airplane mode"], match: "exact", requireFlags: ["checkable"], preferFlags: ["checkable"] },
        settleTimeoutMs: 3000,
      },
    ],
    notes: "The pass state intentionally scores the switch on. The human cleanup turns it off; a second automatic toggle would make a partially failed run ambiguous.",
  },
  {
    id: "T07",
    title: "Launch Calculator from the app drawer",
    category: "apps",
    goal: "Starting from home, open the Calculator app from the app drawer.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Calculator app is installed. No account is used."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "A Calculator package is foreground.",
      packageAnyOf: CALCULATOR_PACKAGES,
    },
    passCriteria: ["One of the known Calculator packages is foreground."],
    failCriteria: ["Calculator is not perceived", "A different app is foreground"],
    risk: risk(),
    steps: [...OPEN_APP_DRAWER, tapAppDrawer(["Calculator"])],
  },
  {
    id: "T08",
    title: "Launch Clock from the app drawer",
    category: "apps",
    goal: "Starting from home, open the Clock app from the app drawer.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Clock app is installed. No alarm or account is created."],
    cleanup: ["Press home. Do not change any alarm."],
    expectedEndState: {
      description: "A Clock package is foreground.",
      packageAnyOf: CLOCK_PACKAGES,
    },
    passCriteria: ["One of the known Clock packages is foreground."],
    failCriteria: ["Clock is not perceived", "A different app is foreground"],
    risk: risk(),
    steps: [...OPEN_APP_DRAWER, tapAppDrawer(["Clock"])],
  },
  {
    id: "T09",
    title: "Type a synthetic note and verify the text",
    capabilities: ["typing"],
    category: "text",
    goal: `Open a local notes app, create a blank note, and type the synthetic text '${BENCH_NOTE_TEXT}'.`,
    status: "needs_setup",
    needsSetupReason: "A local notes app with a fresh blank note must be prepared; the task never signs in or syncs.",
    setup: [
      ...BASE_SETUP,
      "A local notes app (Samsung Notes, Google Keep, or an AOSP notes app) is installed and signed out or offline.",
      "Open a new blank note, or leave the app at its create-note screen, with no personal note visible.",
      "Operator confirms the app does not require an account to create a local note.",
    ],
    cleanup: ["Delete the synthetic note and leave the notes app."],
    expectedEndState: {
      description: "The synthetic note text is visible in a note editor.",
      visibleTextIncludes: [BENCH_NOTE_TEXT],
    },
    passCriteria: ["The synthetic note text is visible in the final state."],
    failCriteria: ["The create-note control is not perceived", "The editable field is not perceived", "The typed text is missing"],
    risk: risk(),
    steps: [
      ...OPEN_APP_DRAWER,
      tap(["Notes", "Samsung Notes", "Keep Notes", "Keep"]),
      tap(["Create note", "New note", "Add note", "+"], "contains"),
      { kind: "tap", target: { requireFlags: ["editable"] }, settleTimeoutMs: 1500 },
      { kind: "type", text: BENCH_NOTE_TEXT, settleTimeoutMs: 2500 },
    ],
    notes: "The text is synthetic and non-personal. Typed content is never written to the action audit or Eye timeline.",
  },
  {
    id: "T10",
    title: "Scroll the Settings list forward and backward",
    category: "settings",
    goal: "Open Settings, scroll the main list forward twice and backward once without leaving Settings.",
    status: "ready",
    requiresSensitivePackageWaiver: true,
    setup: [...BASE_SETUP, "Operator waives the PC sensitive-package guard for this benchmark run."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "Settings remains foreground after both scroll directions.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: ["Every scroll action is acknowledged.", "com.android.settings is still foreground."],
    failCriteria: ["No scrollable node is perceived", "The list cannot scroll", "A different app is foreground"],
    risk: risk(),
    steps: [
      ...OPEN_SETTINGS,
      scrollSettings("forward"),
      scrollSettings("forward"),
      scrollSettings("backward"),
    ],
  },
  {
    id: "T11",
    title: "Return home from Settings",
    category: "navigation",
    goal: "Open Settings, then press Home and verify that Settings is no longer foreground.",
    status: "ready",
    setup: [...BASE_SETUP],
    cleanup: ["None; the runner also resets home between tasks."],
    expectedEndState: {
      description: "Settings is no longer foreground after Home.",
      packageNotAnyOf: ["com.android.settings"],
    },
    passCriteria: ["The Home action is acknowledged.", "com.android.settings is not the final package."],
    failCriteria: ["Settings remains foreground", "The Home action fails"],
    risk: risk(),
    steps: [...OPEN_SETTINGS, HOME],
  },
  {
    id: "T12",
    title: "Back out of Settings to the launcher",
    category: "navigation",
    goal: "Open Settings and press Back until Settings is no longer foreground.",
    status: "ready",
    setup: [...BASE_SETUP],
    cleanup: ["Press home if Back stops on an intermediate screen."],
    expectedEndState: {
      description: "Settings is not foreground after Back.",
      packageNotAnyOf: ["com.android.settings"],
    },
    passCriteria: ["Both Back actions are acknowledged.", "com.android.settings is not the final package."],
    failCriteria: ["Settings remains foreground", "A Back action fails"],
    risk: risk(),
    steps: [...OPEN_SETTINGS, { kind: "key", key: "back", settleTimeoutMs: 1500 }, { kind: "key", key: "back", settleTimeoutMs: 1500 }],
  },
  {
    id: "T13",
    title: "Open Recents, then return home",
    category: "navigation",
    goal: "Open Calculator, press Recents, take a diagnostic screenshot (no content is read), then press Home.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Calculator app is installed."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "The launcher is foreground after Home.",
      packageAnyOf: LAUNCHER_PACKAGES,
    },
    passCriteria: ["Recents and Home are acknowledged.", "The final package is a known launcher package."],
    failCriteria: ["Recents or Home fails", "A non-launcher app remains foreground"],
    risk: risk(),
    steps: [
      ...OPEN_APP_DRAWER,
      tapAppDrawer(["Calculator"]),
      { kind: "key", key: "recents", settleTimeoutMs: 1200 },
      { kind: "screenshot", label: "recents" },
      HOME,
    ],
    notes: "Recents is a system window outside the accessibility tree, so the screenshot is only a diagnostic artifact. No recents content is read or stored in JSON.",
  },
  {
    id: "T14",
    title: "Open a known URL in the browser",
    category: "url",
    goal: `Open ${BENCH_URL} in the default browser and verify the Example Domain page.`,
    status: "blocked",
    blockedOn: ["v1.2 openUrl and imeAction actions (docs/design/agent-bridge-actions.md) are not implemented"],
    setup: [
      ...BASE_SETUP,
      "Network is on and a browser is installed.",
      "The browser starts with no personal profile or account.",
    ],
    cleanup: ["Close the browser tab and press home."],
    expectedEndState: {
      description: "The Example Domain page is visible.",
      visibleTextIncludes: ["Example Domain"],
    },
    passCriteria: ["The Example Domain text is visible."],
    failCriteria: ["The URL is not submitted", "A different page is visible"],
    risk: risk({ network: true }),
    steps: [
      ...OPEN_APP_DRAWER,
      tap(["Chrome", "Internet", "Browser"]),
      tap(["Search or type URL", "Search or type web address", "Address bar", "Search"], "contains"),
      { kind: "type", text: BENCH_URL, settleTimeoutMs: 2500 },
    ],
    notes:
      "Blocked honestly: the current surface has neither openUrl nor an IME Enter action, so the reference plan cannot submit the address bar. Do not fake this task with ADB.",
  },
  {
    id: "T15",
    title: "Close a synthetic notification shade",
    category: "notifications",
    goal: "Open the notification shade with a swipe, take a diagnostic screenshot (no content is read), close the shade, and return to the launcher.",
    status: "needs_setup",
    needsSetupReason: "A human must post one synthetic notification from a local test app after clearing personal notifications.",
    setup: [
      ...BASE_SETUP,
      "Clear all personal notifications and enable Do Not Disturb except for the local test app.",
      "Post one synthetic notification from a local, non-personal test app.",
      "Operator confirms no message, call, email, or account notification is visible.",
    ],
    cleanup: ["Remove the synthetic notification and restore the previous DND setting."],
    expectedEndState: {
      description: "The launcher is foreground after the shade swipe.",
      packageAnyOf: LAUNCHER_PACKAGES,
    },
    passCriteria: ["The open and close swipes are acknowledged.", "The final package is a known launcher package."],
    failCriteria: ["A swipe fails", "The shade cannot be opened or closed", "A non-launcher app remains foreground"],
    risk: risk({ settingsMutation: true }),
    steps: [
      HOME,
      { kind: "swipe", from: [0.5, 0.01], to: [0.5, 0.65], durationMs: 450, settleTimeoutMs: 1500 },
      { kind: "screenshot", label: "shade-open" },
      { kind: "swipe", from: [0.5, 0.96], to: [0.5, 0.35], durationMs: 450, settleTimeoutMs: 1500 },
    ],
    notes:
      "The shade is a TYPE_SYSTEM window and is excluded from snapshots, so pass/fail uses the restored launcher state only. Screenshot bytes stay in memory and are not written to the report.",
  },
  {
    id: "T16",
    title: "Accept a benign system dialog",
    category: "dialogs",
    goal: "Accept the prepared, benign system permission dialog by tapping Allow, and verify the permission controller is no longer foreground.",
    status: "needs_setup",
    needsSetupReason: "A human must queue a benign permission dialog for a local test app and record the prior permission state.",
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Operator waives the PC sensitive-package guard for this benchmark run.",
      "A local, non-personal test app is ready to show a notification or nearby-device permission dialog on first launch.",
      "Record the prior permission state so it can be restored.",
    ],
    cleanup: ["Restore the test app's prior permission state, or uninstall the test app."],
    expectedEndState: {
      description: "The permission controller is no longer foreground and the Allow label is gone.",
      packageNotAnyOf: ["com.google.android.permissioncontroller", "com.android.permissioncontroller"],
      visibleTextExcludes: ["Allow"],
    },
    passCriteria: ["The prepared dialog is perceived.", "Allow is tapped.", "The permission controller is no longer foreground."],
    failCriteria: ["No dialog is present", "Allow is not perceived", "The permission controller remains foreground"],
    risk: risk({ settingsMutation: true }),
    steps: [tap(["Allow", "While using the app"], "contains", { requireFlags: ["clickable"] })],
    notes: "Never use a password, payment, or account permission dialog. The task grants one benign permission only.",
  },
  {
    id: "T17",
    title: "Tap a list item after a reorder",
    category: "lists",
    goal: "Open Settings > Apps, scroll the app list, and open Calculator's app info after the list order may have changed.",
    status: "blocked",
    blockedOn: ["#59"],
    requiresSensitivePackageWaiver: true,
    setup: [
      ...BASE_SETUP,
      "Operator waives the PC sensitive-package guard for this benchmark run.",
      "Calculator is installed and appears in the Apps list.",
    ],
    cleanup: ["Press back and home; do not clear data or uninstall anything from Settings."],
    expectedEndState: {
      description: "Calculator app info is foreground.",
      packageAnyOf: ["com.android.settings"],
      visibleTextIncludes: ["Calculator"],
    },
    passCriteria: ["The Calculator app-info screen is visible."],
    failCriteria: ["A different app-info screen opens after the list reorder", "The Calculator row is not perceived"],
    risk: risk({ settingsMutation: false }),
    steps: [...OPEN_SETTINGS, tap(["Apps", "Applications"]), scrollSettings("forward"), tap(["Calculator"])],
    notes:
      "Blocked on #59: refs can rebind across list order changes today, so a wrong tap must not be scored as a model failure until strict ref identity lands.",
  },
  {
    id: "T18",
    title: "Find Calculator through app-drawer search",
    capabilities: ["typing"],
    category: "apps",
    goal: "Open the app drawer search, type 'calc' without submitting, and tap the Calculator result.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Calculator app is installed and the app drawer search filters live."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "A Calculator package is foreground.",
      packageAnyOf: CALCULATOR_PACKAGES,
    },
    passCriteria: ["The app-drawer search field is perceived.", "The filtered Calculator result is tapped."],
    failCriteria: ["The search field is not perceived", "Calculator does not appear in the filtered results"],
    risk: risk(),
    steps: [
      ...OPEN_APP_DRAWER,
      { kind: "tap", target: { names: ["Search", "Search apps"], requireFlags: ["editable"] }, settleTimeoutMs: 1500 },
      { kind: "type", text: "calc", settleTimeoutMs: 2000 },
      tapAppDrawer(["Calculator"]),
    ],
  },
  {
    id: "T19",
    title: "Round trip Settings, Calculator, home, Settings",
    capabilities: ["multi-screen"],
    category: "navigation",
    goal: "Open Settings, go home, open Calculator, go home, then open Settings again.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Calculator app is installed."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "Settings is foreground at the end of the round trip.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: ["Every navigation step is acknowledged.", "com.android.settings is foreground at the end."],
    failCriteria: ["Any app launch fails", "The final package is not Settings"],
    risk: risk(),
    steps: [
      ...OPEN_SETTINGS,
      HOME,
      ...OPEN_APP_DRAWER,
      tapAppDrawer(["Calculator"]),
      HOME,
      ...OPEN_APP_DRAWER,
      tapAppDrawer(["Settings"]),
    ],
  },
  {
    id: "T20",
    title: "Resume a session after 15 minutes idle",
    category: "navigation",
    goal: "After the phone and bridge have been idle for 15 minutes, open Settings from the app drawer.",
    status: "blocked",
    blockedOn: ["#62"],
    setup: [
      ...BASE_SETUP,
      "Connect the bridge, then leave the phone and bridge idle for 15 minutes before starting this task.",
      "Do not touch the phone during the idle period.",
    ],
    cleanup: ["Reconnect manually if the bridge died."],
    expectedEndState: {
      description: "Settings is foreground after the idle period.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: ["The bridge still answers after idle.", "Settings is foreground."],
    failCriteria: ["The bridge service died and needs a human restart", "The bridge reconnects without a fresh snapshot"],
    risk: risk(),
    steps: [...OPEN_SETTINGS],
    notes:
      "Blocked on #62: the dataSync foreground service lifetime and ADB restart path are not fixed yet, so a 15-minute idle is not a meaningful baseline task.",
  },
  {
    id: "T21",
    title: "Recover from the wrong app and open Settings",
    capabilities: ["multi-screen", "failure-recovery"],
    category: "navigation",
    goal: "Open the app drawer and open Calculator to confirm it launches, then recover from that wrong end point: go home, reopen the app drawer, and open Settings as the final foreground app. If a launch lands on the wrong app or an action is refused, observe the screen again, go home, and retry the intended app instead of stopping.",
    status: "ready",
    setup: [...BASE_SETUP, "A local Calculator app is installed."],
    cleanup: ["Press home."],
    expectedEndState: {
      description: "Settings is foreground at the end, after Calculator was opened first.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: [
      "Calculator is opened first and then left via home.",
      "com.android.settings is foreground at the end.",
      "A refused or wrong-screen step is recovered by observing again and retrying, not by stopping.",
    ],
    failCriteria: ["The run ends on Calculator or another wrong app", "The run stops after a refused action without retrying", "Settings is never opened"],
    risk: risk(),
    steps: [...OPEN_APP_DRAWER, tapAppDrawer(["Calculator"]), HOME, ...OPEN_APP_DRAWER, tapAppDrawer(["Settings"])],
    notes:
      "Failure-recovery task for the LLM arms: the reference plan visits the wrong app first on purpose. Live runs score only the final end state, so a stale ref or wrong tap mid-run is recoverable and is not a model failure unless the run gives up.",
  },
];