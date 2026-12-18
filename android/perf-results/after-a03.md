# A03 after measurements (feat/7-android-performance, benchmarkRelease APK)

Device: SM-A035F (Galaxy A03), Android 13 (API 33), 720x1600 @ 300 dpi, animator scale 0.0
(same device state as `before-a03.md`).

APK: `clopsie-android-benchmark.apk` from CI run 50354894844 (`:app:assembleBenchmarkRelease`),
1,664,200 bytes (debug APK was 13,745,549 bytes), sha256
`273c66f20445044b05171dbb86fb1f863a8c347bbe184b486b499a237bec4c54`.
Variant properties: R8 minify + resource shrinking on, `profileable`, debug-signed,
`assets/dexopt/baseline.prof` present (6,960 bytes; compiled from
`app/src/main/generated/baselineProfiles/baseline-prof.txt`), `profileinstaller` 1.4.1.
Debug StrictMode traversal of all five tabs on the CI debug APK logged zero violations.

## `am start -W` cold start (5 runs)

### Fresh install, before ART profile compilation

| Run | LaunchState | TotalTime | WaitTime |
| --- | --- | --- | --- |
| 1 | COLD | 860 ms | 862 ms |
| 2 | COLD | 611 ms | 615 ms |
| 3 | COLD | 583 ms | 586 ms |
| 4 | COLD | 592 ms | 595 ms |
| 5 | COLD | 614 ms | 618 ms |

Median: 611 ms TotalTime (before: 2376 ms).

### After baseline profile compilation (`adb shell cmd package compile -m speed-profile -f org.clopsie.app`)

| Run | LaunchState | TotalTime | WaitTime |
| --- | --- | --- | --- |
| 1 | COLD | 374 ms | 376 ms |
| 2 | COLD | 286 ms | 290 ms |
| 3 | COLD | 300 ms | 303 ms |
| 4 | COLD | 322 ms | 325 ms |
| 5 | COLD | 299 ms | 302 ms |

Median: 300 ms TotalTime (87% lower than before).

## Tab switch `dumpsys gfxinfo` (reset, then 5 taps: AI, Library, Link, Settings, Record)

### Fresh install, before ART profile compilation (`after-a03-preprofile-*`)

- 17 frames, 15 janky (88.24%), UI thread 0-89 ms per frame
- Summary: p50 85 ms, p90 200 ms, p95/p99 300 ms
- Tap -> first frame complete (per switch): 119.8, 99.0, 85.7, 107.5, 84.9 ms
  (p50 99.0 ms, p90 119.8 ms)
- First visit to AI also rendered two follow-up frames (307 ms and 232 ms) while the
  bundled catalog and saved provider config finished loading.
- Warm process run (second pass, stores cached): 107 frames, p50 18 ms, p90 34 ms,
  switch latency p50 72.8 ms, p90 115.1 ms.

### After baseline profile compilation (`after-a03-*`)

- 117 frames, 54 janky (46.15%), summary: p50 20 ms, p90 32 ms, p95 34 ms, p99 48 ms
- Framestats p50 20.6 ms, p90 34.8 ms, max 56.7 ms
- Tap -> first frame complete (per switch): 42.7, 33.3, 40.7, 37.4, 42.4 ms
  (p50 40.7 ms, p90 42.7 ms, max 42.7 ms)
- Before: 15 frames, 100% janky, p50 350 ms, p90 850 ms, p95/p99 1200 ms.

Tab-switch p90 is 42.7 ms with the compiled baseline profile (119.8 ms before
compilation) against the 150 ms acceptance target, down from 850-1200 ms before.

## Scroll (`dumpsys gfxinfo`, 4 flings on Link `LazyColumn`)

After baseline profile compilation (`after-a03-scroll-*`):

- 177 frames, 3 janky (1.69%), 0 missed vsync, 1 slow UI frame, 1 slow draw command
- Summary: p50 14 ms, p90 18 ms, p95 18 ms, p99 21 ms
- Framestats block: p50 12.3 ms, p90 18.3 ms, max 18.7 ms

No scroll hang or frame stall after switching to the Link tab.

## State retention and loading checks

- Link tab scrolled to "Send text, file, or recording"; switching Link -> AI -> Link
  returned to the same scrolled position (identical UI hierarchy dump, 24,914 bytes).
- Link identity loaded off the main thread and rendered device name, id, fingerprint and
  LAN address; AI catalog rendered "332 PROVIDERS" and "10,353 model offerings" with no
  main-thread disk/network StrictMode violations on the debug APK.

## Perfetto trace

`clopsie-a03-after.perfetto-trace.gz` is an 8 s on-device trace (sched, freq, idle, am,
wm, gfx, view, dalvik) covering a cold start and a pass through all five tabs on the
benchmarkRelease APK.
