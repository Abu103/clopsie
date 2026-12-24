# Vivo T4x (V2437) 4-task scripted supplement: phone_run, Maestro, agent-device

Date: 2026-12-24. Device: vivo V2437 (Vivo T4x), Android 16 (API 36). Host and tools: same machine and versions as `a03-10-task-phone-run-comparison.md` (Node 22.24.0, Maestro CLI 2.14.0, agent-device 0.22.12 core CLI). Clopsie: the same `clopsie-v0.1.0-dev.2` debug APK, SHA-256 `657a80520de236bc404575a74b3e4990c5525ffcff20b2d4b987f13e8720ea1e`.

The user granted a one-time override to test the Vivo T4x main display, which is otherwise hidden-display only. The run was limited to four non-mutating flows on Vivo's own Calculator (`com.vivo.calculator`) and Camera (`com.android.camera`) because the A03 test apps (OpenCalculator, GrapheneOS Camera, OpenRecorder) are not installed there and the Vivo has personal apps and data that were not touched. Flows are in `docs/benchmarks/phone-run-flows/vivo/`.

Before each task the harness force-stopped the target app (no app data was cleared on the personal phone), woke display 0, pressed Home on display 0, and waited 1.5 seconds. Reset time is not counted. The PC was paired to the Vivo over Link and Agent Bridge was connected over ADB serial `192.168.1.4:5555`; Maestro and agent-device were given the Vivo serial explicitly.

## Results

| Task | phone_run ms | Maestro ms | agent-device ms |
| --- | ---: | ---: | ---: |
| 01 vivo calculator open | 1374 | 20532 | 15490 |
| 02 vivo calculator settings | 1588 | failed, timed out at 120021 | 11780 |
| 03 vivo calculator scientific | 1293 | failed, 4545 | 13278 |
| 04 vivo camera open | 5475 | failed, 4473 | 15449 |

| Tool | Passed | Total ms | Average ms | Tool calls | Output bytes | Est. tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| phone_run | 4/4 | 9730 | 2433 | 4 (1 per task) | 1367 | 342 |
| agent-device core CLI | 4/4 | 55997 | 13999 | 19 (4 to 6 per task) | 7574 | 1894 |
| Maestro CLI | 1/4 | 149571 | 37393 | 4 effort | 688 | 172 |

## Findings

- phone_run passed 4/4 on the Vivo too and was 5.8x faster than agent-device core CLI over the same four flows (9.7 s vs 56.0 s total), consistent with the A03 result.
- agent-device core CLI passed 4/4 but needed 19 process invocations and 7.6 KB of output versus phone_run's 4 calls and 1.4 KB.
- Maestro CLI passed only the calculator open flow on the Vivo. The calculator settings flow hung for 120 s on Tap Settings; the scientific calculator and camera open flows failed; a rerun of the scientific flow also hung and was stopped. The Vivo was a personal phone in use with other foreground/overlay windows, which made Maestro's driver behavior unstable. This is a Vivo result, not a change to the clean 10/10 Maestro result on the A03.
- Agent Bridge snapshots on the Vivo occasionally reported a stale foreground window while the target app was actually in front; the four passing flows still resolved correctly.

## Cleanup

After the run, Clopsie and the test helper packages installed for the benchmark (`dev.mobile.maestro`, `dev.mobile.maestro.test`, `com.callstack.agentdevice.snapshothelper`) were uninstalled from the Vivo. The original `enabled_accessibility_services` value was restored, the Vivo peer was removed from the PC Link state, and Vivo adb forwards were cleared.
