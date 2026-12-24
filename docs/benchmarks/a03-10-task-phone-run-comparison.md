# A03 10-task scripted comparison: phone_run, Maestro, agent-device

Date: 2026-12-24. Device: Samsung A03 (SM-A035F), Android 13 (API 33). Host: Windows 11, PowerShell 5.1, Node 22.24.0, Java 23.0.2. Clopsie: developer preview `clopsie-v0.1.0-dev.2` debug APK, SHA-256 `657a80520de236bc404575a74b3e4990c5525ffcff20b2d4b987f13e8720ea1e`, installed on the A03 and paired over Link; Agent Bridge connected over ADB serial `192.168.1.2:5555`, Eye started at 3 fps. Tools: Maestro CLI 2.14.0, agent-device 0.22.12 (core CLI).

## What was measured

Ten synthetic, non-personal tasks were written as one Maestro YAML subset script each, using only `launchApp`, `tapOn`, `inputText` (not needed by these flows), `extendedWaitUntil`, and `assertVisible`. The flows are in `docs/benchmarks/phone-run-flows/`. They target Calculator, Clock, Camera, and OpenRecorder. No Settings tasks are included because the phone-side sensitive-package guard refuses actions in Settings regardless of PC settings.

Before each task the harness reset app state (clear data for Calculator, force-stop for the others), woke the main display, pressed Home on display 0, and waited 1.2 to 1.5 seconds. Reset time is not counted in task time.

- phone_run: one persistent Agent Bridge session; each task is one `phone_run` call through the merged code path (`executePhoneRun`, same as the weak MCP tool).
- Maestro: one `maestro test <flow.yaml>` CLI invocation per task. `ANDROID_SERIAL=192.168.1.2:5555` was required on this host because two ADB devices were visible (the A03 and the Vivo). Timing includes JVM and Maestro driver startup per invocation.
- agent-device: the core CLI (`open`, `press --settle`, `wait text`, `close`) driven per step because installing the `@agent-device/maestro` plugin failed with `COMMAND_FAILED`. Timing includes one Node CLI process per step and one `close` call per task.

Model calls during execution are 0 for all three because the scripts were provided up front; this measures scripted tool execution, not an LLM-in-the-loop agent. Tool calls and output bytes show the round-trip cost a model would pay.

## Results

| Task | phone_run ms | Maestro ms | agent-device ms | phone_run steps | Maestro pass | agent-device pass |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 01 open calculator | 922 | 16385 | 9431 | 3 | yes | yes |
| 02 calculator clear | 1943 | 18913 | 14225 | 4 | yes | yes |
| 03 calculator backspace | 1969 | 18632 | 9721 | 4 | yes | yes |
| 04 open clock | 1310 | 22621 | 7499 | 3 | yes | yes |
| 05 clock alarm tab | 1581 | 27280 | 10055 | 5 | yes | yes |
| 06 clock stopwatch tab | 1278 | 29014 | 10545 | 5 | yes | yes |
| 07 clock timer tab | 1519 | 29778 | 8872 | 5 | yes | yes |
| 08 clock world clock tab | 1762 | 28827 | 10050 | 5 | yes | yes |
| 09 camera open | 1013 | 16065 | 6302 | 3 | yes | yes |
| 10 recorder open | 982 | 15429 | 5991 | 3 | yes | yes |

| Tool | Passed | Total ms | Average ms | Tool calls | Output bytes | Est. tokens (bytes / 4) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| phone_run | 10/10 | 14279 | 1428 | 10 (1 per task) | 3798 | 950 |
| Maestro CLI | 10/10 | 222944 | 22294 | 10 (1 per task) | 2437 | 609 |
| agent-device core CLI | 10/10 | 92691 | 9269 | 50 (4 to 6 per task) | 16109 | 4027 |

Maestro output bytes are low because its default console output hides snapshots and diff details; agent-device prints snapshots and diffs on every step, which is why its output and call count are higher.

## Findings

- phone_run completed the 10 scripted tasks in 14.3 s total, 6.5x faster than agent-device core CLI (92.7 s) and 15.6x faster than Maestro CLI (222.9 s) on this host. The gap is mainly process, daemon, and Maestro driver startup per invocation, not per-action device speed.
- phone_run used one tool call per task and 3.8 KB of output; agent-device used 50 calls and 16.1 KB; Maestro used 10 calls and 2.4 KB.
- A fail-closed edge showed up during development: launching immediately after pressing Home while the main display had no focused window returned `own_app_refused` ("Clopsie is in the foreground"). Waiting 1.2 s after Home before the first action removed the failures. A pinned picture-in-picture window on the main display also became the selected window until it was closed before the run.
- The Maestro driver failed to start until `ANDROID_SERIAL` was set to the A03 because two Android devices were connected to adb. That is a host setup note, not a flow failure.
- Agent Bridge and these flows operate on the main display (display 0). The phone's hidden display used by phonedriver was not the display the accessibility service read or drove.

## Limits

- One run per tool, 10 tasks, single device. Clock and camera results depend on the installed apps (de-Googled A03 with OpenCalculator, Samsung Clock, GrapheneOS Camera, OpenRecorder).
- No Settings tasks because of the phone-side sensitive-package guard. Arithmetic result text in Calculator is not exposed because it is an editable field, so Calculator tasks cover open, clear, and backspace only.
- `inputText` is implemented and unit-tested in phone_run but none of these 10 flows needed typing.
- Model calls and tokens are scripted-execution proxies; a separate LLM-in-the-loop run would be needed to measure model tokens end to end.
