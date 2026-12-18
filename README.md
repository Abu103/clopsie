# Clopsie

Clopsie is a local-first, account-free screen recorder for Android and Windows 11, with optional AI provider integration and direct phone-to-PC transfer.

Clopsie is a fork of [Clipy Local](https://github.com/clipy-recorder/clipy), which is licensed under Apache-2.0. Fork-specific work is also Apache-2.0.

## What is in this base

- **Android app (`android/`)**: Kotlin and Jetpack Compose using Material 3 Expressive, Material You dynamic color, and edge-to-edge rendering. This foundation build contains the themed shell and navigation; recording, AI providers, and Link will be added on top.
- **Windows CLI (`packages/cli-foss/`)**: standalone Bun-compiled executable using `@clipy/capture` and FFmpeg to record local MP4, AREC, and interaction metadata. Shipped as `clopsie-windows-x64.exe`.
- **Shared packages (`packages/`)**: `@clopsie/ai-catalog` for the bundled models.dev catalog, `@clopsie/link-core` for the ADB and LAN transfer protocol, and upstream `@clipy/capture`, `@clipy/local-config`, `@clipy/moments`, and `@clipy/transcribe`.
- **Upstream desktop (`desktop/`)**: Clipy Local's Tauri desktop source is kept for attribution and possible future reuse. It is not built by Clopsie's current CI workflows.

## Why Jetpack Compose instead of Native Shell on Android

Clopsie uses Jetpack Compose on Android because the app needs native Material 3 Expressive components, Material You dynamic color, Android accessibility, and first-class Android tooling. See `docs/decisions/android-ui-framework.md` for the comparison and hybrid assessment.

## Build and CI

All compilation, unit tests, Android APK assembly, and Windows executable builds run in GitHub Actions. Do not run heavy Gradle or Bun builds on the development laptop.

- `CI`: TypeScript builds and tests, license checks, workflow pin checks, Android unit tests, lint and debug APK assembly, and Windows CLI compile plus smoke test.
- `Build apps`: manual workflow and release tags (`clopsie-v*`) that produce the Android debug APK and `clopsie-windows-x64.exe` artifact zip with SHA-256 checksums.

See `BUILD.md` for local setup commands that are safe to run and the Actions workflow details.

## Privacy

Clopsie does not include accounts, telemetry, advertising, or a hosted Clipy service. Network access is opt-in for AI provider calls, catalog refresh, and Link transfers. Recordings stay local unless the user sends them.

## Documentation

- `BUILD.md`: build and release workflow
- `FOSS.md`: fork policy and licensing
- `THIRD_PARTY_NOTICES.md`: third-party licenses and attributions
- `docs/contracts/link-v1.md`: Link protocol contract
- `docs/decisions/android-ui-framework.md`: NSH vs Jetpack Compose decision

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
