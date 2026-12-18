# Build and release

All compilation and test execution that needs a toolchain happens in GitHub Actions. The development laptop is used for editing, git, reviewing CI logs, and `adb` device checks only.

## GitHub Actions

### CI (`ci.yml`)

Runs on pushes and pull requests:

- **typescript**: installs pnpm dependencies with the frozen lockfile, builds and tests `@clopsie/ai-catalog`, `@clopsie/link-core`, `@clopsie/cli`, and its capture dependency; runs license and workflow SHA-pin checks.
- **android**: installs JDK 17 and Android SDK platform `android-37.1` with build-tools `36.0.0`, then runs Gradle unit tests, lint, and `assembleDebug` for the Compose app. The debug APK is uploaded as a workflow artifact.
- **windows-cli**: builds `release/clopsie-windows-x64.exe` with Bun 1.4.5 on a Windows runner, smoke-tests `--version` and `--help`, and uploads a zip with licenses and SHA-256.

### Build apps (`build-apps.yml`)

Manual dispatch or `clopsie-v*` tag. Runs the same Android and Windows CLI builds, keeps the artifact bundles, and on a tag creates a GitHub Release with checksums and source.

## Android app

The project lives in `android/` and uses Kotlin, Jetpack Compose BOM `2026.11.01` (Compose 1.13, Material 3 `1.5.0`), AGP 9.5.x, Gradle 9.8.x, and compile SDK 37.1.

The Android build is fully defined in Gradle within the repository. CI requires:

- JDK 17
- Android SDK platform `android-37.1`
- Android build-tools `36.0.0`
- Gradle 9.8.2 (provided by `gradle/actions/setup-gradle` in CI)

The APK built by CI is debug-signed. A release-signed APK will require a keystore supplied through GitHub Actions secrets; no keystore belongs in this repository.

## Windows CLI

The CLI source is in `packages/cli-foss/` and depends on `@clipy/capture`. The compiled executable embeds Bun and is built on a Windows runner:

```powershell
pnpm install --frozen-lockfile
pnpm --filter @clopsie/cli... build
bun build packages/cli-foss/src/cli.ts --compile --target=bun-windows-x64 --outfile release/clopsie-windows-x64.exe
```

`scripts/build-windows-cli.sh` is the cross-build helper for Linux and macOS and writes the same `release/clopsie-windows-x64.exe` name.

On Windows 11, FFmpeg 6 or newer must be on `PATH` (`winget install Gyan.FFmpeg`). Clopsie does not bundle FFmpeg.

## TypeScript packages

```sh
pnpm install --frozen-lockfile
pnpm run build:core
pnpm run test:core
pnpm run test:workflows
pnpm run licenses
```

## Release checklist

1. CI is green on `main`.
2. Dispatch `Build apps` and download the Android and Windows CLI artifacts.
3. Verify SHA-256 sums.
4. Test the Windows executable on Windows 11 (`doctor`, `sources`, short recording) and install the APK on a physical Android device.
5. Tag `clopsie-vX.Y.Z` and let `Build apps` publish the release with licenses and source.
