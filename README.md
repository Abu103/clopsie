# Clopsie

Clopsie is a local-first, account-free screen recorder for Android and Windows 11, with optional AI provider integration and direct phone-to-PC Link over ADB or the local network.

Clopsie is a fork of [Clipy Local](https://github.com/clipy-recorder/clipy), licensed under Apache-2.0. Fork-specific work is also Apache-2.0. See `NOTICE` and `THIRD_PARTY_NOTICES.md`.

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
- **Build apps** (`build-apps.yml`): manual workflow and `clopsie-v*` tags; uploads Android APK and Windows CLI zip with licenses and SHA-256; tag runs publish a GitHub Release.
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
