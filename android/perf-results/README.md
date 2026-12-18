# Clopsie Android performance results

Device: Samsung Galaxy A03 (SM-A035F, a03nnxx), Android 13 (API 33), 720x1600 @ 300 dpi,
Wi-Fi ADB (`192.168.1.2:5555`). Animator duration scale on the test device: `0.0`.

Build under test:
- Before: `debug` APK from main CI run 50336762587 (no R8, no baseline profile, no StrictMode).
- After: `benchmarkRelease` variant (release-like, R8 minify + resource shrinking, `profileable`,
  debug-signed, baseline profile + `profileinstaller`) from `feat/7-android-performance` CI.

## How to measure on the A03

Install the debug-signed release-like APK:

```powershell
adb install -r android/app/build/outputs/apk/benchmarkRelease/app-benchmarkRelease.apk
# or from the CI artifact clopsie-android-benchmark
```

Cold start (`am start -W`):

```powershell
1..5 | ForEach-Object {
  adb shell am force-stop org.clopsie.app
  Start-Sleep -Milliseconds 800
  adb shell am start -W -S org.clopsie.app/.MainActivity |
    Select-String "TotalTime|WaitTime|LaunchState"
}
```

Tab switch (`dumpsys gfxinfo`):

```powershell
adb shell dumpsys gfxinfo org.clopsie.app reset
# Tap each bottom tab (720x1600): AI 360,1410 / Library 213,1410 / Link 506,1410 /
# Settings 654,1410 / Record 72,1410, waiting ~1.5 s between taps.
adb shell dumpsys gfxinfo org.clopsie.app
adb shell dumpsys gfxinfo org.clopsie.app framestats
```

Frame duration = `FrameCompleted - IntendedVsync` for each row in the `---PROFILEDATA---`
section of the framestats dump. Percentiles and `Janky frames` in the summary use the same data.

StrictMode (debug APK only): after opening every tab, check that no main-thread disk/network
violation was logged:

```powershell
adb logcat -d -s StrictMode | Select-String "policy violation"
```

Perfetto trace on the A03:

```powershell
adb shell perfetto -o /data/misc/perfetto-traces/clopsie-trace.perfetto-trace -t 8s \
  sched freq idle am wm gfx view binder_driver dalvik res memory
adb pull /data/misc/perfetto-traces/clopsie-trace.perfetto-trace android/perf-results/
```

## Macrobenchmarks (device-only; emulators are not representative)

The `:benchmark` module is a `com.android.test` module using Macrobenchmark 1.5.0 and the
`androidx.baselineprofile` plugin (1.5.0). It contains:
- `StartupBenchmark` (cold and warm `StartupTimingMetric`)
- `TabSwitchBenchmark` (`FrameTimingMetric` across all five tabs)
- `ScrollBenchmark` (`FrameTimingMetric` flinging the Link `LazyColumn`)
- `BaselineProfileGenerator` (`BaselineProfileRule` startup + tabs/scroll journeys)

Run on a connected A03 (Android 13 / API 33 supports profile generation without root):

```bash
cd android
gradle :benchmark:connectedBenchmarkReleaseAndroidTest
gradle :app:generateBaselineProfile -Pandroidx.baselineprofile.forceonlyconnecteddevices=true
```

`generateBaselineProfile` builds the app with R8 and the generated profile is written to
`app/src/release/generated/baselineProfiles/baseline-prof.txt`. Rebuild `benchmarkRelease`
after regenerating so the new profile is compiled into the APK.

No emulator benchmark job is wired in CI: Macrobenchmark requires a non-emulator device for
meaningful frame timings (`skipBenchmarksOnEmulator = true`), and baseline profile generation
needs an API 33+ connected device or root.
