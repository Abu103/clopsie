# Release checklist

This checklist walks one Clopsie release from a green `main` to a published GitHub Release, and describes how to roll back. It is the process companion to [`BUILD.md`](../BUILD.md), which documents how the builds work.

Current release line: `0.1.0` (Android `versionName` and Windows CLI `VERSION`). Tag pattern: `clopsie-vX.Y.Z`. Developer previews use a suffix tag such as `clopsie-v0.1.0-dev.1` (see step 8).

## At a glance

| Stage | Gate | Proof to keep |
| --- | --- | --- |
| 1. Readiness gate | `node scripts/release-readiness.mjs` exits 0 | Saved command output and `release/sbom.cdx.json` SHA-256 |
| 2. CI | All three jobs green on the release commit | CI run URL |
| 3. Build apps | `Build apps` run succeeds and uploads both artifacts | Run URL and artifact names |
| 4. Checksums | Downloaded files match their `.sha256` files | Hash comparison output |
| 5. Windows CLI | Smoke commands pass on Windows 11 with FFmpeg 6+ | Command output and one short recording |
| 6. Android A03 | Both capture backends, interactions, Link, AI catalog, About pass | Redacted notes per check |
| 7. Signing | Release APK signed in environment `release` and pinned certificate check passes | Pinned certificate and Build apps run |
| 8. Tag and release | Tag pushed, release assets match the checklist | Release URL |
| 9. Rollback | Only if a release is bad | Incident note and replacement tag |

## 1. Preconditions

- [ ] You are on a clean checkout of `main` at the commit to release (`git status` clean, `git log -1` recorded).
- [ ] `main` CI is green: `typescript`, `android`, and `windows-cli` jobs.
- [ ] No open `TODO`, `FIXME`, or release-blocking issue in the paths being shipped.
- [ ] Node 22 or newer is available locally (`node --version`) for the readiness gate.
- [ ] A physical Samsung A03 (SM-A035F, Android 13) is reachable over ADB for device checks. The Vivo V2437 is not a release test device.
- [ ] Windows 11 host with FFmpeg 6 or newer on `PATH` (`winget install Gyan.FFmpeg`) for the CLI smoke test.

## 2. Run the readiness gate

```sh
node scripts/release-readiness.mjs
```

Expected: `release readiness: PASS` and exit code 0. The script has no dependencies, so it runs before `pnpm install`.

What it checks:

1. `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `FOSS.md`, `LICENSES/Apache-2.0.txt`, `docs/contracts/link-v1.md`, `BUILD.md`, and the Android About screen data exist and are non-empty.
2. Every direct npm dependency, Gradle library, and Gradle plugin is covered by `THIRD_PARTY_NOTICES.md` or an explicit allowlist. Uncovered runtime dependencies fail; uncovered test-only or optional tooling prints a warning.
3. Tracked files contain no keystores (`*.jks`, `*.keystore`, `*.p12`, `*.pfx`), private keys, env files, or API key patterns. Redaction test fixtures are skipped for content patterns; key material paths are still enforced everywhere.
4. Every workflow `uses:` action is pinned to a 40-character commit SHA with a `# vX` comment, and `ci.yml` and `build-apps.yml` still run the gates and release steps.
5. A deterministic CycloneDX 1.5 SBOM is written to `release/sbom.cdx.json` (sorted components, no timestamps). The folder is gitignored; attach the SBOM to the release, do not commit it.
6. Artifact names in `build-apps.yml` appear in `BUILD.md`, checksum steps exist, and Android, CLI, and CI versions agree.

Record:

- Readiness output: `________________`
- SBOM SHA-256 (from the script output): `________________`
- Accepted warnings (if any) and why: `________________`

A warning does not block a release, but every warning is either fixed before tagging or listed in the release record.

## 3. Build the apps

```sh
gh workflow run build-apps.yml --repo Abu103/clopsie --ref main
gh run list --repo Abu103/clopsie --workflow build-apps.yml --limit 1
gh run watch <run-id> --repo Abu103/clopsie
```

Download both artifacts into one folder:

```sh
gh run download <run-id> --repo Abu103/clopsie -n clopsie-android-release -D artifacts/android
gh run download <run-id> --repo Abu103/clopsie -n clopsie-windows-cli -D artifacts/windows-cli
```

