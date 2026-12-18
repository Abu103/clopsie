# Clopsie agent guide

These rules apply to every session and child session working in this repository.

## Non-negotiables

- **No local heavy builds on this laptop.** Gradle, Android APK assembly, Bun executable compilation, and full test suites run in GitHub Actions. Locally do editing, git, reading, and `adb` device checks only. Light `pnpm install --lockfile-only` or `git diff` is fine.
- **Android UI is Jetpack Compose with Material 3 Expressive + Material You.** Do not reintroduce NSH or Java/XML UI shells on Android.
- **License:** Apache-2.0 for all original Clopsie code. Do not add AGPL/GPL code to the app. Update `THIRD_PARTY_NOTICES.md` for new dependencies.
- **Brand:** product name is Clopsie, application ID `org.clopsie.app`, CLI binary `clopsie`. Do not use Clipy logos or imply upstream endorsement.
- **Secrets:** never commit API keys, keystores, or pairing private keys. API keys stay in Android Keystore or memory/env on hosts without a protected store.
- **Network:** no telemetry, ads, or Clipy hosted-service calls. Network access only on explicit user action (AI refresh/test/analyze, Link pairing/transfer).
- **CI-only verification:** all workflows must pin every action to a full 40-character SHA with a `# vX.Y.Z` comment. `node scripts/workflow-pins.test.mjs` must pass.

## Ownership boundaries for parallel sessions

- Parent coordinator owns root config, license files, `.github/**`, `docs/contracts/**`, lockfiles, integration, tags, and releases.
- Android session owns `android/**`.
- AI catalog session owns `packages/ai-catalog/**`.
- Link core session owns `packages/link-core/**`.
- Windows CLI session owns `packages/cli-foss/**` and `scripts/build-windows-cli.sh`.
- Never edit another session's paths. Request shared-contract changes through the parent.

## Android skills

- The official `android/skills` guidance selected for this project is vendored under `.opencode/skills/` (`adaptive`, `agp-9-upgrade`, `android-cli`, `edge-to-edge`, `navigation-3`, `r8-analyzer`, `styles`, `testing-setup`). Read the relevant `SKILL.md` before Android changes.
- The `android-skills` MCP server is also registered in the user's OpenCode config. If it is not yet visible in a session, use the vendored skills until OpenCode is restarted.

## Shared contracts

- Link protocol: `docs/contracts/link-v1.md` (version 1).
- Catalog data: `packages/ai-catalog/data/models-dev.catalog.json` (332 providers, 10,353 offerings). `android/app/src/main/assets/models-dev.catalog.json` is the same compact index for the app.

## Toolchain baseline

- Android: Kotlin 2.4.21, AGP 9.5.x, Gradle 9.8.x, Compose BOM 2026.11.01 (Compose 1.13, Material 3 1.5.0), compileSdk 37.1, targetSdk 36, minSdk 26, JDK 17. AGP 9 has built-in Kotlin: apply `org.jetbrains.kotlin.plugin.compose`, not `org.jetbrains.kotlin.android`.
- TypeScript: Node 22/24, pnpm 10.18, TypeScript 5.9, Vitest 4.
- Windows CLI: Bun 1.4.5, FFmpeg 6+ as an external runtime dependency.

## Reporting

Report exact files changed, commands run, CI run links or failure logs, and any blocker. Do not claim a build or device test passed unless CI or a device produced evidence.
