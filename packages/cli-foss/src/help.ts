import { LINK_ADB_REVERSE_PORT, LINK_DEFAULT_PORT } from "@clopsie/link-core";
import { BRIDGE_DEFAULT_PORT } from "./bridge/constants.js";

export type HelpTopic = "ai" | "link" | "bridge";

export const VERSION = "0.1.0";

const GLOBAL_HELP = `clopsie ${VERSION} - local-only screen recording, AI, and Link

Usage:
  clopsie doctor [--json]
  clopsie sources [--json]
  clopsie record [options]
  clopsie ai <command> [options]
  clopsie link <command> [options]
  clopsie bridge <command> [options]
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
  clopsie link status [--json] [--state-dir <dir>] [--reverse-port <n>]
  clopsie link devices [--json] [--explain] [--manual <host[:port]>]... [--no-mdns] [--no-adb] [--no-broadcast] [--no-sweep] [--no-tailscale] [--cidr <a.b.c.d/24>] [--timeout-ms <ms>] [--reverse-port <n>]
  clopsie link pair [--port ${LINK_DEFAULT_PORT}] [--code-length <4-12>] [--ttl-ms <ms>] [--timeout-ms <ms>] [--qr] [--sas [<digits>]] [--reverse-port <n>]
  clopsie link pair --host <host> --code <code> [--fingerprint <sha256>] [--transport auto|adb|lan] [--sas [<digits>]]
  clopsie link pair --manual <host:port> --code <code> | --tailscale <name> --code <code> | --qr <payload> [--trust-qr-sas] | --serial <serial> --code <code>
  clopsie link listen [--port ${LINK_DEFAULT_PORT}] [--out <dir>] [--timeout-ms <ms>] [--reverse-port <n>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link watch [--adb] [--interval-ms <ms>] [--timeout-ms <ms>] [--once] [--out <dir>] [--reverse-port <n>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link send <path> --to <device> [--transport auto|adb|lan] [--bundle]
  clopsie link pull --to <device> [--latest|--all] [--transport auto|adb|lan] [--timeout-ms <ms>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link text <message> --to <device> [--transport auto|adb|lan]
  Pull in Link v1 is peer-initiated; see clopsie link --help for the limitation.

Bridge commands:
  clopsie bridge setup --serial <adb-serial> --apk <path> [options]
  clopsie bridge status --serial <adb-serial> [--json]
  Express setup over ADB: install, grant, accessibility, tunnels, pairing, health.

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
  clopsie link status [--json] [--state-dir <dir>] [--transport auto|adb|lan] [--reverse-port <n>]
  clopsie link devices [--json] [--explain] [--manual <host[:port]>]... [--no-mdns] [--no-adb] [--no-broadcast] [--no-sweep] [--no-tailscale] [--cidr <a.b.c.d/24>] [--timeout-ms <ms>] [--reverse-port <n>]
  clopsie link pair [--port ${LINK_DEFAULT_PORT}] [--code-length <4-12>] [--ttl-ms <ms>] [--timeout-ms <ms>] [--qr] [--sas [<digits>]] [--reverse-port <n>]
  clopsie link pair --host <host> [--port ${LINK_DEFAULT_PORT}] --code <code> [--fingerprint <sha256>] [--transport auto|adb|lan] [--sas [<digits>]]
  clopsie link pair --manual <host:port> --code <code> | --tailscale <name> --code <code> | --qr <payload> [--trust-qr-sas] | --serial <serial> --code <code>
  clopsie link listen [--port ${LINK_DEFAULT_PORT}] [--out <dir>] [--timeout-ms <ms>] [--reverse-port <n>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link watch [--adb] [--interval-ms <ms>] [--timeout-ms <ms>] [--once] [--out <dir>] [--reverse-port <n>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link send <path> --to <device> [--transport auto|adb|lan] [--bundle]
  clopsie link pull --to <device> [--latest|--all] [--transport auto|adb|lan] [--timeout-ms <ms>] [--out <dir>] [--auto-accept] [--max-transfer-bytes <bytes>] [--max-pending-offers <n>]
  clopsie link text <message> --to <device> [--transport auto|adb|lan]

Common options:
  --state-dir <dir>    Link state dir (default: CLOPSIE_LINK_STATE_DIR or ~/.clopsie/link)
  --out <dir>          Destination for received files (default: ~/Clopsie/incoming)
  --transport <mode>   auto (default), adb, or lan
  --port <number>      TCP port for pair/listen on the PC (default: ${LINK_DEFAULT_PORT})
  --reverse-port <n>   Phone-side ADB reverse port for phone-to-PC transfers (default: ${LINK_ADB_REVERSE_PORT}); keep it distinct from the phone's Link listener on ${LINK_DEFAULT_PORT}
  --json               Print machine-readable output (status, devices)
  --explain            Include discovery diagnostics for mDNS multicast, AP isolation, Windows firewall block rules/Public network profile, VPN, Android permission, and Link service state
  --cidr <cidr>        Subnet sweep target (default: local /24)
  --manual <host:port> Manual endpoint when multicast/broadcast is blocked
  --tailscale <name>   Resolve a Tailscale peer name/MagicDNS name
  --auto-accept        Accept incoming files without prompting. Default: prompt in
                       an interactive terminal, decline otherwise.
  --max-transfer-bytes <bytes>
                       Reject one incoming file or bundle member above this size
                       (default: 1073741824, 1 GiB).
  --max-pending-offers <n>
                       Maximum incoming offers held open at once (default: 8).
  --trust-qr-sas       With --qr <payload> only: skip SAS confirmation for
                       unattended pairing. The default shows the SAS and asks you
                       to confirm it; --sas <digits> checks it without a prompt.

ADB tunnel directions:
  PC to phone (unchanged): adb -s <serial> forward tcp:0 tcp:${LINK_DEFAULT_PORT}
    The PC connects to the allocated 127.0.0.1:<port>; the phone Link server stays on ${LINK_DEFAULT_PORT}.
  Phone to PC: adb -s <serial> reverse tcp:${LINK_ADB_REVERSE_PORT} tcp:${LINK_DEFAULT_PORT}
    The phone connects to 127.0.0.1:${LINK_ADB_REVERSE_PORT}, which adbd forwards to the PC listener on ${LINK_DEFAULT_PORT}.
    The phone-side port is ${LINK_ADB_REVERSE_PORT} by default (--reverse-port) so it does not collide with the phone's own 0.0.0.0:${LINK_DEFAULT_PORT} Link listener.

Pairing (SPAKE2, RFC 9382):
  The one-time code or QR secret never crosses the wire; SPAKE2 derives a
  shared key with confirmation MACs in both directions, so an active MITM with
  a wrong code fails. Host mode prints a one-time code, local fingerprint, and
  endpoint, and waits for a device to pair. --qr prints a QR payload URI with
  host, port, fingerprint, and a high-entropy secret.
  Both sides derive the same 6-digit SAS. Pairing prints SAS: <digits> so you
  can compare it with the phone. --sas <digits> aborts before saving the peer
  unless the derived SAS matches; --sas (or an interactive terminal) prompts
  you to type the SAS shown on the phone, and a mismatch aborts first.
  QR pairing always needs that confirmation: the SAS is shown and prompted by
  default, --sas <digits> checks a known value, and --trust-qr-sas is the
  explicit opt-in for unattended pairing.
  Client mode connects with --host/--port, --manual <host:port>, --tailscale
  <name>, --qr <payload>, or an ADB --serial, using --code or the QR secret.

Windows firewall and network profile:
  Phone-to-PC transfers need inbound TCP ${LINK_DEFAULT_PORT} to reach the running
  clopsie executable on a Private network. A dismissed Windows prompt can
  leave an inbound Block rule for the executable, and a Public Wi-Fi profile
  blocks inbound phone-to-PC connections while PC-to-phone still works.
  clopsie link devices --explain detects both and prints exact remediation
  commands (delete the Block rule, add the allow rule, or run
  Set-NetConnectionProfile -NetworkCategory Private). If netsh/PowerShell are
  unavailable it reports the state as unknown.

Receive and transfer:
  listen accepts incoming files, bundles, and text into the destination dir.
  An incoming offer is accepted only after an explicit prompt (or with
  --auto-accept), up to --max-transfer-bytes each and --max-pending-offers at
  once, and only when the destination volume has room for it.
  send uses sendBundle automatically for a directory and sendFile for a file.
  watch polls discovery and calls LinkNode.pull for paired peers.

Link v1 pull limitation:
  Link v1 has no pull-request message. pull and watch can only receive text or
  offers the peer initiates on connect (for example Android pushing new
  recordings); --latest/--all cannot request items directly. Do not invent wire
  messages: the peer must push offers on connect for a true pull.

Transport, pairing, and transfers come from @clopsie/link-core.
No telemetry, ads, or Clopsie-hosted service is used.`;

