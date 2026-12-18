# Clopsie CLI

A local-first screen recorder with optional AI provider commands and direct phone-to-PC Link, built on this repository's Apache-2.0 packages. The Clopsie CLI code is Apache-2.0.

It currently provides:

- `clopsie doctor`: verify FFmpeg and capture support;
- `clopsie sources`: list displays and windows the capture backend can see;
- `clopsie record`: capture a display and optional microphone;
- `clopsie ai`: browse the bundled models.dev catalog, configure a provider/model, check status/test/analyze through `@clopsie/ai-catalog`;
- `clopsie link`: validate arguments for `status`, `devices`, `pair`, `listen`, `watch`, `send`, `pull`, and `text` with `--transport auto|adb|lan`;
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

clopsie link status [--json]
clopsie link devices [--json]
clopsie link pair [--port 47923]
clopsie link listen [--port 47923]
clopsie link watch [--adb]
clopsie link send <path> --to <device> [--transport auto|adb|lan]
clopsie link pull [--latest|--all] [--transport auto|adb|lan]
clopsie link text <message> --to <device> [--transport auto|adb|lan]
```

`clopsie --help`, `clopsie ai --help`, `clopsie link --help`, `--version`, and group-level help are supported. Unknown commands and options fail with a non-zero exit code.

## AI commands and keys

`ai providers` and `ai models` read the bundled models.dev catalog from `@clopsie/ai-catalog` and support case-insensitive search and `--json` output.

`ai configure` validates the provider and model against the catalog, optional HTTP(S) endpoint, protocol name, and safe extra headers, then writes the selection to:

- `%APPDATA%\Clopsie\config.json` on Windows;
- `~/.config/clopsie/config.json` on other platforms;
- `CLOPSIE_CONFIG_DIR` overrides the config directory.

API keys are read only from `CLOPSIE_API_KEY_<PROVIDER>` (for example `CLOPSIE_API_KEY_OPENAI`), then `CLOPSIE_API_KEY`, or from a hidden interactive prompt. Keys stay in memory only and are never written to config, logs, or errors. Credential-like headers such as `Authorization` or `X-Api-Key` are rejected in config. `ai status` reports only whether a key is available and which environment variable supplies it, with sensitive header values redacted.

`ai test` and `ai analyze` only accept `.arec` or `.txt` text inputs and reject video/binary paths such as `.mp4`. Provider network adapters are owned by `@clopsie/ai-catalog`; the CLI feature-detects its adapter exports in `packages/cli-foss/src/ai/adapters.ts`. Until that adapter API lands in `@clopsie/ai-catalog`, both commands fail with an informative "not yet available" error after local validation. No network request is made by the CLI itself.

## Link commands

Argument parsing and validation for the Link command group follow `docs/contracts/link-v1.md` and `@clopsie/link-core` constants. Real discovery, pairing, transport selection, and transfers come from the high-level API of `@clopsie/link-core` (issue #3). Until that API lands, every validated Link command returns a clear "Link core not yet available" error without touching the network, devices, or unrelated paths. Do not implement a competing protocol in the CLI.

## Tests

Vitest tests cover argument parsing for all command groups, help text, config path and validation, key redaction, provider/model lookup, and AI command behavior with injected config/adapters. Tests run in GitHub Actions only; local heavy builds and test suites are not run on the development laptop.

## Current scope

This CLI records, exposes catalog/config/key handling for AI, and validates the Link command surface. Transcription and key-moment extraction can reuse the repository's `@clipy/transcribe` and `@clipy/moments` packages once integrated.
