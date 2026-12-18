# A03 before measurements (main @ ea396d2, debug APK)

Device: SM-A035F (Galaxy A03), Android 13 (API 33), 720x1600 @ 300 dpi, animator scale 0.0.
APK: `clopsie-android-debug.apk` from CI run 50336762587 (debuggable, no R8, no baseline profile).

## `am start -W` cold start (5 runs)

| Run | LaunchState | TotalTime | WaitTime |
| --- | --- | --- | --- |
| 1 | COLD | 2644 ms | 2660 ms |
| 2 | COLD | 2379 ms | 2383 ms |
| 3 | COLD | 2335 ms | 2339 ms |
| 4 | COLD | 2324 ms | 2327 ms |
| 5 | COLD | 2376 ms | 2379 ms |

Median: 2376 ms TotalTime.

## Tab switch `dumpsys gfxinfo` (reset, then 5 taps: AI, Library, Link, Settings, Record)

Summary (`before-a03-gfxinfo.txt`):

- Total frames rendered: 15
- Janky frames: 15 (100.00%)
- 50th percentile: 350 ms
- 90th percentile: 850 ms
- 95th percentile: 1200 ms
- 99th percentile: 1200 ms
- Missed Vsync: 10, Slow UI thread: 12, Slow issue draw commands: 4

Per-frame durations from `before-a03-framestats.txt` (`FrameCompleted - IntendedVsync`):

1200, 800, 192, 252, 297, 78, 865, 630, 108, 797, 710, 113, 366, 370, 95 ms.

Each tab switch produced a first frame blocked on the UI thread (PerformTraversalsStart -
HandleInputStart up to 766 ms), matching cold composition, Keystore, JSON/disk reads and
Link identity/network-interface work on the main thread.
