# Clopsie agent-tool progress report

Date: 2026-12-24
Repo: `Abu103/clopsie`, branch `main`
Report commit baseline before this report: `7ac2383`

## 1. Executive summary

The four steps from Claude's plan have been executed as far as the evidence currently allows:

1. `#60` per-peer control consent, visible stop, and action audit is merged and released.
2. A developer preview release exists with a disclaimer, one-command installer, checksums, licenses, and SBOM.
3. `phone_run` is merged: a 5-command Maestro-like script tool over the existing Agent Bridge MCP surface, available in weak and full profiles.
4. The 10-task scripted comparison on the A03 and a 4-task supplement on the Vivo T4x are published.

The strongest result is speed and reliability for scripted phone execution on this laptop: `phone_run` completed 10/10 A03 flows in 14.3 s total, versus 92.7 s for agent-device core CLI and 222.9 s for Maestro CLI. The missing evidence is an LLM-in-the-loop benchmark measuring real model calls and tokens; the current runs used pre-written scripts, so model calls during execution were zero for all three tools.

## 2. What shipped

### 2.1 `#60` control consent

- Merge commit: `7115055` (`merge: #60 per-peer control consent, visible stop indicator, and action audit`).
- Fix before merge: `a8df8ba` kept a trailing newline on audit-file rewrite, fixing `BridgeAuditLogTest > fileLogStaysBoundedOnDisk`.
- Consent logic reviewed: default deny per fingerprint, server refuses before a session exists, runtime re-checks at session creation and subscribe, revocation closes live sessions with `control_not_allowed`, audit records action/peer/result/code only.
- CI: fix branch `51564847713` passed; main `51566748548` passed.
- `#54` and `#55` were confirmed already merged (`ab38c2f`, `516dda0`) and closed.

### 2.2 Developer preview release

Release: `clopsie-v0.1.0-dev.2` (prerelease)
https://github.com/Abu103/clopsie/releases/tag/clopsie-v0.1.0-dev.2

Assets: `clopsie-android-0.1.0-debug.apk`, its `.sha256`, `clopsie-windows-x64.zip`, its `.sha256`, `setup-dev.ps1`, `SHA256SUMS`, `sbom.cdx.json`, `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`.

Verified SHA-256 values:

- APK: `657a80520de236bc404575a74b3e4990c5525ffcff20b2d4b987f13e8720ea1e`
- CLI zip: `492301db3b3c44f69d7383ace446efc4e7f08b375087c4307e21300bdd1d33e2`
- `setup-dev.ps1`: `714fc972a271acce3c07f478d214e1d9e73e0c5902485435910fb1eeadb1e0b9`

Validation:
- `SHA256SUMS` matched all three release files.
- `scripts/setup-dev.ps1` downloaded from the release, verified SHA-256, checked adb and the A03, and installed with `adb install -r`, exit 0.
- `-DryRun` resolved the release and printed the planned action without installing.

Fixes found during the real run:
- `19f26de`: release job lacked a checkout, causing `fatal: not a git repository` from `gh release create --verify-tag`.
- `c9f0ae9`: this laptop's PowerShell 5.1 has no `Get-FileHash`; installer now computes SHA-256 with .NET `System.Security.Cryptography.SHA256`.
- `51a50ec`: temp cleanup could fail after a successful install; cleanup is now best effort.

Note: tag `clopsie-v0.1.0-dev.1` exists but has no release because its publish step failed; `dev.2` is the working release.

Files: `README.md`, `scripts/setup-dev.ps1`, `.github/workflows/build-apps.yml`, `docs/release-checklist.md`.

### 2.3 `phone_run` script tool