| Artifact | Expected contents |
| --- | --- |
| `clopsie-android-release` | `clopsie-android-0.1.0-release.apk`, `clopsie-android-0.1.0-release.apk.sha256`, `setup-dev.ps1`, `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md` |
| `clopsie-windows-cli` | `clopsie-windows-x64.zip`, `clopsie-windows-x64.zip.sha256` |
| Inside the CLI zip | `clopsie-windows-x64.exe`, `clopsie-windows-x64.exe.sha256`, `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `README.md` |

- [ ] All expected files are present and non-empty.
- [ ] The APK file name carries version `0.1.0`, matching `versionName` in `android/app/build.gradle.kts`.

## 4. Verify SHA-256 checksums

Windows PowerShell:

```powershell
Get-FileHash .\artifacts\android\clopsie-android-0.1.0-release.apk -Algorithm SHA256
Get-Content .\artifacts\android\clopsie-android-0.1.0-release.apk.sha256

Get-FileHash .\artifacts\windows-cli\clopsie-windows-x64.zip -Algorithm SHA256
Get-Content .\artifacts\windows-cli\clopsie-windows-x64.zip.sha256

# After extracting the zip
Get-FileHash .\clopsie-windows-x64\clopsie-windows-x64.exe -Algorithm SHA256
Get-Content .\clopsie-windows-x64\clopsie-windows-x64.exe.sha256
```

Linux or macOS:

```sh
sha256sum -c clopsie-android-0.1.0-release.apk.sha256
sha256sum -c clopsie-windows-x64.zip.sha256
```

- [ ] Each computed hash equals the value in its `.sha256` file (case-insensitive hex).
- [ ] Repeat the check on the files attached to the GitHub Release after publishing; the release adds `SHA256SUMS` for the `.apk`, `.zip`, and `setup-dev.ps1`.

## 5. Windows CLI smoke test

Unzip `clopsie-windows-x64.zip` on Windows 11 and run from that folder:

```powershell
.\clopsie-windows-x64.exe --version          # prints 0.1.0
.\clopsie-windows-x64.exe --help             # lists doctor, sources, record, ai, link
.\clopsie-windows-x64.exe doctor             # FFmpeg 6+ found, app data folder writable
.\clopsie-windows-x64.exe sources            # lists at least display:0
.\clopsie-windows-x64.exe record --max 5 --out "$env:TEMP\clopsie-smoke" --json
.\clopsie-windows-x64.exe ai providers --search openai --json
.\clopsie-windows-x64.exe ai status --json
.\clopsie-windows-x64.exe link status --json
```

Pass criteria:

- [ ] `--version` prints `0.1.0`; `--help` lists `clopsie record`, `ai`, and `link`.
- [ ] `doctor` reports FFmpeg as available; if FFmpeg is missing, recording is expected to fail and installation is a prerequisite.
- [ ] `sources` lists a display source and the command exits 0.
- [ ] The 5 second recording exits 0, writes `recording.mp4` and `capture.json`, and the video plays back.
- [ ] `ai providers --search openai --json` returns the `openai` provider from the bundled catalog with no network access and no API key configured.
- [ ] `ai status --json` exits 0 and shows no configured key (or the key you configured); no request is sent.
- [ ] `link status --json` exits 0, reports the service state and port `47923`.
- [ ] The extracted folder contains `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`.

If phone-to-PC Link fails later, run `clopsie link devices --explain` and apply the firewall or network profile fix in [`BUILD.md`](../BUILD.md#windows-cli).

## 6. Android install and device checks (Samsung A03)

Use the A03 (SM-A035F, Android 13) over ADB. Redact personal data in any screenshot. Uninstall test clones when done.

```sh
adb -s <serial> install -r artifacts/android/clopsie-android-0.1.0-release.apk
adb -s <serial> shell am start -n org.clopsie.app/.MainActivity
```

### 6.1 Standard capture backend (MediaProjection)

- [ ] First launch shows the Material 3 Expressive / Material You UI and the bundled catalog without network access.
- [ ] Start a recording with the standard backend and microphone, wait about 5 seconds, stop and save.
- [ ] The recording appears in Library and plays back with audio.
- [ ] `capture.json` in the item details records `audio=true` and the chosen profile.

### 6.2 Privileged capture backend (Shizuku or root)

- [ ] Settings or Record shows the privileged backend status: Shizuku ready, or root ready (`su -c id` returns `uid=0`).
- [ ] Select the privileged backend and record about 5 seconds; the file is saved and plays back.
- [ ] The item notes that privileged capture is silent (no microphone track) and lists the AREC sidecar.
- [ ] If the device split the capture into segments, `recording-part-N.mp4` files are listed in `capture.json` and the item.
- [ ] Without Shizuku or root, the app falls back or explains why the backend is unavailable instead of crashing.

### 6.3 Interaction capture

- [ ] Enable Interaction capture, record while tapping, long-pressing, and scrolling.
- [ ] The saved item shows the interaction timeline with tap, long-press, swipe, and scroll entries.
- [ ] Accessibility text changes are stored as `[redacted]`; clipboard contents and passwords are never read.

### 6.4 Link pairing and transfers (both directions)

- [ ] Turn the Link service on in Android and pair with Windows using `clopsie link pair`; compare the SAS shown on both screens and confirm the certificate pin message.
- [ ] Phone to PC text: send text from Android; Windows receives it with `clopsie link listen` or `clopsie link watch --once`.
- [ ] Phone to PC file: share or send a file and a recording bundle from Android; Windows receives the files intact.
- [ ] PC to phone text: `clopsie link text "release smoke test" --to <device>`; Android shows the message in Link.
- [ ] PC to phone file: `clopsie link send <file> --to <device>`; Android receives it and the size matches.
- [ ] Unpaired devices cannot connect; turning the Link service off closes the listener.

### 6.5 AI catalog and About

- [ ] AI providers screen searches and opens providers from the bundled catalog offline (expect the full models.dev index, 332 providers).
- [ ] Test connection and Analyze run only after an explicit tap and require a configured key.
- [ ] Settings > About and notices lists: Apache-2.0 for Clopsie code, models.dev catalog (MIT), Shizuku API and provider 13.1.5 (MIT), AndroidX / Compose / Material / Kotlin / kotlinx (Apache-2.0), FFmpeg not bundled, and application id `org.clopsie.app`.
- [ ] Uninstall any test clone (`adb -s <serial> uninstall <clone-package>`).

## 7. Signing verification

`Build apps` signs every Android release with the keystore in the GitHub `release` environment and fails if the APK is debuggable, its versionCode differs from the tag-derived value, or its signer does not match `android/release-signing/certificate-sha256.txt`. Verify before tagging:

- [ ] The `release` environment has `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` set. Never commit a keystore or password; the readiness gate fails if `*.jks` or `*.keystore` is tracked.
- [ ] `android/release-signing/certificate-sha256.txt` contains the 64-character lowercase certificate SHA-256, not a placeholder.
- [ ] The signing job's verify step passed; locally confirm with `apksigner verify --print-certs clopsie-android-0.1.0-release.apk`.
- [ ] The workflow decoded the keystore to a temporary path and its `if: always()` cleanup step removed it.
- [ ] An upgrade over an installed build must keep the same application id (`org.clopsie.app`) and signer. `clopsie-v0.1.0-dev.2` and earlier previews were debug-signed, so the first release-signed install needs a one-time uninstall (`adb uninstall org.clopsie.app`, which deletes app data).
- [ ] The installer `setup-dev.ps1` explains the one-time dev.2 uninstall and is staged with the Android artifact and attached to the release, and the README "Developer preview (sideload)" commands point at the published tag and the `main` raw script path.

Signing verification notes: `________________`

## 8. Tag and release

Only after steps 2 through 7 pass on the exact commit to ship:

```sh
git tag -a clopsie-v0.1.0 -m "Clopsie 0.1.0"
git push origin clopsie-v0.1.0
```

The `Build apps` workflow runs on the tag and its `release` job publishes the GitHub Release. The release job only runs for a tag push, checks out the tagged ref, and verifies the downloaded artifacts, versions, `setup-dev.ps1`, and `SHA256SUMS` against that commit before publishing; if the release already exists it fails instead of overwriting assets. Then verify:

- [ ] Release assets include `clopsie-android-0.1.0-release.apk`, `clopsie-windows-x64.zip`, both `.sha256` files, `setup-dev.ps1`, `SHA256SUMS`, `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`, plus GitHub source archives.
- [ ] `release/sbom.cdx.json` is attached to the release (or uploaded as a workflow artifact) and its SHA-256 matches the readiness output; the release job downloads it from the Windows CLI artifact and verifies its version against the tag. The release job never overwrites an existing release, so a missing SBOM means fixing the workflow and cutting a new tag.
- [ ] Download the release assets again and re-run the checksum check from step 4 against the release copies.
- [ ] Release notes use the generated notes, contain no AI-assistance disclosure line, and state the signing decision from step 7.
- [ ] Announce the version with the release URL and checksum note.

### Developer preview tag (`clopsie-v0.1.0-dev.N`)

Use this flow for the first sideload previews before any production release. Tag `clopsie-v0.1.0-dev.N` (for example `clopsie-v0.1.0-dev.1`):

```sh
git tag -a clopsie-v0.1.0-dev.1 -m "Clopsie 0.1.0 dev preview 1"
git push origin clopsie-v0.1.0-dev.1
```

The `Build apps` workflow matches `clopsie-v*`, so the dev tag builds both apps and publishes a GitHub Release marked as a prerelease with `clopsie-android-0.1.0-release.apk`, its `.sha256`, `setup-dev.ps1`, `clopsie-windows-x64.zip`, `SHA256SUMS`, and the license files. The release job only runs on the tag push, verifies every asset and `SHA256SUMS` against the tagged commit from that same run, and fails if the release already exists so published assets are never overwritten. Before announcing the preview:

- [ ] `powershell -ExecutionPolicy Bypass -File scripts/setup-dev.ps1 -Version clopsie-v0.1.0-dev.1 -DryRun` resolves the tag and lists the APK, checksum asset, and target device without installing; the one-liner `irm https://raw.githubusercontent.com/Abu103/clopsie/main/scripts/setup-dev.ps1 | iex` works once the tagged commit is on `main`.
- [ ] Release notes state that this is a release-signed developer preview, not production, not on the Play Store, with no auto-update and possible data loss, and point to the README "Developer preview (sideload)" section. The generated notes include the Agent Bridge misuse disclaimer, state that dev.2 users must uninstall `org.clopsie.app` first, and state that dev.2 assets were replaced after its build.
- [ ] The release carries no keystore or secret, and `SHA256SUMS` covers the APK, CLI zip, and `setup-dev.ps1` with LF line endings.
- [ ] A test device installs, launches, and records with the published APK. If a previous preview is installed and the signer changed, uninstall `org.clopsie.app` first.
- [ ] Dev tags are never reused or moved; cut `clopsie-v0.1.0-dev.2` (or higher) for the next preview. The release job refuses to overwrite an existing release.