export const BRIDGE_HELP = `clopsie ${VERSION} bridge - make one phone ready for the Agent Bridge over ADB

Usage:
  clopsie bridge setup --serial <adb-serial> --apk <path> [options]
  clopsie bridge setup --serial <adb-serial> --skip-install [--pair-code <code>] [options]
  clopsie bridge status --serial <adb-serial> [--bridge-port ${BRIDGE_DEFAULT_PORT}] [--json]

Setup steps, each safe to re-run:
  1. adb and device: adb is available, the serial is listed as "device", Android 8.0+ (SDK 26+)
  2. install or update: adb -s <serial> install -r <apk>; no download and no other source
  3. grant: pm grant org.clopsie.app android.permission.WRITE_SECURE_SETTINGS (best effort)
  4. accessibility: add org.clopsie.app/...InteractionAccessibilityService to the
     secure setting enabled_accessibility_services and set accessibility_enabled to 1
  5. tunnels: adb forward tcp:0 tcp:${BRIDGE_DEFAULT_PORT} for the bridge and
     adb reverse tcp:${LINK_ADB_REVERSE_PORT} tcp:${LINK_DEFAULT_PORT} for phone-to-PC Link transfers
  6. pair over ADB with the existing clopsie link pair client flow
  7. health: package, accessibility, service, forward, listener, pairing, reverse tunnel

Options:
  --serial <s>          ADB serial (required; take it from adb devices)
  --apk <path>          Clopsie APK to install or update (required unless --skip-install)
  --port <number>       Phone Link TLS port (default: ${LINK_DEFAULT_PORT})
  --bridge-port <n>     Phone Agent Bridge port (default: ${BRIDGE_DEFAULT_PORT})
  --reverse-port <n>    Phone-side ADB reverse port (default: ${LINK_ADB_REVERSE_PORT})
  --pair-code <code>    One-time code from the phone (never printed or logged)
  --qr <payload>        In-app Link QR payload instead of a code
  --fingerprint <sha>   Expected phone certificate fingerprint (64 hex chars)
  --sas [<digits>]      Compare the 6-digit SAS; a mismatch aborts before saving the peer
  --skip-install | --skip-grant | --skip-accessibility | --skip-tunnel | --skip-pair
  --no-reverse          Do not create the phone-to-PC reverse tunnel
  --state-dir <dir>     Link state dir (default: CLOPSIE_LINK_STATE_DIR or ~/.clopsie/link)
  --timeout-ms <ms>     Timeout for adb and pairing calls
  --dry-run             Read the device and print planned commands; change nothing
  --json                Machine-readable report

Restore on failure:
  Before changing accessibility, setup reads enabled_accessibility_services and
  accessibility_enabled. If a later step fails, both are written back exactly as
  they were (or deleted again when they were unset). A re-run is safe.

Human steps the CLI cannot do:
  The bridge listener cannot be started over adb: AgentBridgeService is not
  exported and Android starts it only from the Clopsie Settings toggle. When
  health reports it missing, setup prints the exact phone steps and the command
  to re-check with bridge status.

Secrets:
  The pairing code and QR secret stay in memory. They are never printed, written
  to JSON output, or stored. SAS digits are shown for comparison only and are
  left out of JSON output.

Exit codes:
  0 ready, 1 setup step failed (nothing left half-changed), 2 setup ran but the
  bridge is not ready yet (health needs a human step).`;

export function renderHelp(topic?: HelpTopic): string {
  const body = topic === "ai" ? AI_HELP : topic === "link" ? LINK_HELP : topic === "bridge" ? BRIDGE_HELP : GLOBAL_HELP;
  return `${body}\n`;
}
