# Clopsie CLI

A local-first screen recorder with optional AI provider commands and direct phone-to-PC Link, built on this repository's Apache-2.0 packages. The Clopsie CLI code is Apache-2.0.

It currently provides:

- `clopsie doctor`: verify FFmpeg and capture support;
- `clopsie sources`: list displays and windows the capture backend can see;
- `clopsie record`: capture a display and optional microphone;
- `clopsie ai`: browse the bundled models.dev catalog, configure a provider/model, test connections, and analyze visible text or AREC JSON metadata through `@clopsie/ai-catalog` adapters;
- `clopsie link`: validate arguments for `status`, `devices`, `pair`, `listen`, `watch`, `send`, `pull`, and `text` with `--transport auto|adb|lan`;
- `clopsie bridge`: express setup and health checks for one ADB device (`setup`, `status`);
- local `recording.mp4`, `recording.arec`, `capture.json`, and `interactions.json` output;
- no login, telemetry, advertising, paywall, upload, or Clipy server request.

## Build and run

All builds run in GitHub Actions. Locally you may use the built executable from CI artifacts.

```powershell
winget install Gyan.FFmpeg
.\clopsie-windows-x64.exe doctor
.\clopsie-windows-x64.exe sources
.\clopsie-windows-x64.exe record --mic --max 30
```

FFmpeg 6 or newer must be on `PATH`. Clopsie does not bundle FFmpeg.

## Command surface

```text
clopsie doctor [--json]
clopsie sources [--json]
clopsie record [--out <folder>] [--source <id>] [--max <seconds>] [--fps <n>] [--mic] [--mic-device <name>] [--no-cursor] [--json]

clopsie ai providers [--search <q>] [--json]
clopsie ai models <provider> [--search <q>] [--json]
clopsie ai configure <provider> --model <id> [--endpoint <url>] [--protocol <p>] [--header name=value]
clopsie ai status [--json]
clopsie ai test [--json]
clopsie ai analyze <file.arec|text.txt> [--json]

clopsie link status [--json] [--state-dir <dir>] [--reverse-port 47925]
clopsie link devices [--json] [--explain] [--manual <host[:port]>]... [--no-mdns] [--no-adb] [--timeout-ms <ms>] [--reverse-port 47925]
clopsie link pair [--port 47923] [--code-length <4-12>] [--ttl-ms <ms>] [--timeout-ms <ms>] [--sas [<digits>]] [--reverse-port 47925]
clopsie link pair --host <host> [--port 47923] --code <code> [--fingerprint <sha256>] [--sas [<digits>]]
clopsie link pair --serial <adb-serial> --code <code> [--fingerprint <sha256>] [--sas [<digits>]]
clopsie link listen [--port 47923] [--out <dir>] [--timeout-ms <ms>] [--reverse-port 47925]
clopsie link watch [--adb] [--interval-ms <ms>] [--timeout-ms <ms>] [--once] [--out <dir>] [--reverse-port 47925]
clopsie link send <path> --to <device> [--transport auto|adb|lan] [--bundle]
clopsie link pull --to <device> [--latest|--all] [--transport auto|adb|lan] [--timeout-ms <ms>] [--out <dir>]
clopsie link text <message> --to <device> [--transport auto|adb|lan]

clopsie bridge setup --serial <adb-serial> --apk <path> [--pair-code <code>] [--dry-run] [--json]
clopsie bridge setup --serial <adb-serial> --skip-install [options]
clopsie bridge status --serial <adb-serial> [--json]
```

`clopsie --help`, `clopsie ai --help`, `clopsie link --help`, `clopsie bridge --help`, `--version`, and group-level help are supported. Unknown commands and options fail with a non-zero exit code.

## AI commands and keys

`ai providers` and `ai models` read the bundled models.dev catalog from `@clopsie/ai-catalog` and support case-insensitive search and `--json` output.

`ai configure` validates the provider and model against the catalog, resolves the protocol (`openai-chat-completions`, `anthropic-messages`, or `google-gemini-generate-content`) from `--protocol` or `inferProviderProtocol`, resolves the endpoint from `--endpoint`, the catalog provider API URL, or the protocol default, and validates optional safe extra headers through the catalog's `validateProviderConfig`. Endpoints must use `https`, except plain `http` on loopback hosts (`localhost`, `127.0.0.1`, or `::1`). Short aliases such as `anthropic`, `gemini`, and `openai-compatible` are accepted and stored canonically. The selection is written to:

- `%APPDATA%\Clopsie\config.json` on Windows;
- `~/.config/clopsie/config.json` on other platforms;
- `CLOPSIE_CONFIG_DIR` overrides the config directory.

API keys are read only from `CLOPSIE_API_KEY_<PROVIDER>` (for example `CLOPSIE_API_KEY_OPENAI`), then `CLOPSIE_API_KEY`, or from a hidden interactive prompt. Keys stay in memory only and are never written to config, logs, or errors. Credential-like headers such as `Authorization` or `X-Api-Key` are rejected in config. `ai status` reports only whether a key is available and which environment variable supplies it, with sensitive header values redacted.

`ai test` calls `testProviderConnection` and `ai analyze` calls `analyzeInput` from `@clopsie/ai-catalog`, mapping the stored CLI config into a validated `ProviderConfig` plus a memory-only `MemorySecretProvider`. `.txt` files are sent as visible text. `.arec` files must contain AREC JSON metadata and are sent as `arec-metadata`; non-JSON AREC, binary content, video paths, and `.mp4` files are rejected before any provider call. Network requests happen only on explicit `ai test`/`ai analyze`; tests inject a fake fetch so no network is used and no video is ever uploaded.

## Link commands

`clopsie link` uses the real `LinkNode` API from `@clopsie/link-core` (`createLinkNode`) and keeps `--transport auto|adb|lan`. The CLI default creates the node with mDNS discovery enabled (`MdnsDiscovery`) and no telemetry or hosted service. A stable device identity is stored in `device.json` under the Link state dir (default `CLOPSIE_LINK_STATE_DIR` or `~/.clopsie/link`; override with `--state-dir`). Received files/bundles go to `~/Clopsie/incoming` by default or `--out <dir>`.

- `link status [--json]`: reads node state and reports device/fingerprint, paired peers, listener info, ADB transport availability, chosen transport/reason, last selection (including sticky), and active sessions; closes the node cleanly.
- `link devices [--json] [--explain]`: calls `discover({ manual, includeMdns, includeAdb })` and prints LAN, manual, and ADB peers with transport, address, and fingerprint. Supports repeatable `--manual host[:port]`, `--no-mdns`, `--no-adb`, and `--timeout-ms`. `--explain` prints diagnostics and, for Windows firewall/network issues, exact `fix:` remediation commands.
- `link pair`: host mode calls `beginPairing` + `listen`, prints the pairing code, local fingerprint, and endpoint, waits until paired or timeout (`--timeout-ms`, `--ttl-ms`, `--code-length`), then closes. Client mode uses `pairWithPeer` with `--host` + `--port` or `--serial`, plus `--code` and optional `--fingerprint`.
- `link listen [--port] [--out]`: runs the TLS listener with auto-accept for files, bundles, and text into the destination dir, prints incoming text/transfer/cancel events, and stays until Ctrl-C/SIGINT or `--timeout-ms`.
- `link watch [--adb]`: polls discover/ADB, then calls `LinkNode.pull` for paired peers to collect peer-initiated offers/text. Supports `--interval-ms`, `--timeout-ms`, `--once`, and `--out`.
- `link send <path> --to <device>`: resolves the paired target, uses `sendFile` for a file and `sendBundle` automatically for a directory (or when `--bundle` is set); `--bundle` with a file is rejected.
- `link pull --to <device> [--latest|--all]`: calls `LinkNode.pull` and prints received texts/transfers. Link v1 has no pull-request control message, so the peer must push offers/text on connect (for example Android pushing new recordings). `--latest`/`--all` cannot request items directly; do not invent wire messages. When nothing is offered, the CLI prints this limitation explicitly.
- `link text <message> --to <device>`: calls `sendText`.

### SAS confirmation

Pairing always prints `SAS: <6 digits>` derived by SPAKE2 so it can be compared with the digits shown on the phone. `--sas <digits>` passes the expected SAS to link-core; a mismatch aborts with `sas_mismatch` before either side persists the peer. On an interactive terminal (or bare `--sas`) the CLI prompts you to type the SAS shown on the phone and aborts before saving the peer if it does not match. `link-core` also accepts `confirmSas` for async prompts on both client and host pairing.

### ADB tunnel directions

