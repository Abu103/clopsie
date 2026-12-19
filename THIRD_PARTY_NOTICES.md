# Third-party notices

Clopsie is licensed under Apache-2.0. It depends on and incorporates the following third-party works. Full license texts ship with the relevant dependencies and are reproduced in the Android app's About screen and release archives.

| Component | Use | License | Notes |
| --- | --- | --- | --- |
| Clipy Local | Upstream source in this repository | Apache-2.0 | Copyright 2026 Clipy and contributors. See `NOTICE`. |
| models.dev catalog | Bundled provider and model metadata (`packages/ai-catalog/data/models-dev.catalog.json`) | MIT | Source: https://github.com/anomalyco/models.dev. Copyright its contributors. |
| @noble/curves 2.5.1 | P-256 point arithmetic for Link SPAKE2 pairing | MIT | Copyright Paul Miller and contributors. Source: https://github.com/paulmillr/noble-curves. |
| AndroidX, Jetpack Compose, Material Components | Android UI and platform libraries | Apache-2.0 | Copyright The Android Open Source Project. |
| Kotlin and kotlinx libraries | Android language and runtime libraries | Apache-2.0 | Copyright JetBrains s.r.o. and contributors. |
| Bun | Windows CLI compile tool and embedded runtime | MIT | Copyright Oven SH and contributors. |
| Node.js, pnpm, TypeScript, Vitest, Zod, seek-bzip | Build and test tooling or shared packages | MIT / ISC / Apache-2.0 | See lockfiles and package license metadata. Not all are shipped in binary artifacts. |
| FFmpeg | External runtime prerequisite for Windows CLI recording | LGPL-2.1-or-later or GPL-2.0-or-later depending on the build | Not bundled or redistributed by Clopsie. Users install FFmpeg separately. |
| Android skills (android/skills) | Agent instructions vendored under `.opencode/skills/` | Apache-2.0 | Copyright The Android Open Source Project. Source: https://github.com/android/skills. |
| Shizuku API and provider (`dev.rikka.shizuku:api`, `:provider` 13.1.5) | Privileged recording backend (in-process binder to Shizuku, Sui, or compatible forks) | MIT | Copyright RikkaW and contributors. Source: https://github.com/RikkaApps/Shizuku-API. The Shizuku manager apps themselves are separate user-installed works, not bundled. |
| Native Shell (NSH) | Not used in the base | Apache-2.0 | The pre-base NSH port was removed; see `docs/decisions/android-ui-framework.md`. |
| jpeg-js 0.4.4 | JPEG encode/decode for the live-vision frame ring | BSD-3-Clause | Copyright the jpeg-js contributors. Source: https://github.com/eugeneware/jpeg-js. Zero transitive dependencies. |
| sherpa-onnx-node 2.0.1 | Optional peer dependency for on-device transcription in `packages/transcribe`; resolved at runtime only when local transcription is used | Apache-2.0 | Copyright the sherpa-onnx contributors (k2-fsa). Source: https://github.com/k2-fsa/sherpa-onnx. Not bundled in release artifacts by default. |
| JUnit 4.13.2 (`junit:junit`) | Android unit-test framework only | EPL-1.0 | Copyright the JUnit contributors. Test-only dependency; it is not shipped in the app or CLI artifacts. |

If a dependency is added, update this file and ensure `scripts/check-licenses.mjs` allows its license.
