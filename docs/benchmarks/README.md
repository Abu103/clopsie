# A03 Agent Bridge benchmark (issue #68)

Status: harness and task catalog only. This branch does **not** contain a device
baseline. The first meaningful baseline must be recorded after #58 and #59 land
on the measured build.

The benchmark asks: can an average model or a deterministic policy operate a
Samsung A03 with little human interaction, using only the existing Clopsie Agent
Bridge PC surface? It records wall time, tool calls, turns, per-action latency,
and a fixed failure taxonomy. It never uses raw ADB, `uiautomator`, or a hidden
side channel to fake a pass.

## What is in this directory

- `packages/agent-bridge/bench/tasks.ts`: 20 synthetic, non-personal tasks with
  pass/fail criteria, expected end state, setup, cleanup, risk flags, and a
  reference plan.
- `packages/agent-bridge/bench/runner.ts`: the runner. It drives
  `AgentBridgeDriver`, records every bridge call, enforces per-task and
  whole-run deadlines, evaluates the final Eye state, and classifies failures.
- `packages/agent-bridge/bench/taxonomy.ts`: the closed failure taxonomy.
- `packages/agent-bridge/bench/report.ts`: JSON and human report formatting,
  dry-run previews, and percentiles.
- `packages/agent-bridge/bench/cli.ts` and `run.ts`: CLI, `--dry-run`,
  `--list`, duration bounds, and artifact output.
- `packages/agent-bridge/bench/*.test.ts`: Vitest tests for the catalog,
  selectors, end-state checks, taxonomy, runner behavior with a mocked bridge,
  reports, CLI parsing, and the real adapter against the loopback mock bridge.

No new npm dependencies were added. The runner uses the workspace
`@clopsie/agent-bridge` package and Node built-ins only.

## Task statuses

13 tasks are `ready` with the documented base setup. 4 tasks are
`needs_setup` and are skipped unless `--include-setup` is passed after a human
prepares the state. 3 tasks are `blocked` and are never executed.

| ID | Title | Status | Why |
| --- | --- | --- | --- |
| T01 | Open Settings from the app drawer | ready | Base navigation. |
| T02 | Find the battery setting with Settings search | ready | Needs the documented Settings guard waiver. |
| T03 | Open Battery details from search results | ready | Needs the documented Settings guard waiver. |
| T04 | Scroll Settings and open About phone | ready | Needs the documented Settings guard waiver. |
| T05 | Turn Wi-Fi off | ready | Needs the Settings waiver and human Wi-Fi restore. |
| T06 | Turn Airplane mode on and then off | needs_setup | Airplane mode drops LAN; use USB ADB and restore connectivity. |
| T07 | Launch Calculator | ready | Local app, no account. |
| T08 | Launch Clock | ready | Local app, no alarm changes. |
| T09 | Type a synthetic note and verify the text | needs_setup | A local notes app with a blank, non-synced note. |
| T10 | Scroll the Settings list forward and backward | ready | Needs the Settings waiver. |
| T11 | Return home from Settings | ready | Home is allowed even in sensitive packages. |
| T12 | Back out of Settings | ready | Back is allowed even in sensitive packages. |
| T13 | Open Recents, then return home | ready | Screenshot is diagnostic metadata only. |
| T14 | Open a known URL in the browser | blocked | No `openUrl` and no IME Enter action in the current surface. |
| T15 | Close a synthetic notification shade | needs_setup | Human clears personal notifications and posts one synthetic one. |
| T16 | Accept a benign system dialog | needs_setup | Human queues a benign permission dialog; prior state is restored. |
| T17 | Tap a list item after a reorder | blocked | #59 strict ref identity is not landed. |
| T18 | Find Calculator through app-drawer search | ready | Live app-drawer filter, no Enter needed. |
| T19 | Round trip Settings, Calculator, home, Settings | ready | Base navigation. |
| T20 | Resume a session after 15 minutes idle | blocked | #62 bridge lifetime and ADB restart path are not landed. |

T14 is blocked on the v1.2 action design, not on a fake workaround. T17 and T20
are blocked on the named issues. Do not score a blocked task as a model failure.

## Failure taxonomy

Every failure maps to exactly one category:

| Category | What it means |
| --- | --- |
| `stale_ref` | The phone rejected an action because the ref no longer identifies the same node. |
| `wrong_tap` | Actions completed but the final package or app title is the wrong place. |
| `timeout` | A bridge call, task deadline, or whole-run deadline expired. |
| `permission` | The PC or phone refused the action: sensitive package, locked keyguard, password field, secure window, own app, kill switch, or permission denial. |
| `perception` | The target node, expected text, or expected interactive element was not found on the right app. |
| `setup` | Pairing, connection, Eye start, snapshot, argument, or environment setup failed before the task could run. |
| `settle` | The screen did not change before the wait ended after an action. |
| `other` | A phone-side generic failure, rate limit, busy queue, or an unclassified error. |

Typed content is never stored: `type` actions record only a byte count and
`text redacted`. Screenshots are requested as metadata only; the runner does not
write image bytes to JSON or the report.

## Build the runner

The Android build always runs in CI. Locally, only compile the TypeScript
runner; do not run Gradle.

```bash
pnpm install --frozen-lockfile
pnpm --filter @clopsie/agent-bridge build
pnpm exec tsc -p packages/agent-bridge/bench/tsconfig.json
```

The compiled executable is `packages/agent-bridge/bench/dist/run.js`.

Dry run and list need no phone, bridge, or ADB:

```bash
node packages/agent-bridge/bench/dist/run.js --list
node packages/agent-bridge/bench/dist/run.js --dry-run
node packages/agent-bridge/bench/dist/run.js --dry-run --json
```

## A03 hidden-display run procedure

### 1. Prepare the test phone

Use the test A03 (`android:192.168.1.2:5555`) on the hidden display. Keep the
main display free. Do not use the Vivo or any personal phone.

Before scoring, confirm `eye_state` reports the hidden-display app package and
not a different main-display screen. If the display lane is wrong, stop and fix
the lane rather than recording a misleading pass or failure.

- Unlock the A03 and keep the screen awake while charging for the run.
- Set a long screen timeout (at least 15 minutes) and disable a secure lock for
  the duration. Locking the screen makes every action fail `locked`.
- Clear personal notifications. Enable Do Not Disturb except for the local test
  app used by T15.
- Use only synthetic test data. No personal accounts, messages, calls, photos,
  email, passwords, or payment flows.
- A03 language and launcher layout should match the reference labels in
  `tasks.ts`. Record the Android version, One UI version, and launcher package.

### 2. Install and start the bridge

Use the CI debug artifact, not a release APK. The current CI job uploads
`clopsie-android-debug.apk` with checksum `clopsie-android-debug.apk.sha256`.
The design's `.proof` application-id clone is not produced by this CI job. Use
the debug APK only on the test A03, verify its SHA-256, and uninstall the
package after the run.

```bash
sha256sum -c clopsie-android-debug.apk.sha256
clopsie bridge setup --serial 192.168.1.2:5555 --apk clopsie-android-debug.apk
```

If `clopsie bridge setup` cannot complete a step, start the bridge from the
Clopsie UI and pair with `clopsie link pair`. Until #62 lands, the bridge
listener lifetime and a fully unattended ADB restart are not guaranteed; a
human may need to start the service. Record that fact in the run notes.

Confirm the PC sees the phone and the Eye state is live:

```bash
node -e "import('@clopsie/agent-bridge').then(async ({AgentBridge}) => { const b = await AgentBridge.create(); console.log(JSON.stringify(b.listDevices(), null, 2)); await b.close(); })"
```

### 3. Decide the Settings guard waiver

The PC safety layer denies actions while Settings, the permission controller, or
the package installer is foreground. Tasks T02, T03, T04, T05, T06, T10, and T17
need a deliberate operator waiver for Settings; T16 needs one for the permission
controller.

For the benchmark only, set an empty denylist in the environment of the runner
process. The runner creates the AgentBridge client itself, so the variable must
be on the `node .../run.js` command (or on the MCP server process if you drive
the same tasks through MCP):

```bash
CLOPSIE_BRIDGE_SENSITIVE_PACKAGES="" node packages/agent-bridge/bench/dist/run.js ...
```

Do not set the waiver in a separate shell and expect the runner to inherit it.
The runner never changes this setting. Restore the default guard immediately
after the run by unsetting the variable or restarting without it. This waiver is
acceptable only on the test A03 with the documented synthetic tasks; do not use
it for ordinary control.