- Merge commit: `173dd8a` (`merge: phone_run Maestro-like script tool for Agent Bridge MCP`).
- Contract update: `7deb9f4` (9 weak / 24 full MCP tools, `phone_run` row).
- Original TDD checkpoints: RED `a23b3cd`, GREEN `95aaf91`.
- CI: `51579011700` passed all jobs.
- Five command families only: `open` (`launchApp`, `openLink`, `open`), `tap` (`tapOn`, `tap`), `type` (`inputText`, `type`), `wait` (`wait`, `extendedWaitUntil`), `expect` (`assertVisible`, `assertNotVisible`, `expect`).
- Bounds: 32 KiB script, 50 steps, wait timeout 0-60000 ms, event-driven waits, no new wire messages, reuses action validation, capability gate, sensitive-package guard, kill switch, rate limits, and audit log. Typed text and URL path/query stay redacted.
- Available in both weak and full MCP profiles.

Files: `packages/agent-bridge/src/phone-run.ts`, `mcp-server.ts`, `index.ts`, README, and tests in `packages/agent-bridge/test/phone-run.test.ts`, `mcp-profile.test.ts`, `mcp.test.ts`, `eye-bridge.test.ts`, `eye-integration.test.ts`.

### 2.4 Android v1.2 actions (`#74`)

- Merge commit: `980f387` (`merge: #74 Agent Bridge Android v1.2 actions`).
- CI: branch `51579806700` passed all jobs; main CI for the merged tree passed.
- Implemented `launchApp`, `openUrl`, `notificationShade`, focused IME action, capabilities, validation, manifest queries, and tests.
- A03 device proof completed for `launchApp` (Calculator, Clock, Camera, OpenRecorder) and `openUrl` (opened the default URL handler). `notificationShade` and IME action still need device proof; `#74` remains open with a comment.

## 3. Benchmark evidence

### 3.1 A03 10-task comparison

Device: Samsung A03 (SM-A035F), Android 13 (API 33). Host: Windows 11, PowerShell 5.1, Node 22.24.0, Java 23.0.2. Tools: Maestro CLI 2.14.0, agent-device 0.22.12 core CLI. Flows: `docs/benchmarks/phone-run-flows/`.

Harness reset each task (clear Calculator data or force-stop app, wake display 0, Home on display 0, wait 1.2 s). Reset time excluded. Model calls during scripted execution: 0 for all tools.

| Task | phone_run ms | Maestro ms | agent-device ms |
| --- | ---: | ---: | ---: |
| 01 open calculator | 922 | 16385 | 9431 |
| 02 calculator clear | 1943 | 18913 | 14225 |
| 03 calculator backspace | 1969 | 18632 | 9721 |
| 04 open clock | 1310 | 22621 | 7499 |
| 05 clock alarm tab | 1581 | 27280 | 10055 |
| 06 clock stopwatch tab | 1278 | 29014 | 10545 |
| 07 clock timer tab | 1519 | 29778 | 8872 |
| 08 clock world clock tab | 1762 | 28827 | 10050 |
| 09 camera open | 1013 | 16065 | 6302 |
| 10 recorder open | 982 | 15429 | 5991 |

| Tool | Passed | Total ms | Avg ms | Tool calls | Output bytes | Est. tokens (bytes / 4) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `phone_run` | 10/10 | 14279 | 1428 | 10 | 3798 | 950 |
| agent-device core CLI | 10/10 | 92691 | 9269 | 50 | 16109 | 4027 |
| Maestro CLI | 10/10 | 222944 | 22294 | 10 | 2437 | 609 |

Notes:
- Maestro needed `ANDROID_SERIAL=192.168.1.2:5555` because adb also sees the Vivo.
- agent-device needed `--serial 192.168.1.2:5555` for the same reason.
- agent-device's `@agent-device/maestro` plugin failed to install (`COMMAND_FAILED`), so per-step core CLI commands were used.
- Settings tasks were excluded because the phone-side sensitive-package guard refuses those actions.
- A fail-closed edge appeared: immediately after Home, a null focused window returns `own_app_refused`; waiting 1.2 s removed it. A pinned PiP window on the main display also became the selected snapshot window until closed.
- Agent Bridge uses the A03 main display, not phonedriver's hidden display.