- PC to phone (existing forward path, unchanged): `adb -s <serial> forward tcp:0 tcp:47923`. The PC connects to the allocated `127.0.0.1:<port>`; the phone Link server remains on 47923.
- Phone to PC: `adb -s <serial> reverse tcp:47925 tcp:47923`. The phone connects to `127.0.0.1:47925`, which adbd forwards to the PC listener on 47923. The default phone-side reverse port is 47925 (`LINK_ADB_REVERSE_PORT`) because binding 47923 on the phone collides with the phone's own `0.0.0.0:47923` Link listener. Override it with `--reverse-port <n>` (mapped to `LinkNodeOptions.adb.reversePort`).

### Windows firewall and network profile

Phone-to-PC transfers need inbound reachability to the running `clopsie` executable on a Private network. A dismissed Windows prompt can leave an enabled inbound **Block** rule for the executable, and a **Public** Wi-Fi network profile blocks inbound phone-to-PC connections while PC-to-phone transfers still work.

`clopsie link devices --explain` detects an enabled inbound Block rule for the running executable (matching the executable path/name, Clopsie rule names, or TCP 47923), a missing inbound allow rule, and Public active network profiles. It prints exact remediation commands, for example:

```powershell
netsh advfirewall firewall delete rule name="<block rule name>"
netsh advfirewall firewall add rule name="Clopsie Link" dir=in action=allow program="C:\path\to\clopsie-windows-x64.exe" protocol=TCP localport=47923 profile=private enable=yes
powershell -NoProfile -Command "Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Private"
```

Run the firewall commands in an elevated Command Prompt or PowerShell. If `netsh` or `PowerShell` are unavailable, `--explain` reports the firewall or network profile state as **unknown** instead of silently assuming it is fine.

## Bridge setup over ADB

`clopsie bridge setup` makes one explicitly named device ready for the Agent Bridge without manual taps. It validates the serial (non-empty, no leading `-`, no whitespace or control characters), discovers the device, checks Android 8.0+ (SDK 26+), installs or updates a local APK with `adb install -r` (never downloads one), grants `WRITE_SECURE_SETTINGS` best effort, enables `org.clopsie.app/...InteractionAccessibilityService` through `settings put secure`, sets up the ADB tunnels, pairs through the existing `clopsie link pair` client flow, and then verifies bridge health.

Tunnels follow the contracts: `adb forward tcp:0 tcp:47924` for the PC-to-phone bridge path and `adb reverse tcp:47925 tcp:47923` for phone-to-PC Link transfers. `--bridge-port`, `--port`, and `--reverse-port` override each port.

Re-runs are safe. Install uses `-r`, the accessibility list is de-duplicated, an existing forward to the same phone port is reused, reverse mappings are idempotent, and pairing is skipped when the Link peer store already records this serial. Before changing accessibility, setup reads `enabled_accessibility_services` and `accessibility_enabled`; if any later step fails, both are written back exactly as before (or deleted when unset), and the exit code is 1.

`--dry-run` still reads the device state (so a wrong serial fails early) but every state change becomes a `planned` line and nothing is executed. `--json` prints one report object; pairing codes and QR secrets never appear in it, and SAS lines are filtered out of captured output.

`clopsie bridge status` re-runs the same read-only checks: package and version, accessibility service, `AgentBridgeService` running, forward, listener TCP reachability, Link pairing, and the reverse tunnel. Exit codes: `0` ready, `1` a setup step failed, `2` setup ran but the phone still needs a human step. The bridge listener itself cannot be started over adb because `AgentBridgeService` is not exported; setup and status print the exact phone steps and the command to re-check.

## Tests

Vitest tests cover argument parsing for all command groups, help text, config path and validation, key redaction, provider/model lookup, protocol/endpoint/config mapping, AI command behavior through the real `@clopsie/ai-catalog` adapter contract with injected fetch, and Link commands through an injected fake `LinkNode` factory (no real network, mDNS, ADB, or phone). Tests run in GitHub Actions only; local heavy builds and test suites are not run on the development laptop.

## Current scope

This CLI records, exposes catalog/config/key handling and real AI provider test/analysis commands, and runs real Link pairing/discovery/transfers through `@clopsie/link-core`. Transcription and key-moment extraction can reuse the repository's `@clipy/transcribe` and `@clipy/moments` packages once integrated.
