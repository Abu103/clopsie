# Clopsie Agent Bridge contract, version 1

Status: draft contract for the PC-side MCP server (`packages/agent-bridge`) and the future Android accessibility service in Clopsie.

## Goal

Give an AI agent fast, event-driven access to a paired Android device's UI, instead of shelling out to `uiautomator dump` for every step.

- Structure channel: accessibility tree snapshots and diffs pushed by the phone.
- Pixels channel (optional): JPEG screenshots on change or on demand.
- Action channel: taps, long presses, swipes, text, and navigation keys executed on the phone.

## Transport

- TLS 1.3 with mutual certificates and pinned peer fingerprints, reusing the identity and trust rules of Clopsie Link (`docs/contracts/link-v1.md`). ADB loopback and LAN endpoints are both allowed; the PC chooses the fastest healthy one.
- Default port `47924` (Link itself uses `47923`).
- Frames: `kind:u8 | length:u32 | payload`, `kind 'J'` for UTF-8 JSON only in this version. Maximum JSON payload 1 MiB.
- The Android side is the server; the PC bridge is the client. The phone must be paired first.

## Messages

Every message has `type` and, where noted, `seq` (monotonic per connection).

| Type | Direction | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | both | `protocol`, `device{id,name,platform,version}`, `capabilities[]` | Must be the first message. |
| `subscribe` | PC to phone | `includeScreenshots`, `maxFps`, `maxEvents` | Set what is streamed. |
| `snapshot` | phone to PC | `seq`, `timestamp`, `package`, `screen{width,height}`, `nodes[]`, `diff?` | Full tree, or a diff against the previous sequence. |
| `event` | phone to PC | `seq`, `timestamp`, `event`, `package`, `detail?` | Window, content, focus, text or scroll change. |
| `screenshot` | phone to PC | `seq`, `timestamp`, `format:"jpeg"`, `width`, `height`, `data` (base64) | Sent on change when subscribed, or after `capture`. |
| `capture` | PC to phone | `id` | Request one screenshot. |
| `action` | PC to phone | `id`, `action`, `ref?`, `x?`, `y?`, `text?`, `durationMs?` | `tap`, `longPress`, `swipe`, `type`, `back`, `home`, `recents`. |
| `action.result` | phone to PC | `id`, `ok`, `error?` | Result of an action. |
| `ping` / `pong` | both | `nonce` | Health and latency probe. |
| `error` | both | `code`, `message` | Recoverable protocol error. |

Node shape:

```json
{
  "ref": "n12",
  "role": "button",
  "label": "Save",
  "flags": ["clickable", "enabled"],
  "bounds": [48, 1900, 672, 2010],
  "parent": "n10",
  "text": "Save"
}
```

`ref` is stable for the lifetime of a snapshot sequence and is the address used by actions. The PC server validates a ref against its latest cached tree before sending an action.

## Behavior

- The phone coalesces accessibility events (for example 100 ms windows) and sends at most the subscribed rate. It never drops the latest state.
- The PC server keeps only the latest snapshot, the last N events (default 500), and the latest screenshot per peer in memory.
- `wait_for_change(sinceSeq, timeoutMs)` returns as soon as a newer snapshot or event arrives, or reports a timeout. It must not poll the device.
- Actions are serialized per peer and acknowledged with `action.result`.
- On reconnect the PC requests a fresh snapshot; sequence numbers restart.

## MCP tools (PC server)

`bridge_devices`, `bridge_connect`, `screen_snapshot`, `wait_for_change`, `tap`, `long_press`, `swipe`, `type_text`, `press_key`, `screenshot`, `events_since`, `bridge_status`, `bridge_disconnect`.

Each tool returns compact text plus structured content. Errors are actionable: not paired, unreachable, permission denied, stale ref, timeout.

## Testing

The PC server must be testable without a phone: a mock bridge over loopback speaks this contract, and unit tests cover framing, snapshot caching, diffs, ref validation, action results, wait timeouts, reconnect, and error mapping. Android Kotlin tests consume the same JSON fixtures.