Report: `docs/benchmarks/a03-10-task-phone-run-comparison.md`.

### 3.2 Vivo T4x (V2437) 4-task supplement

The user granted a one-time override to test the Vivo main display. Only four non-mutating flows were run on Vivo's native Calculator (`com.vivo.calculator`) and Camera (`com.android.camera`). No app data was cleared; reset was force-stop, wake, Home. Flows: `docs/benchmarks/phone-run-flows/vivo/`.

| Tool | Passed | Total ms | Avg ms | Tool calls | Output bytes | Est. tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `phone_run` | 4/4 | 9730 | 2433 | 4 | 1367 | 342 |
| agent-device core CLI | 4/4 | 55997 | 13999 | 19 | 7574 | 1894 |
| Maestro CLI | 1/4 | 149571 | 37393 | 4 efforts | 688 | 172 |

Maestro on the Vivo passed calculator open, hung for 120 s on calculator settings, failed calculator scientific and camera open, and a rerun of scientific also hung and was stopped. The Vivo was a personal phone with other foreground windows, which made Maestro's driver unstable; this does not change the clean 10/10 Maestro result on the A03.

Cleanup completed: uninstalled `org.clopsie.app`, `dev.mobile.maestro`, `dev.mobile.maestro.test`, `com.callstack.agentdevice.snapshothelper`; restored original `enabled_accessibility_services`; removed the Vivo peer from `~/.clopsie/link/peers.json`; cleared Vivo adb forwards; force-stopped Vivo Calculator and Camera.

Report: `docs/benchmarks/vivo-t4x-4-task-phone-run-comparison.md`.

## 4. What is proven and what is not

Proven:
- Dev preview release installs through the one-command script with checksum verification on a real A03.
- `phone_run` works on two real phones (A03 API 33 and Vivo API 36) for all scripted flows that were run.
- On identical pre-written flows, `phone_run` has much lower process, daemon, and driver overhead than Maestro CLI and agent-device core CLI on this host.
- Core safety behavior of Agent Bridge, including per-peer consent, revocation, audit, and v1.2 actions, is exercised by CI and by the A03 runs above.

Not proven:
- Real model token savings. Scripts were pre-written, so model calls during execution were zero for all tools; token figures are output-byte estimates.
- Deep task coverage: no typing task, no Settings tasks (guard), few multi-screen flows, no failure-recovery benchmark.
- Repeated-run reliability: one run per tool, no median or variance.
- Maestro reliability on the Vivo and the exact cause of its hangs.
- External developer adoption, install success by others, or long-term value.
- Full `#74` device proof: notification shade and IME action remain unproven on hardware.

## 5. CI status

Latest verified main CI runs:
- `51614494606` success for `7ac2383`
- `51603968220` success for `29fdf67`
- `51586388709` success for `51a50ec`
- Build apps for `clopsie-v0.1.0-dev.2`: `51584232574` success

## 6. Open items and recommended next steps

1. Run an LLM-in-the-loop comparison on the A03: same 10 tasks with a real model using `phone_run` versus the existing `phone_observe`/`phone_act` loop, measuring actual model calls, token usage, and wall seconds. This closes the main evidence gap.
2. Harden `phone_run` from observed failures: retry `stale_ref` on tap/wait (seen on Vivo camera and flash probes), and add typing and multi-screen flows to the benchmark.
3. Repeat the A03 10-task run three times and report median and mean.
4. Finish `#74` device proof for `notificationShade` and IME action.
5. Clear remaining open work: `#85` review, `#71`, `#86` catalog drift workflow.
6. Publish dev preview notes and ask a few developers on weak laptops to install and try it for external evidence.

## 7. Workspace note

Pre-existing uncommitted workspace files (`.github/workflows/refresh-catalog.yml`, `package.json`, `ECC/`, `bun.lock`, `yarn.lock`) were left untouched.
