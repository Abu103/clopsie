# Clopsie

Clopsie is a local-first, account-free screen recorder for Android and Windows 11, with optional AI provider integration and direct phone-to-PC Link over ADB or the local network.

Clopsie is a fork of [Clipy Local](https://github.com/clipy-recorder/clipy), licensed under Apache-2.0. Fork-specific work is also Apache-2.0. See `NOTICE` and `THIRD_PARTY_NOTICES.md`.

## Developer preview (sideload)

Clopsie has no Play Store release and no production release yet. A developer preview APK is published from `clopsie-v*` tags to [GitHub Releases](https://github.com/Abu103/clopsie/releases) together with its `.sha256` checksum, licenses, and the `setup-dev.ps1` installer. New releases are signed with the Clopsie release key.

> **Disclaimer:** this is a developer preview, not production software. It is not on the Play Store, it has no auto-update, and reinstalling can lose data. Use a test device only. Clopsie has no telemetry, ads, or accounts; the app uses the network only for actions you start (AI requests, Link pairing/transfer, catalog refresh).

### What works

- Install and launch on Android 8.0+ (API 26) with the Material 3 Expressive UI and Material You dynamic color on Android 12+.
- Record with MediaProjection consent, optional microphone, quality profiles, a stop notification, and an MP4 saved to `Movies/Clopsie`.
- Library with duration, size, resolution, audio flag, SHA-256, share, AREC preview, and delete.
- AI providers: bundled models.dev catalog (332 providers) searchable offline, editable provider/model/endpoint settings, Android Keystore API key storage, explicit connection test, and text/AREC analysis. Video is never uploaded.
- Link screen with pairing, optional foreground Link service, and file/text offers over the Link v1 protocol.
- Settings for appearance, dynamic color, reduced motion, default quality, interaction capture, About and notices, plus opt-in power-user tools (Shizuku/root recording backend, Agent Bridge) for advanced testing.

### Known limits

- **One-time uninstall from `dev.2`.** `clopsie-v0.1.0-dev.2` and earlier previews were debug-signed, and debug signing changes between CI runs. Newer releases are signed with the Clopsie release key, so the first signed release cannot install over dev.2 with `adb install -r`. Uninstall `org.clopsie.app` once first, which deletes app data (settings, stored API keys, Link pairings, library index), then install the signed release. Later release-signed updates install over each other. The CI debug APK used for development is still debug-signed and may need its own uninstall first.
- **No updates, no store.** Re-run the install command to move to a newer preview. Crashes, resets, and feature changes are expected while `0.1.0` is in development.
- **Link v1 is sender-initiated only** (see the limitation below). Android-to-PC Link pairing and transfer still need end-to-end verification on target hosts.
- **Privileged recording** (Shizuku, Sui, or root) is silent, has no microphone track, and needs Shizuku/Sui running or root on the device. Interaction capture needs the accessibility service enabled and stores text changes as `[redacted]`.
- **AI features** need your own provider API key and network access; nothing is sent until you tap test or analyze.
- **Agent Bridge and power tools** are experimental and opt-in.

### Install on Windows (one command)

Requirements: Windows 10/11 with PowerShell 5.1 or newer, [Android SDK platform-tools](https://developer.android.com/tools/releases/platform-tools) (`adb`) on `PATH`, and an Android 8.0+ phone with USB debugging and "Install via USB" enabled. Connect the phone, unlock it, and accept the USB debugging prompt.

No clone needed (downloads the installer from `main` and runs it):

```powershell
irm https://raw.githubusercontent.com/Abu103/clopsie/main/scripts/setup-dev.ps1 | iex
```

From a clone of this repository:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-dev.ps1
```

The installer resolves the latest published `clopsie-v*` GitHub Release, downloads the APK and its `.sha256`, verifies the SHA-256 and stops on any mismatch, checks that `adb` exists and one device is ready, then runs `adb install -r`. It uses built-in PowerShell only, needs no GitHub token or secrets, and sends no telemetry.

Available options when run with `-File`:

| Option | Effect |
| --- | --- |
| `-Version <tag>` | Install a specific release tag, for example `clopsie-v0.1.0-dev.1`, `v0.1.0-dev.1`, or `0.1.0-dev.1`. Defaults to the latest `clopsie-v*` release. |
| `-Serial <serial>` | Target one device from `adb devices` when several are connected. |
| `-ApkPath <path>` | Install a local APK instead of downloading a release. The matching `<path>.sha256` must sit next to the APK. |
| `-DryRun` | Print the release, checksum source, device, and adb command that would be used without downloading or installing. |

If you have `clopsie-v0.1.0-dev.2` or an older debug-signed preview installed, the first release-signed install fails with a signing key mismatch. Uninstall once (this deletes app data) and rerun the installer:

```powershell
adb -s <serial> uninstall org.clopsie.app
```

After that, release-signed previews share one key and update in place with `adb install -r`.

The same GitHub Release also carries `clopsie-android-<version>-release.apk`, its `.sha256`, `SHA256SUMS`, licenses, and the Windows CLI zip. See [docs/release-checklist.md](docs/release-checklist.md) for the release process.

## What is implemented

### Android app (`android/`)

Kotlin and Jetpack Compose with Compose BOM `2026.11.01` (Compose 1.13, Material 3 `1.5.0`), `MaterialExpressiveTheme`, Material You dynamic color on Android 12+, edge-to-edge layout, and adaptive bottom bar/rail navigation.

- **Record**: MediaProjection consent, foreground service with stop notification, MediaRecorder H.264 MP4 and optional AAC microphone, small/balanced/high profiles, saved to `Movies/Clopsie` through MediaStore, AREC + `interactions.json` + `capture.json` sidecars, share sheet.
- **Library**: local recording index with duration, size, resolution, audio flag, SHA-256, share, AREC preview, and delete.
- **AI providers**: bundled 332-provider / 10,353-model models.dev catalog, search, editable provider/model/endpoint/protocol/headers, Android Keystore AES-GCM key storage (memory-only fallback), OpenAI-compatible/Anthropic/Gemini adapters, explicit connection test and text/AREC-only analysis, validated catalog refresh from models.dev with rollback. Video is never uploaded.
- **Link**: framed Link v1 protocol, TLS 1.3 with pinned certificates, mDNS/NSD discovery plus manual host:port pairing, transport scoring and failover, resumable SHA-256 verified file/recording-bundle transfers, text messages, optional foreground Link service with honest best-effort reachability.
- **Settings**: system/light/dark theme, Material You dynamic color toggle, reduced motion, default quality, and license notes.

### Windows CLI (`packages/cli-foss/`)

Standalone Bun-compiled `clopsie-windows-x64.exe` built in GitHub Actions:

- `clopsie doctor`, `clopsie sources`, `clopsie record` using `@clipy/capture` and FFmpeg 6+ on `PATH`;
- `clopsie ai providers|models|configure|status|test|analyze` using `@clopsie/ai-catalog`; API keys come from `CLOPSIE_API_KEY_<PROVIDER>` / `CLOPSIE_API_KEY` or a hidden prompt and are never stored in config;
- `clopsie link status|devices|pair|listen|watch|send|pull|text` using `@clopsie/link-core` (see the Link v1 pull limitation below).

### Shared packages

- `@clopsie/ai-catalog`: bundled models.dev catalog, validation, search, provider adapters, connection test, text/AREC input guard, secret policy/redaction, validated refresh with rollback and provenance.
- `@clopsie/link-core`: Link v1 frame codec, TLS 1.3 identity/pairing/pinning, mDNS + manual discovery, ADB tunnels, resumable sync engine, transport health/failover, `LinkNode` API, and Kotlin-usable conformance fixtures.
- Upstream `@clipy/capture`, `@clipy/local-config`, `@clipy/moments`, `@clipy/transcribe`, and `desktop/` (Clipy Local Tauri source kept for attribution; not built by Clopsie CI).

## Why Jetpack Compose instead of Native Shell on Android

Jetpack Compose gives Clopsie native Material 3 Expressive components, Material You dynamic color, Android accessibility, and first-class tooling. NSH performance is not lost by choosing Compose: capture, encoding, Keystore, TLS, and file I/O are native Android APIs either way, and Compose 1.13 matches Views for scrolling jank in Google's hero benchmarks. See `docs/decisions/android-ui-framework.md` for the full comparison and the hybrid assessment.

## Link v1 limitation

Protocol version 1 uses sender-initiated offers only. Android can push recordings, files, and text to a paired PC or Android peer, and a PC can push to Android. `clopsie link pull` collects peer-initiated offers during a wait window; a true PC-initiated "send me your latest recording" request needs a future protocol message (`pull.request` or equivalent) and matching Android + CLI support. See `docs/contracts/link-v1.md`.

## Build and CI

All compilation, tests, Android APK assembly, and Windows executable builds run in GitHub Actions. Do not run heavy Gradle or Bun builds on the development laptop.

- **CI** (`ci.yml`): TypeScript build/typecheck/tests, license gate, workflow SHA-pin check, Android unit tests + lint + debug APK, Windows CLI compile + smoke test.
- **Build apps** (`build-apps.yml`): manual dispatch from `main` or `clopsie-v*` tags; signs the Android release APK with the `release` environment keystore, checks the APK is not debuggable and matches the pinned signer certificate, derives the versionCode from the tag (or from the highest `clopsie-v*` tag on untagged manual dispatch), uploads Android and Windows CLI artifacts with licenses and SHA-256; manual runs publish nothing and tag runs publish a GitHub Release.
- **Refresh models.dev catalog** (`refresh-catalog.yml`): weekly or manual validated refresh with rollback, regenerates the compact index for package + Android asset, and opens a PR only when data changes.

See `BUILD.md` for details.

## Privacy

No accounts, telemetry, advertising, or Clipy hosted-service calls. Network access is explicit: AI catalog refresh/test/analyze, Link pairing/transfer, and user-initiated provider calls. Recordings stay local unless you send them.

## Documentation

- `BUILD.md`: build, CI, and release workflow
- `FOSS.md`: fork policy and licensing
- `THIRD_PARTY_NOTICES.md`: third-party licenses and attributions
- `docs/contracts/link-v1.md`: Link protocol contract
- `docs/decisions/android-ui-framework.md`: NSH vs Jetpack Compose decision
- `AGENTS.md`: rules and ownership for agent sessions

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