## 9. Rollback

Use this when a published release is broken, unsigned unexpectedly, fails install, or has a security or privacy problem.

1. **Stop the rollout.** If the release is a draft or pre-release, mark it as such; otherwise delete the release and keep the tag for the audit trail until a fix ships.
2. **Record the incident.** Note the tag, commit SHA, symptoms, affected artifacts, and the device or host that showed the problem.
3. **Choose the fix path.**
   - Workflow or packaging mistake (wrong asset, missing notice, bad checksum file): fix on `main` via PR, let CI pass, then cut a new tag (next dev or patch) and let its run publish. The release job refuses to overwrite an existing release; deleting a published release first needs owner approval. Never move or force-push a tag that has been published.
   - App bug or regression: revert or fix on `main` via PR, confirm the readiness gate and CI are green, then tag the next patch version (`clopsie-v0.1.1`). Never move or force-push a tag that has been published.
4. **Remove or replace published artifacts.** Deleting a release is destructive and needs owner approval:
   ```sh
   gh release delete clopsie-v0.1.0 --repo Abu103/clopsie --yes --cleanup-tag
   ```
   To remove only a tag that was pushed before a release was created:
   ```sh
   git push origin :refs/tags/clopsie-v0.1.0
   ```
5. **Communicate.** Update the release notes or open a new release note stating what was wrong, which artifact to discard, and which version replaces it.
6. **Security issues.** If a key, token, or pairing secret may have leaked, rotate it first, then follow [`SECURITY.md`](../SECURITY.md). Never paste secrets into an issue or release note.

## 10. Release record

Fill in one record per release and paste it into the release tracking issue.

| Field | Value |
| --- | --- |
| Version and tag | `clopsie-v____` |
| Commit SHA | |
| Date and time (IST) | |
| Operator | |
| CI run URL | |
| Build apps run URL | |
| Readiness output | PASS / FAIL and warnings accepted |
| SBOM SHA-256 | |
| Signing decision | release-signed, pinned certificate verified |
| Windows CLI host and FFmpeg version | |
| Android device (A03 serial, Android version) | |
| Checksum verification | pass / fail |
| Known issues or follow-ups | |
| Rollback needed | no / yes, see incident note |
