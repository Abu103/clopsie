import { LINK_DEFAULT_PORT } from "@clopsie/link-core";

export type HelpTopic = "ai" | "link";

export const VERSION = "0.1.0";

const GLOBAL_HELP = `clopsie ${VERSION} - local-only screen recording, AI, and Link

Usage:
  clopsie doctor [--json]
  clopsie sources [--json]
  clopsie record [options]
  clopsie ai <command> [options]
  clopsie link <command> [options]
  clopsie --help | --version

Record options:
  --out <folder>       Output folder (default: ~/Clopsie/recordings/<time>)
  --source <id>        Source from the sources command (default: display:0)
  --max <seconds>      Stop automatically
  --fps <number>       Frame rate, 1-120 (default: 30)
  --mic                Record the default microphone
  --mic-device <name>  Record a named microphone
  --no-cursor          Do not draw the cursor
  --json               Print machine-readable output

AI commands:
  clopsie ai providers [--search <q>] [--json]
  clopsie ai models <provider> [--search <q>] [--json]
  clopsie ai configure <provider> --model <id> [--endpoint <url>] [--protocol <p>] [--header name=value]
  clopsie ai status [--json]
  clopsie ai test [--json]
  clopsie ai analyze <file.arec|text.txt> [--json]

Link commands:
  clopsie link status [--json]
  clopsie link devices [--json]
  clopsie link pair [--port ${LINK_DEFAULT_PORT}]
  clopsie link listen [--port ${LINK_DEFAULT_PORT}]
  clopsie link watch [--adb]
  clopsie link send <path> --to <device> [--transport auto|adb|lan]
  clopsie link pull [--latest|--all] [--transport auto|adb|lan]
  clopsie link text <message> --to <device> [--transport auto|adb|lan]

No account, telemetry, upload, payment, or Clipy server is used.
AI provider requests and Link transfers happen only on explicit user action.
FFmpeg 6 or newer must be installed and available on PATH.`;

const AI_HELP = `clopsie ${VERSION} ai - optional AI provider configuration and analysis

Usage:
  clopsie ai providers [--search <q>] [--json]
  clopsie ai models <provider> [--search <q>] [--json]
  clopsie ai configure <provider> --model <id> [--endpoint <url>] [--protocol <p>] [--header name=value]
  clopsie ai status [--json]
  clopsie ai test [--json]
  clopsie ai analyze <file.arec|text.txt> [--json]

Analysis inputs:
  .txt files are sent as visible text; .arec files must contain AREC JSON metadata.
  Video and binary files such as .mp4 are rejected and never uploaded.

Options:
  --search <q>         Filter providers or models by id or name
  --model <id>         Model id from the provider's catalog listing
  --endpoint <url>     Override the provider HTTP(S) endpoint
  --protocol <p>       Adapter protocol: openai-chat-completions, anthropic-messages, or google-gemini-generate-content
  --header name=value  Extra non-secret request header (repeatable)
  --json               Print machine-readable output

API keys:
  Read from CLOPSIE_API_KEY_<PROVIDER> (for example CLOPSIE_API_KEY_OPENAI), then
  CLOPSIE_API_KEY, or from a hidden interactive prompt.
  Keys stay in memory only and are never written to config, logs, or errors.
  Provider headers cannot contain keys or credentials.

Config:
  Stored in %APPDATA%\\Clopsie\\config.json on Windows and
  ~/.config/clopsie/config.json on other platforms.
  CLOPSIE_CONFIG_DIR overrides the config directory.
  Protocol defaults from the catalog provider; endpoint defaults to its API URL.`;

const LINK_HELP = `clopsie ${VERSION} link - direct phone-to-PC Link (protocol v1)

Usage:
  clopsie link status [--json] [--transport auto|adb|lan]
  clopsie link devices [--json] [--transport auto|adb|lan]
  clopsie link pair [--port ${LINK_DEFAULT_PORT}] [--transport auto|adb|lan]
  clopsie link listen [--port ${LINK_DEFAULT_PORT}] [--transport auto|adb|lan]
  clopsie link watch [--adb] [--transport auto|adb|lan]
  clopsie link send <path> --to <device> [--transport auto|adb|lan]
  clopsie link pull [--latest|--all] [--transport auto|adb|lan]
  clopsie link text <message> --to <device> [--transport auto|adb|lan]

Options:
  --transport <mode>   auto (default), adb, or lan
  --port <number>      TCP port for pair/listen (default: ${LINK_DEFAULT_PORT})
  --adb                Watch using the ADB transport only
  --to <device>        Target device id or name
  --latest             Pull the latest recording bundle (default)
  --all                Pull all new recording bundles
  --json               Print machine-readable output (status, devices)

Transport, pairing, and transfers come from @clopsie/link-core.
No telemetry, ads, or Clopsie-hosted service is used.`;

export function renderHelp(topic?: HelpTopic): string {
  const body = topic === "ai" ? AI_HELP : topic === "link" ? LINK_HELP : GLOBAL_HELP;
  return `${body}\n`;
}
