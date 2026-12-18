# Decision: Jetpack Compose for the Android UI

Status: accepted for the Clopsie base.

## Question

Should the Android app use Native Shell (NSH) TSX, Jetpack Compose, or a hybrid of both to meet the Material Design 3 Expressive and Material You requirements while keeping strong performance?

## Decision

Use **Jetpack Compose with Material 3 1.5.0 (Compose BOM 2026.11.01)** for the Android app. Do not embed NSH in the Android app.

NSH is removed from the Android host. The Windows deliverable is the standalone Bun CLI. A Windows GUI, if added later, can use Compose Multiplatform or a Tauri shell after a separate evaluation.

## Category comparison

| Category | NSH | Jetpack Compose | Advantage for Clopsie |
| --- | --- | --- | --- |
| Material 3 Expressive | NSH provides native views and an app-owned design layer. M3 Expressive components, shape morph, and expressive motion would have to be reimplemented in TSX. | `androidx.compose.material3:material3:1.5.0` ships `MaterialExpressiveTheme`, `MotionScheme.expressive()`, expressive components, `MaterialShapes`, and expressive typography as stable APIs. | Compose |
| Material You | NSH accepts host theme overrides, but wallpaper-derived dynamic color and Android 12+ color roles are not built in. | `dynamicLightColorScheme` / `dynamicDarkColorScheme` read the system wallpaper palette directly; fallback schemes cover older Android. | Compose |
| Rendering architecture | Android `View` hierarchy plus NSH's Rust engine and QuickJS for TSX. Updates cross a JS runtime. Rust components avoid JS. | Native Android Compose runtime compiled with Kotlin. No JS VM. Single layout pass. | Neutral to Compose for this app |
| Performance and jank | NSH reports fast engine starts and small per-update costs. Its own Android gallery report still shows 5-7% janky frames on some back transitions; third-party heavy-benchmark runs place NSH below Compose on grid mount and scroll. Those runs use older NSH releases, so treat them as directional. | Android's hero benchmarks show Compose 1.13 matching Views for scroll jank (0 excess jank points since 1.9), TTID faster than Views (147.65 ms vs 152.87 ms), and TTFD about 12.5% slower than Views on Pixel 6. | Compose |
| Heavy work in this app | Screen capture, H.264/AAC encoding, networking, TLS, file I/O, and Keystore are native Android APIs whichever UI toolkit is used. | Same native Android services; Compose only draws UI. | Neutral |
| Cross-platform sharing | Strong: one TSX codebase for Android, iOS, Windows, macOS, Linux, web, and TUI. Rust modules are shared too. | Android-first. Compose Multiplatform can share UI with Windows later, but capture, link, and services remain platform-specific. | NSH in theory; Compose for this milestone |
| Windows GUI future | NSH can package a Windows app from the same TSX, but cannot record on Windows without an added native bridge. | Compose Multiplatform Desktop can share the M3 Expressive Compose UI with Android; Windows capture still needs native FFmpeg integration. | Comparable; defer |
| Ecosystem and libraries | Young framework with a smaller third-party ecosystem and fewer Android-specific libraries. | Android's primary UI toolkit, with first-party libraries for navigation, lifecycle, MediaStore, Keystore, DataStore, and testing. | Compose |
| Accessibility | NSH maps to native views and supports accessibility props. Material components and semantics must be built by the app. | Compose provides Material components with semantics, TalkBack integration, focus handling, and accessibility testing APIs. M3 1.5 improves keyboard and focus behavior. | Compose |
| Tooling and debugging | `nsh` CLI, hot reload, trace, headless tests. IDE support is limited compared with Android tooling. | Android Studio, Layout Inspector, Compose Preview, Macrobenchmark, JankStats, profiler, lint, R8, and Compose UI testing. | Compose |
| Testing and CI | Headless NSH tests; Android tests are less standard. | JVM unit tests, Robolectric, Compose UI tests, instrumentation tests, emulator runners, macrobenchmarks, and lint run in GitHub Actions. | Compose |
| Language and team workflow | TypeScript/TSX plus optional Rust; JS runs in QuickJS for TSX apps. | Kotlin with coroutines and Flows; compiled, strongly typed, and aligned with Android services. | Compose for Android |
| Build and packaging | `nsh` bundles an AAR plus the NSH engine and a TSX bundle. | Standard Gradle Android build; Compose and Material are R8-friendly and ship baseline profiles. | Compose |
| Stability and support | Newer project, rapidly changing APIs, smaller community. | Mature, backed by Google, with LTS-style release notes, security updates, and broad device coverage. | Compose |
| Licensing | Apache-2.0. | Apache-2.0. | Tie |

## Benchmark interpretation

- Google's Compose hero benchmarks are the relevant source for Android UI jank: since Compose 1.9 it matches Views for scrolling, and Compose 1.13 has faster time-to-initial-display than Views in that benchmark. Time-to-full-display remains around 12% slower than Views, which matters for cold-start tuning but not for choosing the UI toolkit.
- NSH's performance report shows strong desktop and engine-level numbers (microsecond engine start, fast row rebinding). On Android, its own gallery data includes measurable back-transition jank on some pages. Third-party cross-framework benchmarks put NSH behind Compose on several heavy Android panel scenarios. Those figures use older NSH releases and vendor-run methodology, so they are not a substitute for a release macrobenchmark on the target device.
- Clopsie's heaviest work is MediaProjection capture, MediaRecorder encoding, Keystore, TLS, and file transfer. None of those are made faster by NSH; they are Android platform APIs in either design.
- The Android base will add Macrobenchmark startup and scroll tests once real recording screens exist. The A03 and other physical-device measurements will be the final check for this app.

## Can NSH and Compose be combined?

Technically yes:

1. A Compose app can host an NSH screen in an `AndroidView` wrapping `NshView` (a `FrameLayout`). Each `NshView` owns an independent NSH engine, JS VM, and lifecycle.
2. An NSH host can expose a `ComposeView` to TSX as a registered native component through `nativeComponent`/`nativeModule`, with host commands and events bridging state.

The hybrid is still the wrong default here:

- Two UI runtimes, two navigation systems, and two theming systems increase APK size, startup cost, and memory use.
- Material You dynamic color, M3 Expressive components, and Compose semantics live in Compose. Rebuilding them as NSH components duplicates work and still lacks the real Material components.
- State, back handling, accessibility focus, lifecycle, and test automation must cross a host boundary. Bugs at that boundary are harder to diagnose than either framework alone.
- NSH's performance strengths do not transfer through a hybrid. The host still pays for both runtimes, and our Android workload is native capture and networking, not TSX UI rendering.

If a future feature needs runtime-delivered TSX screens, embedding a single NSH view for that isolated feature is reasonable. It should not become the app shell.

## Sources

- NSH introduction, platforms, Android embedding, and performance report: https://nsh.dev/docs , https://nsh.dev/docs/android , https://nsh.dev/docs/performance-report
- Compose performance and hero benchmarks: https://developer.android.com/develop/ui/compose/performance , https://developer.android.com/develop/ui/compose/performance/herobenchmark
- Compose Material 3 1.5.0 notes: https://developer.android.com/jetpack/androidx/releases/compose-material3
- Compose November 2026 release: https://developer.android.com/blog/posts/jetpack-compose-november-2026-release
- NSH embedding API: `nsh.aar`, `com.longbridge.nsh.NshView`, `nativeComponent`/`nativeModule` in NSH docs