### 4. Prepare needs_setup tasks (optional, `--include-setup`)

- T06: connect USB ADB, select the ADB transport, confirm Airplane mode is off,
  and be ready to restore Wi-Fi.
- T09: open a local, non-synced notes app at a fresh blank note.
- T15: clear personal notifications and post one synthetic notification from a
  local test app.
- T16: queue one benign permission dialog for a local test app and record the
  prior permission state.

If a setup item is not ready, leave it out. The default dry run reports which
tasks are skipped.

### 5. Run the harness

Start with a dry run, then a bounded live run. Use both artifacts so the JSON is
machine-readable and the Markdown is reviewable.

```bash
node packages/agent-bridge/bench/dist/run.js --dry-run

node packages/agent-bridge/bench/dist/run.js \
  --transport adb \
  --device "A03" \
  --max-task-ms 120000 \
  --max-total-ms 1800000 \
  --artifacts-dir artifacts/a03-run
```

Add `--include-setup` only after the four setup items are ready. Use
`--tasks T01,T07` for a smoke test before the full run. Use `--json` instead of
the human report when another tool consumes the output.

The runner:
- connects and starts Eye once, then runs selected tasks in order;
- observes, acts, and verifies only through `AgentBridge`;
- records every call with wall latency, action name, safe summary, and error
  category;
- waits for the expected end state with `eye_watch` up to
  `--verify-timeout-ms`, not a blind sleep;
- resets to home after each executed task and records that cleanup separately;
- stops the Eye daemon and disconnects at the end.

If the PC sensitive-package guard is still active and a selected task needs the
waiver, the run notes warn about it and the task will fail with `permission`.

## Artifact expectations

A live run writes:

- `a03-<timestamp>.json` with `schemaVersion: 1`, `mode: "live"`, the task
  results, per-call records, summary counts, percentiles, failure counts, and
  session setup/teardown timings.
- `a03-<timestamp>.md` with the human summary, task table, failures, skipped and
  blocked tasks, and taxonomy counts.

Before reporting numbers, check:

- the JSON has all 20 task entries and the expected blocked/setup statuses;
- `.session.error` is absent;
- `.session.sensitivePackages` shows whether the Settings waiver was active;
- `.summary.executed` matches the tasks you meant to run;
- the APK SHA-256 and CI artifact URL are recorded outside the JSON (the runner
  does not know the APK path);
- no run is labeled a baseline unless #58 and #59 are in the measured build.

Do not put personal screenshots or notification content in the artifacts. The
runner writes no image bytes.

## Cleanup

1. Stop the bridge and Eye daemon.
2. Turn Wi-Fi back on and Airplane mode off if T05 or T06 ran.
3. Restore the previous Settings guard: unset
   `CLOPSIE_BRIDGE_SENSITIVE_PACKAGES` or restart the bridge without the waiver.
4. Delete the synthetic note and remove the synthetic notification.
5. Restore the test app's prior permission state or uninstall the test app.
6. Disable the accessibility service if it was enabled only for this run.
7. Uninstall the Clopsie debug package from the test A03:
   `adb -s 192.168.1.2:5555 uninstall org.clopsie.app`
   (use the clone package name if a `.proof` build was supplied).
8. Confirm the phone is idle, the hidden display is still safe, and no personal
   data was read. Redact any retained diagnostic screenshots.

Do not leave the benchmark clone, synthetic notification, or permission change
behind.

## Reproduce after #58 and #59

1. Fetch current `origin/main`; confirm the #58 and #59 changes are present.
2. Rebuild the debug APK in CI and record the run URL and SHA-256. Do not reuse
   an older APK.
3. Reinstall the freshly downloaded APK, re-pair, and start the bridge.
4. Use the same Android version, launcher layout, transport, guard waiver, and
   `--include-setup` choice as the run you compare against.
5. Run the same command and keep both JSON artifacts. Compare task IDs and
   statuses first; a changed catalog is not a regression.
6. Report p50/p95 task and action wall time, tool calls, turns, settle timeouts,
   pass rate, and failure counts. Do not compare numbers across different APK
   SHA-256 values or different transports.

Until #58 and #59 are both in the measured build, the harness can be exercised
but its numbers are not the A03 baseline. This branch intentionally contains no
device numbers and does not claim that a phone run passed.