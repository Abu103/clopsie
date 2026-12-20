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
- The `android-skills` MCP server is registered and connected. Use its `list_skills`, `search_skills`, and `get_skill` tools for Android questions instead of guessing; the vendored `SKILL.md` files are the fallback when a session lacks the MCP tools.

## Device access

- Default phone: Samsung A03 (`android:192.168.1.2:5555`), pinned as `PHONEDRIVER_DEVICE` in the phonedriver MCP config. Use phonedriver for phone interaction, never raw adb; if raw adb is unavoidable, pass `-s <serial>`.
- Vivo V2437 (`android:192.168.1.4:5555`): allowed only on the hidden display, never on main. It is a personal phone.
- Main display is allowed only on the A03, and only when the hidden display cannot do the action (for example `press lock`, `press notifications`, a lane refusing orientation presses, or an app that refuses virtual displays).
- The phonedriver MCP is already set to the A03, so go straight to `launch` and actions. Call `phonedriver devices` only when you need the device list, a lease or lane check, or to switch device (for example `use: "android:192.168.1.4:5555"` for hidden-only Vivo work, then switch back to the A03). If another session holds the lease, use a lane (`+a`, `+b`) or wait instead of fighting for it.
- Display modes: hidden needs Android 13+, the phone unlocked, and a few seconds to reconnect when switching. Hidden keeps the user's screen free but cannot do everything; switch back to hidden as soon as the main-only action is done.
- Personal data: read-only outside the proof, never message anyone, uninstall test clones when done, redact screenshots.

## Session start protocol

Orient from the current repository before editing, never from an earlier conversation:
1. Read `AGENTS.md` and the issue you own.
2. `git fetch origin`, rebase or check out from `origin/main`, then read `git log --oneline -20`, `git status`, and `git diff --stat origin/main...HEAD`.
3. Scan the paths you own for `TODO`, `FIXME`, and `XXX`, and read the project knowledge todos and open issues that bear on the task.
4. In your first message, state what is already done, what is pending, and your plan. Do not redo merged work and do not assume a file is unchanged.

## Skills and quality gates

Every session, at every stage, loads and applies these skills:

- `$ui-ux-pro-max`: for any UI/UX decision, search the matching domain (and `--stack jetpack-compose` for Android) before designing or reviewing a screen or component.
- `$design-taste-frontend`: the taste bar for anything visual. For Android or CLI work apply its principles (hierarchy, one system, real content, no slop, accessibility); do not run its web gate or Chrome tooling outside web work.
- `$ponytail-audit`: audit your own diff before each commit like the senior who inherits it: bugs, security, data loss, behavior at expected load, missing tests, speed, and lean code. Fix each finding or explicitly waive it with a reason in your report.

Skills live in `C:\Users\mudas\.config\opencode\skills` and the project `.opencode/skills`. Invoke the `skill` tool by skill ID when the session has it; read the relevant `SKILL.md` directly only when the skill tool is unavailable.

Every session also runs a security pass over its change: dependency advisories/CVEs, TLS and pairing, secret handling and redaction, path traversal, permissions, and untrusted input. Report findings, and never leave a known CVE unreported.

## Child session dispatch standard

Use OpenChamber child sessions (`session.create` with `ownWork: true`) for delegated work, and pick an ECC agent instead of the generic `build` agent:

- `tdd-guide` for implementation and bug fixes, tests first.
- `planner`, `architect`, or `code-architect` for design and decomposition.
- `kotlin-reviewer`, `typescript-reviewer`, `code-reviewer`, `security-reviewer`, or `pr-test-analyzer` for review.
- `build-error-resolver`, `kotlin-build-resolver`, or the matching language build resolver for CI-red fixes.
- `docs-lookup` for library/API research and `refactor-cleaner` for dead-code cleanup.

Every child prompt must explicitly tell the agent to:

1. Call the `skill` tool for the named ECC skills before editing (for example `skill("kotlin-patterns")`, `skill("tdd-workflow")`, `skill("security-review")`, `skill("verification-loop")`). Do not substitute reading `SKILL.md` with shell unless the skill tool is unavailable.
2. Use the named MCP server tools for the task: `android-skills` (`list_skills`, `search_skills`, `get_skill`) and the vendored `.opencode/skills` for Android; `context7` for current library and API docs; `github` for issue, CI, and PR state; `phonedriver` or `adb-kit` for device work; `openchamber` tools for coordination.
3. Honor the ECC plugin hooks (`ecc-hooks`) and the ECC gates (TDD, security review, verification before completion, `$ponytail-audit`), and not disable them.
4. Report which skills and MCP tools it actually used, alongside files, tests, and CI evidence.

Do not launch children on the generic `build` agent for ECC work, and do not accept a report that only says it "applied" skills without invoking them.

## Shared contracts

- Link protocol: `docs/contracts/link-v1.md` (version 1).
- Catalog data: `packages/ai-catalog/data/models-dev.catalog.json` (332 providers, 10,353 offerings). `android/app/src/main/assets/models-dev.catalog.json` is the same compact index for the app.

## Toolchain baseline

- Android: Kotlin 2.5.0, AGP 9.5.3, Gradle 9.9.4, Compose BOM 2026.12.00 (Material 3 1.5.0), compileSdk 37.1, targetSdk 36, minSdk 26, JDK 17. AGP 9 has built-in Kotlin: apply `org.jetbrains.kotlin.plugin.compose`, not `org.jetbrains.kotlin.android`.
- TypeScript: Node 22/24, pnpm 10.18, TypeScript 5.9, Vitest 4.
- Windows CLI: Bun 1.4.5, FFmpeg 6+ as an external runtime dependency.

## Reporting

Report exact files changed, commands run, CI run links or failure logs, and any blocker. Do not claim a build or device test passed unless CI or a device produced evidence.
