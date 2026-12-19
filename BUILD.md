# Build and release

All compilation and test execution that needs a toolchain happens in GitHub Actions. The development laptop is used for editing, git, reviewing CI logs, and `adb` device checks only.

## GitHub Actions

### CI (`ci.yml`)

Runs on pushes to `main`, pull requests, and manual dispatch:

- **typescript**: installs dependencies with the frozen lockfile, builds and tests `@clopsie/ai-catalog`, `@clopsie/link-core`, `@clopsie/cli`, and `@clipy/capture`; runs license and workflow SHA-pin checks.
- **android**: installs JDK 17 and Android SDK platform `android-37.1` with build-tools `36.0.0`, then runs Gradle unit tests (`testDebugUnitTest`), `lintDebug`, and `assembleDebug`. The debug APK is uploaded as a workflow artifact.
- **windows-cli**: builds `release/clopsie-windows-x64.exe` with Bun 1.4.5 on a Windows runner, smoke-tests `--version` and `--help`, and uploads a zip with licenses and SHA-256.

### Build apps (`build-apps.yml`)

Manual dispatch or `clopsie-v*` tag. Runs the same Android and Windows CLI builds, uploads `clopsie-android-0.1.0-debug.apk` and `clopsie-windows-x64.zip` with licenses and SHA-256 checksums, and on a tag creates a GitHub Release with checksums and source.

### Refresh models.dev catalog (`refresh-catalog.yml`)

Weekly schedule or manual dispatch. Runs `pnpm run catalog:update`, syncs `packages/ai-catalog/data/models-dev.catalog.json` to `android/app/src/main/assets/models-dev.catalog.json`, verifies artifacts, runs core tests and the license gate, and opens or updates a `chore/refresh-models-dev-catalog` pull request only when data changed.

## Android app

The project lives in `android/` and uses Kotlin 2.4.21, AGP 9.5.3 (built-in Kotlin), Gradle 9.8.2, Compose BOM `2026.11.01` (Compose 1.13, Material 3 `1.5.0`), compileSdk 37.1, targetSdk 36, minSdk 26, and JDK 17.

CI installs:

- Android SDK platform `android-37.1`
- Android build-tools `36.0.0`
- platform-tools

The APK built by CI is debug-signed for testing. Release signing requires a keystore stored in GitHub Actions secrets; no keystore belongs in this repository. Android permissions declared: `INTERNET`, `ACCESS_NETWORK_STATE`, `RECORD_AUDIO`, `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PROJECTION`, `FOREGROUND_SERVICE_DATA_SYNC`.

## Windows CLI

The CLI source is in `packages/cli-foss/` and depends on `@clipy/capture`, `@clopsie/ai-catalog`, and `@clopsie/link-core`. CI compiles it on a Windows runner:

```powershell
pnpm install --frozen-lockfile
pnpm --filter "@clopsie/cli..." build
bun build packages/cli-foss/src/cli.ts --compile --target=bun-windows-x64 --outfile release/clopsie-windows-x64.exe
```

`scripts/build-windows-cli.sh` is the cross-build helper for Linux and macOS and writes the same `release/clopsie-windows-x64.exe` name.

On Windows 11, FFmpeg 6 or newer must be on `PATH` for recording (`winget install Gyan.FFmpeg`). Clopsie does not bundle FFmpeg. AI and Link commands do not need FFmpeg.

For phone-to-PC Link transfers, Windows must allow inbound TCP 47923 to the `clopsie` executable on a Private network. If PC-to-phone works but phone-to-PC does not, run `clopsie link devices --explain`: it detects an inbound Block rule or a Public Wi-Fi profile and prints the exact fix commands. The short version:

```powershell
# Run in an elevated PowerShell if a Block rule exists
Remove-NetFirewallRule -DisplayName "Bun"   # only the rule for the clopsie executable
New-NetFirewallRule -DisplayName "Clopsie Link" -Direction Inbound -Program "<path>\clopsie-windows-x64.exe" -Protocol TCP -LocalPort 47923 -Action Allow -Profile Private
Set-NetConnectionProfile -InterfaceAlias "<Wi-Fi adapter>" -NetworkCategory Private
```

## TypeScript packages

```sh
pnpm install --frozen-lockfile
pnpm run build:core
pnpm run typecheck:core
pnpm run test:core
pnpm run test:workflows
pnpm run licenses
```

Catalog helpers:

```sh
pnpm run catalog:update   # explicit network refresh from models.dev
pnpm run catalog:verify
pnpm run catalog:test
```

## Release checklist

1. CI is green on `main`.
2. Dispatch `Build apps` and download the Android and Windows CLI artifacts.
3. Verify SHA-256 sums against `SHA256SUMS` in the GitHub Release (and the per-artifact `.sha256` files in the workflow artifacts).
4. Test the Windows executable on Windows 11 (`--version`, `--help`, `doctor`, `sources`, short recording, `ai` catalog commands, `link` commands) and install the APK on a physical Android device.
5. Tag `clopsie-vX.Y.Z` and let `Build apps` publish the release with licenses and source.

## Verification status

- CI green across TypeScript, Android, and Windows CLI jobs.
- Android debug APK installed and launched on a physical Samsung SM-A035F (Android 13): Material 3 Expressive/Material You UI, catalog loading (332 providers), screen recording with media projection + mic, stop/save, Library listing, and Link foreground service were exercised.
- Android Link-to-PC pairing/transfer and Windows hardware CLI recording still require end-to-end verification on the target hosts.
