# Controlled SU bridge and Power panel design

Status: draft design for review (issues #19, #20, #21). Implementation waits for the Android session.
Owner of `android/**` at implementation time: Android session. This document owns nothing under `android/**`.

Scope:

- Issue #19: Power panel features on top of a controlled privileged bridge.
- Issue #20: Root-detection compatibility helper boundaries and UI copy. Report only, never pretend-rooted.
- Issue #21: Security review brief in `docs/reviews/su-bridge-claude-brief.md`.

Non-goals:

- No pretend-rooted mode, no root hiding, no hooks, no property or package spoofing.
- No global `su` replacement or su manager. The su shim described here only launches Clopsie's own broker.
- No telemetry, ads, or network access. Everything runs on device and is shared only by explicit user action.
- No boot-time or background start of the bridge.

## 1. Key decisions

| Area | Decision |
| --- | --- |
| Bridge shape | One long-lived privileged broker process per explicit user-started session, listening on a Linux abstract Unix socket. The app connects as a client. |
| Broker launch | Root: one user-initiated `su` call runs the fixed Clopsie su shim, which starts only `BrokerMain` from the installed Clopsie APK. Shizuku: start the same broker through Shizuku's privileged process API (UserService preferred, pinned `newProcess` fallback). |
| Identity | Abstract socket name is random per session. The broker checks `SO_PEERCRED` (`LocalSocket.getPeerCredentials()`), requires the single allowlisted app UID from the launch config, and performs a mutual HMAC-SHA256 handshake using a one-time 32-byte launch secret. |
| Command model | Closed enum of operation IDs. Each operation has a typed parameter schema and a pure Kotlin argv builder returning `List<String>`. No raw shell string ever crosses the socket. `ProcessBuilder` runs binaries directly. No `sh -c` for operation commands. |
| Consent | Two-phase plan then apply for every mutation. The broker reads live before-state, stores a server-side plan with a random ID, SHA-256 digest, 120 s TTL, one-time use, and re-checks state under a mutation lock before executing. Destructive operations also require typed confirmation. |
| Audit | Append-only hash-chained JSONL in app-private storage. Intent entry is written and synced before execution, result entry after. Redaction runs before writing. Typed input text, launch secrets, and plan internals are never logged. |
| Journal | Every mutation writes a restore record before changing state. Undo reads the journal, checks current state against the recorded after-state, restores exact before-state, and verifies by reading live state again. |
| Kill switch | One tap: app sends shutdown, broker revokes plans, kills only its own tracked child process groups, writes a kill entry, closes socket, exits. Client disconnect, app death, or startup timeout also stops the broker. Stopping does not undo applied changes. |
| Backend labels | The broker probes its real effective UID and reports it. UI shows `Root (UID 0)` or `Shell (UID 2000)`, even when launched through a root-started Shizuku. Root-only features (app data backup/restore) are enabled only when the probed UID is 0. |
| Power panel UX | Settings entry opens a full-screen Power tools area with a first-run acknowledgement gate, a bridge card with persistent kill switch, a hub, and separate lazy-list sub-screens. Uses existing Compose Material 3 Expressive and Material You components. No new UI dependency required. |
| Screen-off recording | Not supported. With the display truly off or locked, capture produces black, frozen, or stopped output. The UI states the limit and offers dimmed screen-on recording and single-app capture on Android 14 QPR2+. |
| Root helper | Report-only screen listing signals Clopsie can see, with explicit copy that Play Integrity and hardware-backed attestation cannot be defeated and that Magisk DenyList, Shamiko, or similar modules serve hiding better. |

## 2. Architecture

### 2.1 Components and proposed files

App side (unprivileged, Clopsie app UID, for example `u0_a234`):

- `android/app/src/main/java/org/clopsie/app/bridge/BridgeClient.kt`: socket connection, handshake, framing, request/response, streaming, timeouts.
- `android/app/src/main/java/org/clopsie/app/bridge/BridgeSession.kt`: session state machine (`STOPPED`, `STARTING`, `ACTIVE`, `STOPPING`, `KILLED`), backend label, effective UID, socket name, plan IDs. No persistence of secrets or socket names after stop.
- `android/app/src/main/java/org/clopsie/app/bridge/BridgeLauncher.kt`: writes the one-time launch config, starts root via su shim or Shizuku, waits for connect, drains launcher stderr, verifies broker handshake.
- `android/app/src/main/java/org/clopsie/app/bridge/SuShim.kt`: builds the fixed shim invocation and embeds/verifies the shim script (source in section 2.4 and in the review brief).
- `android/app/src/main/java/org/clopsie/app/bridge/BridgeService.kt`: foreground service (`specialUse` with subtype property) owning the connection and a persistent notification with a Stop bridge action. `stopWithTask` false, but service destruction closes the socket and therefore stops the broker.
- `android/app/src/main/java/org/clopsie/app/bridge/model/*.kt`: pure request, response, plan, journal, audit, and feature models.
- `android/app/src/main/java/org/clopsie/app/bridge/commands/*.kt`: pure argv builders and output parsers, shared by broker and unit tests.
- `android/app/src/main/java/org/clopsie/app/bridge/redact/Redactor.kt`: pure on-device redactor used for audit and log/crash reports.
- `android/app/src/main/java/org/clopsie/app/bridge/store/AuditStore.kt`, `JournalStore.kt`, `BackupStore.kt`, `LogReportStore.kt`, `PowerSettings.kt`: app-private JSON/JSONL files and SharedPreferences, matching `SettingsStore` style.
- `android/app/src/main/java/org/clopsie/app/ui/power/*.kt`: Power tools UI, dialogs, and screens (section 5).

Broker side (separate process with elevated identity):

- `android/app/src/main/java/org/clopsie/app/bridge/broker/BrokerMain.kt`: entry point run by `app_process` under root or Shizuku. Reads and deletes the launch config, binds the abstract socket, enforces startup timeout and single client.
- `android/app/src/main/java/org/clopsie/app/bridge/broker/BrokerServer.kt`: accept loop, peer credential check, mutual auth, frame codec, dispatch, audit writer.
- `android/app/src/main/java/org/clopsie/app/bridge/broker/BrokerState.kt`: active session, mutation lock, plan map, child process registry, kill state, detached state.
- `android/app/src/main/java/org/clopsie/app/bridge/broker/OperationRegistry.kt`: closed operation table, validation, before-read, argv build, post-verify, restore metadata.
- `android/app/src/main/java/org/clopsie/app/bridge/broker/ProcessRunner.kt`: `ProcessBuilder` with argv, no shell, timeout, bounded stdout/stderr, process group kill.
- `android/app/src/main/java/org/clopsie/app/bridge/broker/TarGuard.kt`: tar header scanner that validates archive entries before extraction.
- `org.clopsie.app.privilege.PrivilegeManager` stays for existing recording backend status and is reused by the launcher for Shizuku readiness. Direct `su -c` command execution through `runShell` is not used for new Power panel operations; existing privileged recording migrates later (see section 8).

### 2.2 Start, run, stop lifecycle

Start is always an explicit user tap on `Start bridge` in Power tools, after the power-user acknowledgement. Nothing starts on boot, from Link, from AI, from Agent Bridge, or from an exported component.

1. App resolves its own UID and `userId`, generates a 32-byte random launch secret and a 128-bit random socket name `clopsie-su-bridge-v1-<32 hex>`, and writes `filesDir/run/bridge-session-<nonce>.json` with mode 0600 containing protocol version, socket name, secret (base64), allowlisted package `org.clopsie.app`, allowlisted UID, user ID, and `expiresAtMs = now + 60_000`.
2. Root path: app invokes `ProcessBuilder(su, "-c", shimCommand)` where `shimCommand` is a single constant-shaped command with quoted arguments (APK path, socket name, config path, broker class) built through `ShellQuoting`. The su prompt the user sees belongs to Magisk, KernelSU, APatch, or another root manager. The shim validates argument shapes, checks the APK path equals `pm path org.clopsie.app`, and `exec`s `app_process` with `CLASSPATH` set to that APK.
3. Shizuku path: app requires `ShizukuStatus.READY`, then starts the broker with a direct argv array through Shizuku (UserService preferred; current 13.1.5 pin can use the existing `newProcess` reflection with an explicit environment array: `CLASSPATH=<apk>`, `PATH=/system/bin:/system/xbin`). No shell string.
4. Broker reads the config, checks file owner equals allowlisted UID and mode has no group/other bits, checks expiry, deletes the config file, binds the abstract socket, and waits up to 30 s for the app connection. If nothing connects, it exits.
5. App connects, broker checks peer credentials and mutual HMAC handshake, then sends `ready` with `protocol=1`, `sessionId`, effective `uid` and `gid`, and `backend` label derived from the probed UID (`root` if 0, `shell` if 2000). App verifies the broker MAC before trusting anything.
6. App starts `BridgeService` foreground notification (`Privileged bridge active · Root (UID 0)` or `Shell (UID 2000)`), with a `Stop bridge` action.
7. While active there is exactly one connection. If it closes for any reason (app process death, service stop, kill switch, socket error), the broker enters shutdown: revoke all plans, terminate tracked child process groups, write `bridge.stop` audit entry if possible, close socket, exit. There is no reconnect to a dead session; a new session needs a new explicit start.
8. App side `STOPPED` / `KILLED` clears in-memory plans and socket metadata. Audit entries and journal restore records persist.

### 2.3 Socket, framing, and UID checks

- Socket: `LocalServerSocket(name)` in the Linux abstract namespace (no filesystem node, no backup or path permission issue). Abstract names are discoverable in `/proc/net/unix` and any app can attempt `connect()`, so the name is not a security boundary. The UID check and handshake are.
- Peer identity: on `accept()`, call `LocalSocket.getPeerCredentials()` which returns kernel `SO_PEERCRED` pid, uid, gid. Reject before reading any payload if `uid != allowUid`. Record the peer pid in the audit entry for the session. Do not rely on `pid` alone for authorization; it is audit metadata and may be reused after process exit. `Credentials` javadoc notes root peers may lie, which is another reason the broker checks the UID against the launch-configured app UID and uses the handshake, not pid, for identity.
- Allowlist: exactly one identity, the UID in the launch config, must also resolve to `org.clopsie.app` via `pm list packages -U --user <userId> org.clopsie.app` when the broker can run that check (both root and shell can). If resolution fails or differs, exit. Other UIDs are rejected with no protocol reply. Rejected connection attempts are counted and logged to broker stdout only (do not let an attacker fill the audit log); the app shows a rate-limited notice if the broker reports rejections in `ready`.
- DoS bounds: startup timeout 30 s; handshake timeout 2 s; max message size 64 KiB JSON; max 1 MiB response unless a streaming transfer is active; max 4 accept attempts per second then short accept backoff; max 2 concurrent open sockets (one active plus one handshaking); once a session is authenticated, new connections are closed. Every frame length is validated before allocation.
- Framing: `kind:u8 | length:u32 big-endian | payload[length]`, matching the Link style. `kind 'J'` is UTF-8 JSON. `kind 'B'` is a binary chunk with `transferId` (16 bytes or UUID ASCII), `seq:u32`, payload, used only for backup and log streaming. Unknown kind, oversized frame, invalid UTF-8, or invalid JSON closes the connection and triggers broker shutdown if authenticated.
- Handshake:
  1. Broker sends `hello {protocol:1, sessionId, nonceB:base64(16 random bytes)}`.
  2. Client sends `auth {nonceC:base64(16 random bytes), macC:base64(HMAC-SHA256(secret, "clopsie-auth-v1|client|" + sessionId + "|" + nonceB + "|" + nonceC))}`.
  3. Broker verifies `macC` in constant time (`MessageDigest.isEqual`), then replies `auth.ok {macB:base64(HMAC-SHA256(secret, "clopsie-auth-v1|broker|" + sessionId + "|" + nonceB + "|" + nonceC))}` and `ready`.
  4. Client verifies `macB`. This stops a malicious app from squatting the abstract socket name before the broker binds and impersonating the broker to the app.
- Mutual auth secret comes from the app-private config file that is unlinked immediately after broker reads it. The secret never appears in process arguments, environment, logs, or audit. It is wiped from memory when the session ends.

### 2.4 Su shim

The shim is Clopsie's own launcher wrapper, installed in app-private files (or passed as a constant heredoc-like script), executed once per bridge session through the user's root manager. It accepts no arbitrary command. It is not placed on `PATH` and does not replace any system or Magisk `su`.

```sh
#!/system/bin/sh
# Clopsie su shim v1. Launches ONLY the Clopsie SU bridge broker.
# Not a su replacement. Not on PATH. Accepts no user command.
set -eu
if [ "$#" -ne 4 ]; then
  echo "clopsie-su-shim: bad argument count" >&2
  exit 64
fi
APK_PATH="$1"
SOCKET_NAME="$2"
CONFIG_PATH="$3"
BROKER_CLASS="$4"

case "$APK_PATH" in
  /data/app/*/org.clopsie.app-*/base.apk) ;;
  *) echo "clopsie-su-shim: bad apk path" >&2; exit 65 ;;
esac
case "$SOCKET_NAME" in
  clopsie-su-bridge-v1-[0-9a-f]*) ;;
  *) echo "clopsie-su-shim: bad socket name" >&2; exit 66 ;;
esac
case "$CONFIG_PATH" in
  /data/user/*/org.clopsie.app/files/run/bridge-session-*.json) ;;
  /data/data/org.clopsie.app/files/run/bridge-session-*.json) ;;
  *) echo "clopsie-su-shim: bad config path" >&2; exit 67 ;;
esac
[ "$BROKER_CLASS" = "org.clopsie.app.bridge.broker.BrokerMain" ] || {
  echo "clopsie-su-shim: bad broker class" >&2
  exit 68
}

INSTALLED_APK="$(pm path org.clopsie.app 2>/dev/null | sed -n 's/^package://p' | head -n 1)"
[ -n "$INSTALLED_APK" ] && [ "$APK_PATH" = "$INSTALLED_APK" ] || {
  echo "clopsie-su-shim: apk path mismatch" >&2
  exit 69
}

exec env CLASSPATH="$APK_PATH" /system/bin/app_process /system/bin "$BROKER_CLASS" "$SOCKET_NAME" "$CONFIG_PATH"
```

Notes:

- The app builds the `su -c` string with `ShellQuoting.quote` for each argument and starts it with `ProcessBuilder(su, "-c", command)`. The shim itself never evaluates argument contents.
- `BrokerMain` should be a pure JVM entry point (no Android `Context` requirement) using `java.*`, `javax.crypto.*`, and public `android.net.LocalServerSocket` / `LocalSocket`. It exits with distinct nonzero codes so the app can map failures to plain messages.
- If a root manager blocks `app_process` from executing app APK dex or reading the APK, the bridge start fails cleanly with a message and no fallback to raw command execution. A device test on the A03 confirms this for the installed root manager (see open questions).
- Shizuku path does not use this shim; it starts the same `BrokerMain` with an argv array.

### 2.5 Command parsing and quoting

Rules:

1. Only an `op` from the closed registry is accepted. Unknown `op`, unknown parameter key, wrong type, or out-of-range value rejects the whole request before any process launch.
2. The broker never accepts a command string, shell fragment, file path, package path, or environment override from the client. Paths are derived by the broker from validated package names and fixed roots.
3. Each builder returns `List<String>` and executes with `ProcessBuilder(argv)` or Shizuku's argv process API. No shell metacharacter interpretation exists for these operations. When an existing code path truly needs a shell (legacy privileged recording), it uses `ShellQuoting.quote` on every word and a constant command skeleton; new operations do not add such paths.
4. Validation:
   - Package name: regex `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`, max 255 chars, and must be present in the broker's cached package list read at request time. Never interpolate into paths or patterns.
   - User ID: integer in `0..999`; primary user defaults to `0` for v1, and the UI shows the active user. Multi-user selection is deferred.
   - Runtime permission: `^android\.permission\.[A-Z0-9_]+$` (plus OEM permissions only if present in the device's runtime permission parse) and must be in the parsed runtime permission set for that package.
   - App-op names: only tokens reported by `appops get` on that device, matched against the curated catalog (section 5.5). No arbitrary op name passes.
   - Network policy UID: integer parsed from the package's UID lockup, not supplied by UI.
   - Coordinates: integers within the current display bounds read by the broker at execution start. Durations `1..10_000` ms. Swipe coordinates within bounds. Input script max 100 steps, max 120 s total wall time, wait max 5_000 ms.
   - Text: bridge `input text` accepts printable ASCII `[A-Za-z0-9 .,@_:/+-]` with spaces encoded as `%s`, max 200 chars. `%` and non-ASCII rejected with a hint to use the Accessibility backend. No newlines or NUL.
   - Key events: allowlist of navigation/text keys only: `KEYCODE_BACK` (4), `KEYCODE_HOME` (3), `KEYCODE_ENTER` (66), `KEYCODE_DEL` (67), `KEYCODE_TAB` (61), `KEYCODE_DPAD_UP/DOWN/LEFT/RIGHT/CENTER` (19..23), `KEYCODE_APP_SWITCH` (187). No POWER, SLEEP, WAKEUP, CALL, or CAMERA keys.
   - App-op mode token: one of `allow`, `ignore`, `deny`, `default`, `foreground`, mapped to the exact CLI token the device reports.
   - Archive entry paths: validated by `TarGuard` before extraction (section 5.7). No absolute paths, no `..`, no symlinks, hardlinks, devices, or FIFOs, and all entries must start with `<package>/`.
5. Process execution: concurrent stdout/stderr drain, output cap 2 MiB for command ops and per-report caps for logs, timeout per op (read ops 5 s, mutations 20 s, backup stream as configured), kill tracked process group on timeout or kill switch. No operation re-invokes `su`; the broker already has the elevated identity.
6. All mutation commands are serialized by one broker mutation lock. Read operations may run concurrently on a small worker pool, bounded to 2.

Operation registry (v1):

| Op | Kind | Command shape (argv words) | Reversible by |
| --- | --- | --- | --- |
| `packages.list` | read | `pm list packages -U --user 0` plus `-d` / `-e` variants and `dumpsys package <pkg>` for details | n/a |
| `package.setEnabled` | mutate | `pm disable-user --user 0 <pkg>` or `pm enable --user 0 <pkg>` or `pm default-state --user 0 <pkg>` when supported | journal + `package.setEnabled` |
| `permissions.get` | read | `dumpsys package <pkg>` parsed for runtime permissions | n/a |
| `permission.set` | mutate | `pm grant --user 0 <pkg> <perm>` / `pm revoke --user 0 <pkg> <perm>` plus `pm set-permission-flags` / `pm clear-permission-flags` for `user-set` and `user-fixed` | journal |
| `appops.get` | read | `appops get --user 0 <pkg>` | n/a |
| `appops.set` | mutate | `appops set --user 0 [--uid] <pkg> <op> <mode>` with target form chosen by catalog and verified | journal |
| `netpolicy.get` | read | `cmd netpolicy get restrict-background`, `list restrict-background-whitelist`, `list restrict-background-blacklist` | n/a |
| `netpolicy.setGlobal` | mutate | `cmd netpolicy set restrict-background true|false` | journal |
| `netpolicy.setUid` | mutate | `cmd netpolicy add|remove restrict-background-whitelist <uid>` and `...-blacklist <uid>` | journal |
| `logs.dropboxIndex` | read | `dumpsys dropbox` | n/a |
| `logs.dropboxPrint` | read stream | `dumpsys dropbox --print <tag>` for selected tags from a fixed tag allowlist | n/a |
| `logs.logcat` | read stream | `logcat -d -b <buffers> -t <n>` plus `--pid=<pid>` when a single running package is selected | n/a |
| `logs.pids` | read | `pidof <pkg>` (empty output means not running) | n/a |
| `input.exec` | mutating side effects | `input tap|swipe|text|keyevent ...` with validated args, only from an approved script plan | none, explicit warning |
| `record.stopOwned` | mutate | signals the broker-tracked `screenrecord` child PID with INT, then KILL after 2 s if needed | none |
| `backup.create` | read stream (root only) | fixed tar argv with broker-generated include list and `--selinux --numeric-owner` | delete backup file |
| `restore.apply` | destructive (root only) | staged validated extract and swap described in section 5.7 | automatic rollback archive when space allows, else typed irreversible confirm |

The broker tracks child PIDs it spawns. It never uses `pkill screenrecord` or other process-name matching, which would hit recordings owned by other apps (an existing bug in `PrivilegeManager.stopScreenrecord` that the bridge path avoids).

### 2.6 Allowlist and consent model

- Power-user gate: first time opening Power tools, a warning screen requires checking "I understand that these actions can break apps or lose data, and that I choose every target myself." Acknowledgement version `1` is stored in `PowerSettings`. Resetting it is available in Settings. The gate alone starts nothing.
- Bridge start: separate explicit tap, then the root manager or Shizuku prompt. No remembered root grant is used to auto-start.
- Consent tiers:
  - Read-only (list, inspect, collect logs/crash reports): the user tapping that feature's button is consent for that collection. Every call is audited. No background collection and no persisted auto-consent.
  - Reversible mutation (disable/enable package, permission change, app-op change, net policy change): plan-then-apply dialog listing exact targets, before values, after values, and plain-language effects. Default selection is empty, never pre-granted system apps or recommended targets.
  - Destructive or side-effecting (restore app data, run input script): typed confirmation or explicit script confirmation plus warning that side effects cannot be undone.
- Plan/apply protocol:
  - `plan` request contains the operations and proposed values. Broker validates, reads live `before` state under the mutation lock, checks blocklists and available capabilities, computes a canonical digest over operations, before-state, and session ID, and stores `planId = 128-bit random`, `digest`, `before`, `expiresAt = now + 120_000`, `used = false`, and the exact argv plan. Broker returns human-readable summary plus the before/after data.
  - UI shows the confirmation. On confirm, `apply {planId, digest, confirmText?}`. Broker requires state `ACTIVE`, plan exists, unused, unexpired, digest matches, and every operation still valid for current backend. It re-reads live state, compares to stored `before`, and rejects with `STALE_STATE` if anything changed, deleting the plan and writing a `stale_plan` audit entry. It then revalidates again immediately before each item inside the mutation lock.
  - Before each item: write journal pending entry, append and sync audit `intent` entry. If either write fails, do not execute. Execute, read back live state, append `result` audit entry, update journal to applied or failed. On hard failure, stop remaining items and return partial results; app shows which items changed and keeps restore entries for them.
  - Apply is one-time. Plans expire; kill switch and disconnect revoke all plans. Plan state is broker memory only; nothing survives a broker restart.
- Trust boundary: the broker cannot prove the user physically saw a dialog; it enforces that every mutation was planned, audited, state-checked, and tied to the local app UID. The app guarantees only local UI can initiate plans: Power tools components are not exported, there are no deep links or implicit intents to plan/apply, and Link, Agent Bridge, AI, and PC callers have no code path into `BridgeClient.plan/apply`. Confirm buttons ignore touches through overlays (see section 4, confused deputy).

### 2.7 Audit log and redaction

Audit entry fields (JSONL, one object per line):

```json
{
  "v": 1,
  "seq": 42,
  "ts": "2026-12-18T18:30:00.123Z",
  "monoMs": 1234567,
  "session": "s-<random>",
  "actor": {"pkg": "org.clopsie.app", "uid": 10234, "pid": 1234},
  "backend": "root",
  "brokerUid": 0,
  "op": "package.setEnabled",
  "phase": "intent",
  "planId": "p-<random>",
  "journalId": "j-<random>",
  "target": {"package": "com.example.bloat"},
  "before": {"enabled": 0},
  "after": {"enabled": 3},
  "consent": {"tier": "reversible", "confirmed": true},
  "result": "pending",
  "prev": "<hex sha256 of previous entry>",
  "hash": "<hex sha256 of this entry without hash field>"
}
```

- Append-only: `filesDir/su-bridge/audit.jsonl`, max 2 MiB per file, current plus two rotated files. The hash chain continues across rotation through a small `audit-head.json` storing last hash and seq. Tampering by the app's own UID could rewrite files; the chain makes accidental or casual edits detectable. Root can alter anything on device, noted as residual risk.
- Write-before-action: `intent` is appended and `fd.sync()` completes before any mutation command starts. `result` follows with `ok`, `error`, `stale`, `denied`, or `cancelled` plus error code and duration. Broker crash between the two leaves a pending intent; on next app start, pending journal entries are reconciled by reading live state and shown as "Outcome unknown, verify" if unreadable.
- Redaction is applied before serialization, never only at export. Rules in `Redactor` (line-oriented, max line 8 KiB, ordered):
  - Authorization and bearer tokens, `password|passwd|pwd|secret|token|api_key|access_token|refresh_token|session_id|cookie = value` pairs to `[redacted]`.
  - Known key shapes: `sk-...`, `AIza...`, `ghp_...`, `xox[baprs]-...`, and JWT `eyJ...` triples.
  - Emails to `[redacted-email]`.
  - IP addresses (IPv4 and common IPv6 forms) to `[redacted-ip]`.
  - Long phone or account number sequences (10 to 19 digits allowing common separators) to `[redacted-number]`.
  - URL query and fragment values to `[redacted-query]`.
  - `/storage/emulated/0/...` and `/sdcard/...` paths after the root to `[redacted-path]`.
  - Never redact package names, permission names, app-op names, timestamps, or error codes; those are needed for restore and diagnosis.
- Source-level redaction: input automation text is never logged at all, only `textLength` and backend. Secrets, launch secret, keys, and raw socket payloads are never logged. Backup audit stores package, size, SHA-256, and counts, not file names or contents. Log/crash reports are redacted line by line before saving to `LogReportStore` and before share; the UI shows counts per category ("Redacted 12 emails, 3 tokens").
- Export: user-initiated share via existing `${applicationId}.files` FileProvider of a redacted text or JSONL file in `filesDir/exports/`. Export itself is a read-only audited action. No automatic upload or Link transfer of audit or reports.
- Audit UI: newest-first list with filter by feature/result, detail view showing before/after and redacted error output, export button, and a clear label that root can tamper with on-device logs.

### 2.8 Kill switch

`Stop bridge` appears at the top of Power tools, in the hub, in the persistent notification, and in the running input automation screen. It is immediate, with no confirmation dialog because stopping is the safe action.

Sequence:

1. App sets local state `STOPPING`, cancels UI coroutines, clears in-memory plans, stops input automation scheduling, and marks journal pending entries as needing verification.
2. App sends `shutdown {reason:"kill_switch"}` over the authenticated socket if connected.
3. Broker acquires mutation lock, sets state `KILLED`, rejects all further requests, clears plan map, terminates every tracked child process group (SIGTERM then SIGKILL after 2 s), writes a `kill_switch` audit entry with count of revoked plans and killed processes, flushes audit, closes socket, exits.
4. If broker is unresponsive within 3 s, app closes socket and destroys `BridgeService`; broker sees connection close and performs the same shutdown path. If broker is stuck, the user can still stop the root process from their root manager; the socket dies with the broker, and no new connection is accepted. App shows "Bridge stopped. If a root process lingers, stop it in your root manager."
5. App result state `KILLED` / `STOPPED`, notification removed. Starting again requires explicit tap.

What kill switch guarantees: no pending plan can execute after the switch; no child process started by this broker continues after the switch completes (or is reported as kill failed); no further requests accepted. What it does not do: it does not roll back changes already applied (disable, permission, app-op, net policy) or delete backups/audit. The UI states this and links to Restore lists.

### 2.9 Root vs Shizuku shell privilege matrix

The broker reports its probed effective UID at handshake. UI labels the session with that UID, not with the launcher name. Shizuku started by root can give UID 0; Shizuku started by ADB or wireless debugging gives UID 2000 (`shell`). Tests must cover both.

| Feature | Root broker (UID 0) | Shizuku shell (UID 2000) | App without bridge |
| --- | --- | --- | --- |
| Start / stop bridge | Yes, one su prompt per session | Yes, Shizuku permission required | n/a |
| Batch debloat `pm disable-user` / enable / default-state | Yes | Yes for normal packages; protected packages may still refuse, report error | No |
| Permission firewall `pm grant` / `pm revoke` / flags | Yes for runtime permissions; non-runtime permissions not changed by pm | Same as root for runtime permissions; OEM may restrict flags, report error | No |
| App-ops read / set | Yes | Generally yes for curated ops; some ops or OEM builds refuse, report unsupported | No |
| Background network `cmd netpolicy` | Yes | Generally yes; OEM may restrict, report error | No |
| Logcat / dropbox collect | Yes | Yes (`shell` holds DUMP and log access); some OEM builds trim, report error | No |
| Input automation via `input` | Yes | Yes (shell holds inject permission) | AccessibilityService only, no bridge |
| Screenrecord start / stop own child | Yes | Yes | MediaProjection only |
| App data backup / restore (`/data/user/0`, `/data/user_de/0`) | Yes | No. Shell cannot read or write other apps' private data. Feature disabled with explanation. | No |
| Screen-off recording | No (compositor stops or lock stops projection) | No (same) | No |
| Root detection helper | Report only, works without bridge | Report only, works without bridge | Report only, works without bridge |

## 3. Reversibility model

### 3.1 Journal

- Location: `filesDir/su-bridge/journal.json`, atomic write via temp file and rename. App-private. `android:allowBackup="false"` already set in the manifest, and the bridge directory is not shared or exported.
- Record fields: `id`, `createdAt`, `sessionId`, `backend`, `feature`, `op`, `target` (package/uid/op/permission), `before` (exact parsed values plus relevant raw lines), `after`, `state` (`pending`, `applied`, `failed`, `restored`, `conflict`, `unknown`), `restoredAt`, `conflictReason`, `auditIntentSeq`, `auditResultSeq`, `extra` (for example backup archive path, rollback archive path).
- Rule: write journal `pending` before executing, update to `applied` only after read-back confirms the change, update to `failed` if command fails. Undo verifies current live state equals recorded `after` before writing `before`; if current differs, mark `conflict` and offer "Restore anyway" as a new explicit plan showing the actual current value versus the saved before value. This prevents Clopsie from clobbering a change the user made in system Settings after the original action.
- Restore entries survive app restart, bridge stop, and reboot. One-tap restore acts on all applied entries of a feature; per-item restore is also available. Restoring only happens through a new plan (broker re-reads live state and audits).

### 3.2 Per-feature state and undo

| Feature | Saved before-state | Undo | Conflict or edge case handling |
| --- | --- | --- | --- |
| Batch debloat | Exact `enabled` value from `dumpsys package <pkg>` (`0` default, `1` enabled, `2` disabled, `3` disabled-user, `4` disabled-until-used), per user, plus our applied `3` | `pm enable --user 0 <pkg>` when before was `1`; `pm default-state --user 0 <pkg>` when before was `0` and command is supported on device, otherwise `pm enable` with journal noting default-equivalent fallback; verify live state | Packages already disabled before plan are excluded and never in restore list. If a package is updated or re-enabled outside Clopsie, mark conflict. If package no longer installed, mark failed with reason. |
| Permission firewall | Granted boolean and flag set (`USER_SET`, `USER_FIXED`, `POLICY_FIXED`, `SYSTEM_FIXED`, others) from `dumpsys package` | Re-run grant or revoke, then set or clear `user-set` and `user-fixed` to match saved flags; verify parse; policy-fixed and system-fixed permissions are read-only in UI | If app updated or permission state changed outside Clopsie, conflict. Revoking stops the app; warning shown before apply. |
| App-ops | Raw mode from `appops get` (`allow`, `ignore`, `deny`, `default`, `foreground`) and target form (package or uid) plus raw line | Same command target form with saved mode; verify mode part of output matches (ignore timestamps) | Ops not in curated catalog read-only. If device refuses mode, plan fails without journal applied. If current mode changed outside, conflict. |
| Background network | Device Data Saver boolean and per-UID membership in whitelist and blacklist (`cmd netpolicy list ...`), plus raw list | Re-set global boolean only if changed; for each UID remove added policy bits and restore original membership (none, whitelist, blacklist, or both), verify lists | Global toggle is device-wide; dialog states that. Policy applies to metered background data, not Wi-Fi or foreground. |
| Backup | Read-only; backup file recorded in `BackupStore` | Delete backup file with explicit confirmation (not automatic) | Backup stream failure leaves `.part` file, never a listed backup. |
| Restore | Current app data snapshot as automatic rollback archive when free space allows, plus saved ownership and SELinux context | Automatic rollback on failure; manual undo restores rollback archive from Restore entry | If free space cannot hold rollback copy, dialog states "This restore cannot be undone" and requires typed package confirmation. Version differences warn and require typed confirmation. |
| Logs / crash reports | Read-only; report file recorded | Delete report with confirmation; no device state changed | Report only in app storage until shared or deleted. |
| Input automation | Script and action results (no text content) | None; events already delivered | Start confirmation states side effects cannot be undone. Screen off or rotation stops script. |
| Kill switch | Session state; applied journal remains | Not an undo; Restore lists remain available | UI copy says stopping does not undo applied changes. |

### 3.3 Irreversible or destructive confirmation list

Typed package-name confirmation and explicit "cannot be undone" copy for:

- App data restore when no rollback archive can be kept (insufficient free space) or always as an explicit typed confirmation step, with rollback copy noted when present.
- Deleting backups, audit log, or saved reports (confirm dialog, no typed name needed for single report; backups maybe confirm dialog naming file and size).
- Running an input script (confirmation without typed name, but states taps, swipes, and text can send messages, buy items, or delete data and cannot be undone).

## 4. Threat model and abuse cases

Assumptions: Android app sandbox and SELinux hold for unprivileged apps; the user's root manager is trusted to prompt for root and run the requested command as root; Clopsie's app signing key and app-private storage are uncompromised; the device is single-user primary profile in v1. A rooted device's root-capable malware is outside the boundary.

| # | Threat / abuse case | Concrete scenario | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| 1 | Malicious paired Link peer or PC agent | Paired PC sends a crafted `link` or `agent-bridge` message that asks to disable a package, run input, or export app data | Link and Agent Bridge protocols have no bridge verbs. Only local app code can open the bridge socket. All mutations require local UI plan/apply. No exported activity or deep link starts plans. Link cannot reach the abstract socket with app UID. | Compromised Clopsie app process is inside the trust boundary; treat as same UID. |
| 2 | Malicious local app connects to broker | Another app discovers `clopsie-su-bridge-v1-...` in `/proc/net/unix` and connects, sends requests, or binds the name first to impersonate the broker | `SO_PEERCRED` UID must equal allowlisted Clopsie UID before reading payload; rejected with no reply. New connections closed after session authenticates. Random socket name plus mutual HMAC handshake with app-private launch secret blocks name squatting and fake broker. Config file 0600 checked and unlinked. | A local app with the same UID (none unless app shares UID) or a compromised app process can connect. |
| 3 | Stale broker after uninstall or update, UID reuse | Clopsie is uninstalled or updated; old root broker keeps running; later another app gets the same UID and connects | Broker exits when the single client connection closes, app dies, or 30 s startup timeout expires. App update kills app process, closing socket. Broker process lifecycle tied to session, not boot. Config expiry 60 s. Allowlist UID resolved against `org.clopsie.app` when possible. | If broker hangs, user can stop it in root manager; root manager could keep a zombie if kernel-level hang, outside app control. |
| 4 | Confused deputy via exported component, intent, or overlay | Another app launches a Clopsie screen or draws an overlay over the confirm button to make the user approve disabling a critical app | Power tools screens and BridgeService are not exported; no deep links into plan/apply; plan summary lists exact targets and before/after; confirm button uses touch-filtering on obscured windows (`setFilterTouchesWhenObscured` equivalent via AndroidView or FLAG_WINDOW_IS_OBSCURED check) and the app avoids sensitive actions from View intents. Confirmation dialogs are Material 3 modal with clear destructive styling. | Determined overlay/tapjacking on OEM ROMs is not fully preventable; blocklist stops critical targets regardless of consent. |
| 5 | TOCTOU between plan display and apply | User approves disabling package X while Settings or an OTA changes its state; or app changes state between broker check and command | Broker stores expected `before` at plan time and re-reads under mutation lock before apply; digest binds plan; TTL 120 s; one-time use. If mismatch, abort `STALE_STATE`, audit, require re-plan. Post-verify live state and record actual in journal/audit. | External system change can still occur between broker read and command; post-verify and restore list make outcome visible, and no silent claim of success. |
| 6 | TOCTOU in backup/restore | App writes files while tar reads; archive contains `../` or symlink; symlink swap under staging or app restart during restore | Force-stop app and verify stopped before backup and before restore swap. Broker-generated include list excludes special files and symlinks. `TarGuard` scans archive before extraction, rejects absolute paths, `..`, links, devices, FIFOs, entries outside `<package>/`, and oversized archives; extract to fresh root-only staging directory; validate staging; swap under mutation lock; chown to current appId; verify ownership and SELinux context; rollback archive on failure. | App data captured while app stopped is consistent for most apps; apps with external/shared data (excluded v1) may lose out-of-sandbox state. |
| 7 | Kill switch race with in-flight action | User taps Stop while a batch disable or restore is executing or a plan is pending | All mutations and shutdown use the same mutation lock; shutdown sets `KILLED` first, revokes plans, then kills child process groups. Request that acquired the lock finishes current item and audits it (or is killed before launch); plan tokens unusable afterward. App clears in-memory plans immediately. Journal pending entries reconciled on next start. | One in-flight item may complete just before kill and remains in Restore list; UI says stopping does not undo applied changes. |
| 8 | Raw shell injection or argument confusion | UI text, package name, op name, or path containing spaces, quotes, `;`, newline, `$(...)`, or leading `-` reaches a command | Closed opcode registry, typed validation, allowlisted package/existence check, direct argv via ProcessBuilder, no shell string for operations, numeric bounds, text charset filter and `%s` encoding. Leading `-` rejected by regex for packages/permissions/ops; paths derived by broker. | Device binaries such as `pm` or `appops` might themselves parse args unusually; validation restricts shape and tests on A03 cover each builder. |
| 9 | Fake or spoofed root prompt / silent root grant | Malicious app triggers Clopsie start with root already granted without user knowing; or user confuses another app's prompt | Bridge starts only from local UI tap; not exported, no boot receiver, no background trigger; persistent foreground notification visible while active; audit records start with backend UID. Su prompt comes from user's root manager; Clopsie can't authenticate prompt UI, so UI copy says approve only Clopsie's bridge start. | A malicious app with its own root grant is outside scope. |
| 10 | Audit or redaction leak | Secrets or typed passwords end up in audit/exported logs; malicious app reads audit files; tampering hides actions | App-private storage not exported; allowBackup false; redaction before write; typed text never logged; input text absent; exports explicit and redacted; hash chain detects casual edits; report root can alter local files. | Regex redaction can miss novel secret formats; users should preview exported reports; root can rewrite audit. |
| 11 | Backup or report exfiltration | Backup contains tokens/session cookies; report exported to cloud by user; backup file copied by another app | Backups and reports live in app-private filesDir; no network code path; share only via explicit user tap and FileProvider URI grant; no cloud or Link auto-send in v1. | User may share sensitive data intentionally; UI warns that backups contain app secrets and are not encrypted beyond device storage encryption. |
| 12 | Screen capture black frames used to mislead user | User enables screen-off recording expecting capture while display is off; app silently saves black video | Feature is not offered as working. UI states honest limit and alternatives. If black/frozen capture is ever detected, report warning in result, never claim success. Locking stops MediaProjection on Android 15 QPR1+ and must be surfaced through existing `onStop` handling. | OEM-specific behaviors vary; copy stays version-agnostic and honest. |
| 13 | Accessibility service abuse | Input script uses accessibility to read or type into other apps, or runs unattended in background | Accessibility path is limited to executing the user-confirmed script (dispatchGesture, ACTION_SET_TEXT); no tree scraping in this feature; foreground notification with Stop; stops if screen off or rotation changes; no scheduled or remote trigger; audited actions without text. | Accessibility permission itself is broad; user grants it in system Settings and can revoke. |
| 14 | Resource exhaustion / DoS | Malicious local app spams socket connects; huge logcat or dumpsys output fills storage; backup fills disk; input script loops | Connection rate cap, max 2 sockets, handshake timeout, frame caps. Command output caps, report caps, line truncation. Backup pre-checks size and free space with margin, caps archive size, leaves 512 MiB free. Input script max 100 steps and 120 s. Audit rotation cap. | Root-owned operations can still consume CPU during large backup until kill switch; progress and stop available. |

## 5. Power panel design (UX, Compose)

### 5.1 Skill and system basis

Applied `$ui-ux-pro-max` with local dataset queries (stack `jetpack-compose`, domains `ux`):

- `jetpack-compose` stack rules found and applied: pure stateless composables with hoisted state; single source of truth via `StateFlow`; `collectAsStateWithLifecycle`; `LazyColumn` with stable keys for package and app lists instead of a scrollable `Column`; one scroll container per screen (sub-screens own their list, hub is a separate screen); semantic labels and `Modifier.semantics` for icon controls; centralized Material 3 theme tokens; flat layout, `Row`/`Column` over nested wrappers.
- UX guidelines found and applied: confirmation dialogs before destructive or irreversible actions; confirmation messages after success; color is never the only indicator (use text labels and icons with status pills); text contrast at least 4.5:1 via Material 3 color roles.
- Queries that returned no database match: "destructive confirmation undo batch" and "dialog alert confirmation" for `jetpack-compose` had 0 rows. Used the UX-domain confirmation guidance and standard Material 3 `AlertDialog` patterns explicitly labeled as general guidance for those cases.

Applied `$design-taste-frontend` as taste bar without its web gate or browser tooling:

- One system: reuse `ScreenColumn`, `SectionCard`, `StatusPill`, `ChoiceChips`, `MessageText`, Material 3 shapes, typography, and color roles. No new card styles or ad hoc colors.
- Real content and plain copy: each screen says what the action does, what it affects, and how to undo it. No hype, no filler, no fake stats.
- Hierarchy: one primary action per screen (Start bridge, Apply changes, Restore all), destructive action visually secondary until confirmed but clearly marked with text.
- Accessibility: 48dp touch targets, semantic labels on icon buttons, status pills carry text not only color, dialogs keep focus and error text, reduced motion respected by existing theme, large text wraps.

Applied `$ponytail-audit` to this design itself; findings and resolutions are in section 7.

### 5.2 Navigation and layout

Keep the existing 5-tab shell. Add a `Power tools` entry inside Settings ("Power tools" card with status `Off` / `Bridge active` / `Kill switch used`). Tapping opens a full-screen `PowerPanelScreen` sub-route with back navigation. This avoids a sixth bottom navigation item and keeps power features out of everyday recording flow.

Screens (one route sealed interface, saved with `rememberSaveable`; no new navigation dependency needed):

1. `Gate`: power-user warning and acknowledgement, shown only until acknowledged.
2. `Hub`: bridge card and kill switch at top, then a vertical list of feature cards (Debloat, Permissions, App-ops, Network, Backup and restore, Logs and crashes, Input automation, Recording note, Root detection helper, Audit log, Restore lists). Each card shows availability pill for current backend (`Ready`, `Needs root`, `No bridge`). Disabled cards open a short explanation screen with a fix action (Start bridge or use root) instead of dead taps.
3. Sub-screens, each a separate `LazyColumn` with max width 880dp, top app bar with back, and no nested scrolling:
   - `PackagePicker` reused by Debloat, Permissions, App-ops, Network, Backup, Logs filter. Shows search field, filter chips (User apps / System apps / All; Disabled state), list rows with app label, package name, checkbox/radio. Default filter is `User apps`, except Debloat defaults to `System apps`. Selection always starts at zero. Stable key package name. Details loaded lazily on open, not for every row.
   - Feature screens listed per feature below.
   - `Restore lists`: grouped by feature and batch, each entry shows target, change (`Disabled -> Enabled`), timestamp, state (`Applied`, `Restored`, `Conflict`), per-item Undo and feature-level "Restore all". Conflict entries show current value and require new confirmation.
   - `Audit log`: newest first, filter chips (`All`, `Changes`, `Denied`, `Kills`, `Reads`), detail dialog, `Export` button.
   - `Root detection helper`: report-only screen.

Compose component recommendations:

- `BridgeCard`: `ElevatedCard` container; `StatusPill` for state; backend label with UID; primary `Button("Start bridge")` or two explicit buttons when both backends are available (`Start with root (su)`, `Start with Shizuku (shell)`), plus `Button` with error container colors `Stop bridge` when active. Show last error text inline. Starting state disables buttons and shows progress text with cancellable stop.
- `KillSwitchBar`: sticky row above hub list when active: pill `Bridge active · Root (UID 0)` and `OutlinedButton("Stop bridge")` styled with error content; accessible label "Stop bridge and cancel pending actions".
- `ConfirmPlanDialog`: `AlertDialog` with title, scrollable summary (targets, `Before` / `After`, effects, warnings), checkbox for "I understand this cannot be undone" only where applicable, typed `OutlinedTextField` for destructive confirmation, `TextButton("Cancel")`, `Button("Apply changes")` disabled until valid. For input scripts, separate `ConfirmScriptRun`.
- `SuccessSnackbar` / inline `MessageText`: brief success message after apply ("Disabled 3 apps. Restore entry saved."), and errors stay inline on the screen, not snackbar-only.
- Selection and empty states: empty selection shows disabled primary action and helper text "Select at least one app." No select-all-default; "Select all visible" only explicit and never includes safety-blocked rows (they stay unchecked with a `Blocked` pill).
- Progress: linear progress for backup/restore with bytes done, current package, and Stop button; indeterminate for listing.

### 5.3 Power-user gate and bridge copy

Gate screen:

- Title: `Power tools`
- Body: "Power tools use a privileged bridge to change device settings: disabling apps, changing app permissions and app-ops, restricting background data, scripted taps and typing, and with root, backing up and restoring app data. A wrong change can break apps, hide system settings, or erase app data. Every change is logged. Reversible changes keep a restore entry."
- Checkbox: "I understand these actions can break apps or lose data, and I choose every target myself."
- Primary button enabled after check: `Continue to Power tools`
- Secondary: `Not now`

Bridge card copy:

- Title: `Privileged bridge`
- Stopped subtitle: "The bridge is stopped. Clopsie cannot make privileged changes until you start it."
- Active subtitle: "The bridge runs only for this session. Root (UID 0) can read and change everything, including app data. Shell (UID 2000) can change packages, permissions, app-ops, network policy, logs, input, and recording, but cannot read app data."
- Buttons: `Start with root (su)`, `Start with Shizuku (shell)`, `Stop bridge`
- Recent error examples: "Root was not granted. Start again to prompt your root manager." "Shizuku is not ready. Open Shizuku, start the service, grant Clopsie permission, then try again." "The installed root manager blocked launching the bridge. No fallback was attempted."
- After kill switch: message "Bridge stopped. Pending actions were cancelled. Changes already applied are kept in Restore lists."

### 5.4 Feature 1: Batch debloat with restore list

Workflow:

1. Open `Debloat` from hub. If no bridge, explanation and `Start bridge` action.
2. `PackagePicker` lists apps, defaulting to the `System apps` filter because debloat usually targets preinstalled apps, with `User apps` and `All` chips available. Row shows label, package, enabled state, and `Blocked` pill for hard-blocked packages with reason accessible on tap ("Needed by Android or another app. Clopsie will not disable it."). No package selected by default.
3. Selection bar: `Disable N apps`. Tapping opens `ConfirmPlanDialog`: list of selected apps, before state (`Enabled` or `Default (enabled)`), after (`Disabled for you`), note "Disabled apps stay installed and can be re-enabled from Restore lists. Disabling can break the app and apps that rely on it. You can undo this." Blocked rows are excluded before dialog and listed as skipped.
4. Apply via plan/apply. Result shows per-item success/failure and updates list. Restore entry saved.

Safety blocklist (`PackageSafety.kt`, pure):

- Hard blocklist (never overridable): `org.clopsie.app`; `android`; `com.android.systemui`; `com.android.settings`; `com.android.phone`; `com.android.server.telecom`; `com.android.shell`; `com.android.packageinstaller`; `com.google.android.packageinstaller`; `com.android.permissioncontroller`; `com.google.android.permissioncontroller`; `com.android.providers.settings`; `com.android.providers.media`; `com.android.providers.media.module`; `com.android.providers.telephony`; `com.android.providers.contacts`; `com.android.providers.userdictionary`? (soft); `com.android.providers.downloads` (soft); network stack family `com.android.networkstack`, `com.android.networkstack.tethering`, `com.android.networkstack.permissionconfig`, `com.android.tethering`; `com.android.bluetooth`; `com.android.nfc`; `com.android.keychain`; `com.android.certinstaller`; `com.android.wifi.resources` and OEM Wi-Fi/telephony packages matched by prefix families `com.android.networkstack*`, `com.android.providers.telephony*`, `com.samsung.android.networkstack*`? Better implementation rule: exact list plus prefix families for system core (`com.android.systemui`, `com.android.settings`, `com.android.providers.settings`, `com.android.permissioncontroller`, `com.android.packageinstaller`, `com.google.android.permissioncontroller`); plus dynamic guards.
- Dynamic hard guards evaluated by broker at plan and apply time: current default HOME launcher package(s); current default input method package (and all enabled IMEs if only one enabled would remain); default SMS app? (may break SMS); active device admin packages (`dpm list`); enabled accessibility services packages; always-on VPN app; any package sharing Clopsie's UID? None. If a guard matches, target is blocked with specific reason ("This is your current launcher. Disabling it can leave you without a home screen.").
- Soft blocklist (requires warning + typed package name in addition to normal confirm): WebView providers (`com.google.android.webview`, `com.android.webview`, Trichrome), Google Play Services (`com.google.android.gms`), Play Store, keyguard/System UI OEM equivalents not in exact list (any package with `SYSTEM` flag that has a launcher activity? No, too broad; soft list explicit), `com.android.documentui`, `com.google.android.setupwizard`, OEM gallery/camera? Keep soft list explicit and minimal. Soft-blocked rows show `Careful` pill and typed confirmation in dialog.
- Note in UI: disabling does not free storage, and OTA updates can re-enable packages. Restore list shows exact saved state.

Restore list behavior:

- One-tap `Restore all` on Debloat restore entries builds a plan; broker re-reads each package state. Entries whose current state is still our applied disabled state are restored with the exact undo command from section 3.2. Entries later changed outside Clopsie become `Conflict` with "Restore anyway" option showing current vs saved.
- After restore command, verify via `pm list packages -d --user 0` / `dumpsys package`; mark restored only when verified. Success message "Restored 3 apps to their previous state."

### 5.5 Feature 2: Permission firewall

Workflow:

1. `Permissions` screen uses `PackagePicker` to choose one app. App detail shows runtime permission rows from `permissions.get` parse: permission name, plain label, current state (`Allowed` / `Denied`), flags badge (`Don't ask again` for user-fixed, `Managed by policy` for policy-fixed), and explanation from `PermissionCatalog` ("Camera: lets the app take photos and record video while it is in use." / "Revoking stops camera access and Android may close the app. The app can ask again unless it is marked Don't ask again.").
2. Multi-select rows, zero selected. Bottom bar `Grant N` / `Revoke N` or mixed selection produces a plan with each item and its before/after. Non-editable rows (policy-fixed, system-fixed, not in runtime section) have checkbox disabled and a text reason.
3. Confirm dialog lists permissions and effects. Note: "Revoking a permission stops the app and can make it crash or lose background features. You can undo this from Restore lists."
4. Apply: broker runs `pm revoke`/`pm grant --user 0`, then aligns `user-set` and `user-fixed` flags to apply the change and saved flags to restore. Verify by re-parsing. Journal entry per permission.

`PermissionCatalog.kt` covers at least CAMERA, RECORD_AUDIO, fine/coarse/background location, contacts read/write, call log, phone state/call phone, SMS read/send/receive, calendar, body sensors, activity recognition, media read permissions (images/video/audio and legacy storage), POST_NOTIFICATIONS, nearby Wi-Fi/Bluetooth permissions. Unknown permission text: "No plain-language description for this permission yet. Granting gives the app this runtime permission."

### 5.6 Feature 3: App-ops and background network

Two tabs or sections inside `App control` sub-screen: `App-ops` and `Background network`.

App-ops:

1. Choose app via `PackagePicker`. `appops.get` returns raw modes. Screen shows curated ops first, grouped `Camera and microphone`, `Location`, `Clipboard and usage`, `Other`. Each row: op title, raw op token small text, current mode `ChoiceChips` (`Default`, `Allow`, `Foreground only`, `Ignore`, `Deny` where catalog allows), effect text ("Ignore: the app receives empty results instead of camera or microphone access. Deny: the app gets a SecurityException and may crash."). Unknown ops shown under collapsed `Other reported ops (read-only)` with raw name and mode, no edit control in v1.
2. Changing modes marks rows as pending; primary button `Review N changes` opens plan dialog with before -> after modes and effects. Apply via plan/apply, journal stores raw before mode and target form. Restore list can revert; verify read-back.
3. Broker chooses package or UID target form from the catalog (privacy ops like camera, microphone, location are UID-scoped; others per package) and checks read-back effective mode. If device reports no change, broker reverts and returns `UNSUPPORTED_OP` with message "This Android build did not accept the change for this app." No false success.

Background network:

1. Top card `Data Saver (device-wide)`: switch reflecting `cmd netpolicy get restrict-background`, subtitle "Blocks background data on metered networks for most apps. Does not block Wi-Fi or foreground data." Toggling opens a confirm plan saying it affects all apps; undo via journal.
2. App list section: choose app, show three states in `ChoiceChips` or radio: `Default`, `Restrict background data` (blacklist), `Allow in Data Saver` (whitelist). Explanation: "Restrict background removes this app's background data access on metered networks. Allow in Data Saver lets this app use background metered data even when Data Saver is on." Shows current list membership (including conflict state if both). Apply plan removes/adds lists to reach target and saves both original membership booleans. Restore returns exact original bits.
3. Summary card "What this affects": metered background data only; foreground use, Wi-Fi, and OEM-specific restrictions are not controlled here. No silent changes; no default targets.

### 5.7 Feature 4: App data backup and restore (root only)

Availability: if broker UID != 0, screen is visible but read-only explanation: "App data backup needs root (UID 0). The shell bridge cannot read other apps' private data. Start the bridge with root to use this." No dead checkboxes.

Backup flow:

1. `Backup` screen: app picker (user apps first; system apps allowed if explicit). Multi-select zero default. Each row can show data size on detail load, not for all rows at once.
2. For each selected package, broker plan reads package versionCode, appId, running state, and estimates data size (regular files in `/data/user/0/<pkg>` and `/data/user_de/0/<pkg>`, excluding `cache`, `code_cache`, `lib`). App checks free space in `filesDir` with margin (512 MiB) and max archive limit (4 GiB). If insufficient, dialog states needed and available and blocks.
3. Confirmation lists "Backup N apps. Clopsie will force-stop each app while copying its data. Data is saved only in Clopsie's private storage and can be shared or deleted later. Backups can contain passwords and session tokens; protect your device." Apply.
4. Broker force-stops app (`am force-stop --user 0 <pkg>`), verifies not running, builds include list (dirs and regular files only; skip symlinks, sockets, FIFOs, devices; skip `cache`, `code_cache`, `lib`), runs fixed tar argv `tar --selinux --numeric-owner -czf - -C <fixed parent> --null -T <listfile>` streaming over `B` frames. App writes `.part`, computes SHA-256, verifies final hash and size from broker, renames atomically, stores `BackupMeta` with package, versionCode, appId, userId, createdAt, archive size, sha256, uncompressed estimate, root SELinux context, backend UID. Broker hashes the same bytes and reports in `transfer.complete`. Failure deletes `.part`.
5. Root context captured with `ls -Zd` / xattr via broker; manifest written alongside backup in `BackupStore`, not inside the archive.

Restore flow:

1. Select backup entry and `Restore`. Require package installed (`pm list packages`); show version comparison. If current version differs, warn: "This backup is from version X; installed version is Y. Restoring data across versions can crash the app." Continue requires typed package name.
2. Broker method `restore.apply` (root only): app streams archive. Broker writes to fresh root-only staging dir `/data/local/tmp/clopsie-restore-<random>` (`0700`), checks size and SHA-256 against requested meta. `TarGuard` reads the gzip+tar stream headers and rejects: non-regular/non-dir entry types, absolute paths, any `..` segment, entries not under `<pkg>/`, names with NUL/newline, size exceeding cap, too many entries. Only after validation, extracts with `tar -xzf archive -C staging --selinux --numeric-owner` (feature requires `--selinux` support; broker probes tar and fails with clear message if missing). Broker validates staging contains no links/devices and no paths outside staging, then checks free space for rollback snapshot and staging swap.
3. Force-stop app, verify stopped. Save rollback snapshot of current `/data/user/0/<pkg>` and `/data/user_de/0/<pkg>` if free space allows (automatic undo entry); if not, show irreversible warning and require typed confirmation before apply.
4. Under mutation lock: record journal pending with rollback info and live root contexts; clear target data dirs except `lib` symlink; move staged children into target; `chown -hR <current appId>:<current appId>`; labels restored from tar, then ensure root directory context matches live saved root context with `chcon` if needed; verify ownership, presence, root context, sample child context via `ls -Z`/xattr; on any failure restore rollback snapshot and report error. Do not auto-launch app. Audit result and journal applied with rollback archive id.
5. Manual undo from Restore list runs the same restore flow with the rollback archive (confirm dialog, typed package name).

Excluded in v1, stated in UI: APK itself, external app data under `/sdcard/Android/data` and `/media`, shared/other-user profiles, and app data that changes while app is force-stopped by system restart. Requires reinstall of same app before restore.

### 5.8 Feature 5: Logs and crash analysis

Flow:

1. `Logs and crashes` screen with two source cards: `Crash reports (dropbox)` and `Logcat`.
2. Crash reports: `Collect` button shows index of tags (`data_app_crash`, `data_app_anr`, `data_app_native_crash`, `system_app_crash`, `system_app_anr`, `SYSTEM_TOMBSTONE`, allowlisted tags only), optional app filter by package name appearing in entries, default latest entries topic; pull capped (512 KiB per tag, max 2 MiB total) with explicit `Truncated` notice if cap hit. System app crashes may not be reliably attributable to one package; UI says so.
3. Logcat: choose buffers (default `crash`, `main`, `system`), optional app filter. Broker resolves `pidof <pkg>`; if running uses `--pid=<pid>`; if not running, collects crash buffer and filters lines by package name and says filter is best-effort. Options for line count max 5000 and byte cap 4 MiB, time newest-first; show truncation.
4. Redaction runs while saving report: `Redactor.redactLine` per line, counts per category, line length cap. Report file in `filesDir/reports/` with metadata (source, filter, time range, bytes, redaction counts, backend). UI shows preview of redacted report and counts, `Share` and `Delete` buttons. Share uses FileProvider with explicit single-file grant; delete requires confirm. Audit logs collect, share, delete as read-only actions without content.
5. No background log capture and no automatic upload.

### 5.9 Feature 6: Input automation

Entry screen shows two backend cards: `Accessibility service` (recommended for text and Unicode, works without bridge; button opens system accessibility settings if not enabled) and `Privileged bridge (input command)` (requires active bridge; taps, swipes, ASCII text, navigation keys). User chooses one per run.

Script editor:

- Simple step list editor with `Add tap`, `Add swipe`, `Add text`, `Add key`, `Add wait`, reorder/remove, no arbitrary shell. Alternatively paste JSON; v1 requires in-app validation errors shown inline under the editor step. No import from external files in v1, no saved auto-run scripts.
- Limits enforced in UI and broker: max 100 steps, max 120 s total, wait 1..5 s, coordinates validated against current display size (`wm size` override if present else physical size), swipe duration 1..10 s, text max 200 chars and ASCII safe set on bridge path (Accessibility accepts Unicode).
- Confirmation dialog: lists count by step type and first few steps, warning "Scripted taps, swipes, and text act like real input. They can send messages, make purchases, change settings, or delete data, and they cannot be undone." Button `Run script` requires active confirmation. Stop if screen is off or locked before each step; stop and report if display size or rotation changes during run.

Running state:

- Foreground service `InputAutomationService` with persistent notification `Input automation running (3 of 8) · Stop`. In-app running screen shows current step, remaining count, elapsed, and large `Stop automation` button. Stop cancels scheduling immediately; broker kills any active `input` child PID it owns. On completion or stop, audit result; audit one entry per executed step with op type, coordinates or key, result, never text content.
- No Link/AI/PC trigger; no scheduled or background start; no automation when keyguard locked.

### 5.10 Feature 7: Screen-off recording (research and honest limit)

Research result:

- Android `MediaProjection` officially stops when the device locks, and on Android 15 QPR1+ screen projection automatically stops when the screen is locked. Android's documentation lists screen lock as a termination reason for the projection session and calls `MediaProjection.Callback.onStop()`; a stopped session cannot create another virtual display.
- With the physical display truly off, Android's compositor stops producing new frames for the default display. An app-owned MediaProjection virtual display mirroring it therefore records black frames, repeats the last frame, or stops updating. Recent scrcpy and Android issue reports show `cmd display power-off 0` (Android 15 shell) also stops mirroring updates for ordinary display mirroring; elevated shell-owned virtual displays can behave differently on some devices, and OEM features like Link to Windows use vendor integration not available to normal apps or this design.
- `screenrecord` via root or shell mirrors the default display through SurfaceFlinger, so it has the same limit: no true screen-off capture, and lockscreen capture is blocked. Device behavior varies by OEM and Android version, but none of it supports a reliable promise of screen-off recording.

Verdict: Clopsie does not implement true screen-off recording in the Power panel. It does not claim black frames are a recording.

UI design: in the Power tools hub, card `Screen-off recording` opens an explanation screen:

- Callout title: `Screen-off recording is not supported`
- Body: "When the display is off or the phone is locked, Android stops drawing new frames for screen capture. MediaProjection and root or Shizuku screenrecord then save black or frozen video, and Android 15 QPR1 and newer stop screen projection when the device locks. Clopsie will not pretend this works."
- Supported alternatives list:
  - `Keep the screen on and dim it`: "Keep the phone unlocked and lower brightness while recording. Clopsie's recorder shows a warning if projection stops."
  - `Record one app on Android 14 QPR2+`: "Android's capture prompt can record a single app window. That leaves out notifications and other apps, but the screen still must stay on and unlocked."
  - `Record content on a virtual display`: only for app content that the app itself renders into a virtual display surface (for example a future Clopsie content view or an app that opts in). Third-party apps cannot be mirrored into a virtual display without projection or elevated tooling; scrcpy-style shell mirroring is an external desktop tool, not a Clopsie phone feature.
- Button: `Open recording` (existing `RecordScreen`). No toggle, no hidden experimental screen-off flag in v1. A future research spike may test a shell-owned virtual display on the A03, but it is not promised and not part of #19 acceptance.

### 5.11 Root-detection compatibility helper (issue #20)

Purpose: help the user understand why another app might see root on their device. Report only. It never hides, hooks, spoofs, or claims the device is unrooted.

Signals to report (each row has status `Detected`, `Not detected`, or `Could not check`, evidence text, and what it means):

- `su` binary: existing `RootDetection.candidatePaths` and `findSu` (well-known paths plus `$PATH`). Note that `File.exists()` can return false on permission denied; probe stores blocked state if parent path stat throws security/IO error on measurable path.
- Root manager packages: Magisk (`com.topjohnwu.magisk`), KernelSU (`me.weishu.kernelsu`, `com.rifsxd.ksunext`), APatch (`me.bmax.apatch`), SuperSU (`eu.chainfire.supersu`). Requires manifest `<queries>` additions owned by Android session. Hidden or repackaged managers may not be visible; report says so.
- Mount traces: read `/proc/self/mountinfo` and `/proc/mounts`; look for `magisk`, `overlay` on system paths, `tmpfs` on `/sbin` or `/debug_ramdisk`, KernelSU/APatch traces. If read fails, status `Could not check (blocked)` not `Not detected`.
- Boot and build properties via read-only `getprop` (no shell string): `ro.boot.verifiedbootstate` (`orange`/`yellow` signal, `green` no signal, empty could not check), `ro.boot.flash.locked` (`0` signal), `ro.boot.vbmeta.device_state` (`unlocked` signal), `ro.debuggable` (`1` signal), `ro.secure` (`0` signal), `ro.build.tags` (`test-keys` signal), `ro.build.type` (`userdebug`/`eng` signal).
- Root state paths: `/data/adb`, `/data/adb/magisk`, `/data/adb/modules`, `/data/adb/ksu`, `/data/adb/ap`; report blocked separately from absent where distinguishable.

Boundaries to state plainly in UI and accept in design:

- Play Integrity and hardware-backed key attestation are out of reach for this project. Hardware attestation is signed by the device's secure hardware and verified by Google; no userspace helper can defeat it. Clopsie does not try.
- Root hiding is a cat-and-mouse game already served better by Magisk DenyList, Shamiko, or similar modules. Clopsie does not compete with them and does not toggle or script them.
- Clopsie never pretends the device is not rooted. There is no hide button, no property override, no package rename, no mount namespace change, no Zygisk or LSPosed module, no hooking.

UI copy:

- Screen title: `Root detection helper`
- Subtitle: `Report only. Clopsie cannot hide root and does not try to.`
- Intro card: `Apps and banking services check for root in different ways. This page lists the traces Clopsie can see on this device so you understand what may trigger those checks. Nothing here changes your device.`
- Signal list sections: `Root access`, `Root managers`, `Mounts`, `Boot and build state`, `Root storage paths`, each row with status pill and evidence.
- Honest limits card title: `What Clopsie cannot do`
- Honest limits body: `Play Integrity and hardware-backed attestation are verified by Google and the device's secure hardware. Clopsie cannot defeat them. Hiding root is an ongoing cat-and-mouse game that Magisk DenyList, Shamiko, or similar modules already handle better; Clopsie does not spoof properties, hide apps, or hook other apps.`
- Sandbox note: `Some checks are private to other apps or blocked by Android's sandbox. "Not detected" here does not mean another app sees a clean device.`
- Actions: `Refresh report`, `Copy report` (explicit share/copy, no automatic upload). No "Fix", "Hide", or "Bypass" actions.
- File recommendations: `privilege/RootExposureHelper.kt` (pure finding model and classification), `privilege/RootDetectionProbes.kt` (Android/ProcessBuilder probes with injectable readers for tests), `ui/power/RootDetectionHelperScreen.kt`. Manifest `<queries>` additions are for the Android session.

## 6. Remote and paired-caller separation

Link and Agent Bridge remain data/control protocols for their own features. No message type in `docs/contracts/link-v1.md` or `docs/contracts/agent-bridge-v1.md` maps to a bridge operation. If a future issue wants remote power actions, it requires a new contract, a separate design, and mandatory local on-screen confirmation; it must never bypass the plan/apply or audit path. v1 has no remote privileged action.

## 7. Ponytail audit of this design

What this design does: adds a user-started privileged broker and a reversible power-user panel to Clopsie on Android. Expected load assumed: one user, one device, one bridge session at a time, up to a few hundred installed packages, around a hundred app-ops per app, one backup or log stream at a time, audit of a few thousand entries.

Findings fixed in the design before commit:

1. **Existing direct `su -c` command API would become a shell injection surface if extended to power features** (`PrivilegeManager.runShell` accepts arbitrary strings). Fix in design: closed opcode registry with typed argv builders; new operations never call `runShell`; broker already holds privilege and does not re-run su per command. Existing recording migrates later.
2. **Existing stop command matches process name globally** (`pkill -INT screenrecord` can stop another app's recording). Fix: broker tracks its own child PIDs and signals only those; new bridge operations never use name matching.
3. **Abstract socket is connectable by any local app and name-squattable** (random name alone is not auth). Fix: `SO_PEERCRED` UID allowlist before reading, single allowlisted package UID, mutual HMAC handshake with launch secret that a squatter does not know, config file 0600 unlinked after read, single authenticated client and no reconnect.
4. **Stale root broker after app death or update could outlive the app** (UID reuse risk). Fix: broker exits when its single client disconnects, on startup timeout, and on config expiry; session secrets are memory-only.
5. **Check-then-act race between consent dialog and command** could act on stale state. Fix: server-side one-time plan with digest, TTL, expected before-state, re-read under mutation lock, stale rejection, post-read verification, audit.
6. **Audit write failure could leave an unlogged action.** Fix: audit intent and journal pending must be written and synced before execution; write failure aborts the action; pending entries reconciled on next start.
7. **Input automation text could leak passwords into audit/logs.** Fix: text is never logged; audit stores length and backend only; charset limit; `%` rejected; screen-off and rotation stop script.
8. **Restore path traversal, symlink swap, ownership or SELinux mismatch could corrupt data or break app launch.** Fix: TarGuard scan before extract, staging dir, reject links/devices/traversal, force-stop app, chown to current appId, preserve SELinux labels with tar `--selinux` and verify, automatic rollback snapshot when space allows, typed confirmation otherwise.
9. **Kill switch could be misread as undo.** Fix: UI copy says stopping does not undo applied changes; Restore lists remain; shutdown revokes plans and kills tracked children under the same mutation lock.
10. **Shizuku can be root-started, so labeling by launcher would misstate privilege.** Fix: broker probes effective UID and UI labels actual root vs shell; root-only features gate on detected UID 0.
11. **Screen-off recording would ship black frames as a fake feature.** Fix: not offered; honest notice and supported alternatives documented.
12. **Redaction regex can over-redact or miss secrets, and catastrophic backtracking could stall on log lines.** Fix: bounded line length 8 KiB, simple ordered rules, fixtures for each rule, truncation flags, preview with counts before share.
13. **Blocklist would miss launcher or IME on OEM builds if only static package names were used.** Fix: dynamic guards evaluated by broker at plan and apply (current HOME launcher, default IME, admins, accessibility, VPN), static core families, soft list with typed confirmation.
14. **Privacy/security ops in AppOps may be UID-scoped, so package-mode writes can silently not apply.** Fix: catalog target form (UID vs package), read-back effective mode verification, revert and report unsupported if unchanged.
15. **Backup streaming into app memory could OOM or fill storage.** Fix: stream over socket in bounded chunks, pre-check size and free space with 512 MiB margin, 4 GiB archive cap, write `.part` and atomic rename after SHA-256 match.

Lean scope decisions (avoid speculative code):

- No Room, DataStore, navigation library, or icon library additions; reuse SharedPreferences, JSON files, existing Compose components, and local route state.
- No HMAC plan tokens: broker-side random one-time plan map with TTL is enough because only the authenticated single client is accepted and plans die with the broker.
- No external app data, APK backup, multi-user selection, cross-app permission batch, background/scheduled automation, script file import, or remote triggers in v1.
- One broker implementation shared by root and Shizuku; no separate shell broker logic.

Missing tests required in implementation: pure JVM unit tests for command builders, protocol codec, handshake MAC, plan/apply state machine, redaction fixtures, journal restore and conflict logic, blocklist dynamic guards, TarGuard malicious archives, input script validation, and audit hash chain. Device tests on the A03 for both root and Shizuku shell sessions, kill switch during active child, app death cleanup, backup/restore with a test app (ownership and SELinux verified), black-frame limit behavior on lock/display off, accessibility input, and exported report redaction. Not tested locally in this docs-only session.

Residual risks/waivers:

- Root can tamper with audit and backups; accepted because root is the trusted administration boundary.
- Regex redaction is best-effort for unknown secret formats; UI preview and local-only storage limit exposure.
- OEM root managers may block `app_process` APK loading; treated as unsupported with a clear error, no raw shell fallback.
- External app data (`/sdcard/Android/data`) is not backed up in v1; documented in UI.

## 8. Implementation plan for the Android session

Order:

1. Pure models and tests: protocol framing/auth helpers, `OperationRegistry` metadata, `CommandBuilders`, parsers, `Redactor`, `PackageSafety`, `JournalStore` model, `TarGuard`, `InputScript` validation. All JVM unit tests, no Android dependencies where possible.
2. Broker process: `BrokerMain`, `BrokerServer`, `ProcessRunner`, `BrokerState`, audit writer, plan/apply, kill switch, root and Shizuku launch. Unit test pure parts; device test launch on A03.
3. App client and session: `BridgeClient`, `BridgeLauncher`, `SuShim`, `BridgeService` foreground notification, handshake, state flow.
4. Stores: `AuditStore`, `JournalStore`, `BackupStore`, `LogReportStore`, `PowerSettings`.
5. UI: Settings entry, gate, hub, bridge card, kill switch, package picker, restore list, audit log, then features in order Debloat, Permissions, App-ops and Network, Logs, Input automation, Recording notice, Root helper, Backup and restore (largest last).
6. Optional follow-up (separate issue): migrate existing `PrivilegedRecordingService` start/stop to the bridge to remove direct `su -c` and `pkill -INT screenrecord`.

Acceptance mapping from #19:

- Power-user gate with explicit warning and acknowledgement before any privileged action: section 5.3, `PowerSettings` ack version.
- No pre-granted system apps, no silent defaults, user chooses every target: selection starts empty in every feature; tests assert no default selection.
- Every action has undo or explicit irreversible confirmation: journal section 3; typed confirm for restore without rollback; script confirmation for input.
- Audit of every privileged action with redaction, export, kill switch: sections 2.7, 2.8, 5.2.
- Seven features: sections 5.4 to 5.10.
- Target validation, quoting, no shell interpolation, UID/allowlist at broker, no action without audit: sections 2.3, 2.5, 2.6, 2.7.
- Threat model and abuse cases: section 4.
- Tests for command building, restore state, kill switch (unit), plus A03 device tests: section 7 and section 8.

Acceptance mapping from #20: section 5.11. Root helper is report-only, clearly labeled, never pretend-rooted, states Play Integrity and hardware attestation cannot be defeated, points to Magisk DenyList/Shamiko rather than competing.

## 9. Open questions

1. On the A03 test device, does `pm default-state` exist and does it restore `enabled=0` exactly? If not, UI and journal will label `pm enable` fallback as "enabled (default-equivalent)".
2. Does the A03 root manager (Magisk, KernelSU, or APatch) allow `app_process` with the installed APK classpath to run `BrokerMain` under UID 0? If not, choose between a tiny native broker launcher and a UserService-only path for Shizuku plus root manager script, with a new design review.
3. Should the broker use Shizuku `UserService` now (more code, future-proof, recommended by Shizuku-API) or the existing pinned `newProcess` reflection for the first implementation and migrate later? Recommendation: `UserService` if the Android session can add the AIDL service cleanly; otherwise `newProcess` behind the same "launch `BrokerMain` with argv" interface.
4. Does the A03 toybox `tar` support `--selinux`, `--numeric-owner`, and `--null -T` with the expected argument order? If not, backup/restore is disabled with a clear message until the broker-side archive implementation replaces tar.
5. Should the existing privileged recording service migrate to the bridge in this implementation or a follow-up? Recommendation: follow-up to keep #19 scope bounded, while adding a guard note that old recording still uses direct su.
6. Should `Power tools` live as a Settings entry (recommended, keeps 5 tabs) or become its own tab? No product requirement forces a sixth tab.
7. Backup scope: confirm that excluding external `/sdcard/Android/data` and APK files is acceptable for v1, given the UI states it.
8. Audit retention and export format: 2 MiB x 3 files and JSONL/text share are proposed; adjust if the parent wants longer retention.

## 10. Research sources

- Android MediaProjection and lock behavior: https://developer.android.com/media/grow/media-projection
- Android 14 app screen sharing (single-app capture): https://developer.android.com/about/versions/14/features/app-screen-sharing
- Android Data Saver / `cmd netpolicy`: https://developer.android.com/develop/connectivity/network-ops/data-saver
- AOSP NetworkPolicyManagerShellCommand: https://android.googlesource.com/platform/frameworks/base/+/master/services/core/java/com/android/server/net/NetworkPolicyManagerShellCommand.java
- Android AppOpsManager modes and shell command: https://developer.android.com/reference/android/app/AppOpsManager and AOSP `core/java/android/app/AppOps.md`
- Android `LocalSocket.getPeerCredentials()` / `LocalServerSocket` (SO_PEERCRED): https://developer.android.com/reference/android/net/LocalSocket and `core/jni/android_net_LocalSocketImpl.cpp`
- Android runtime permission flags and `pm clear-permission-flags` / `set-permission-flags`: https://developer.android.com/about/versions/11/privacy/permissions and AOSP `PackageManagerShellCommand.java`
- Android `pm disable-user` enabled states (`dumpsys package` enabled= values): AOSP package manager shell docs and device references
- Android toybox tar `--selinux --numeric-owner`: https://android.googlesource.com/platform/external/toybox/+/master/toys/posix/tar.c
- Android logcat / Dropbox (`dumpsys dropbox --print`): https://developer.android.com/tools/logcat and AOSP DropBoxManagerService dump behavior
- Android `input` text encoding and key events: AOSP `InputShellCommand.java`, https://developer.android.com/tools/adb
- scrcpy screen-off and Android 15 display power behavior: https://github.com/Genymobile/scrcpy/blob/master/doc/device.md , https://issuetracker.google.com/issues/303565669 , https://github.com/Genymobile/scrcpy/issues/5530
- PhoneCast Android screen-off research (Android 15 QPR1 lock stops projection): https://github.com/bangfireball/PhoneCast_VR/blob/main/docs/android-screen-off.md
- Shizuku privilege difference (ADB UID 2000 vs root UID 0, UserService replaces newProcess): https://github.com/RikkaApps/Shizuku-API
- Root detection and attestation limits: https://developer.android.com/google/play/integrity/overview , https://developer.android.com/privacy-and-security/security-key-attestation , https://source.android.com/docs/security/features/verifiedboot/boot-flow
- Magisk DenyList and Shamiko roles: Magisk documentation and Android security handbook notes (DenyList mount namespace isolation; no hiding from TEE-signed attestation)
- Clopsie local contracts and code: `docs/contracts/link-v1.md`, `docs/contracts/agent-bridge-v1.md`, `android/app/src/main/java/org/clopsie/app/privilege/PrivilegeManager.kt`, `PrivilegeModels.kt`, `docs/decisions/android-ui-framework.md`
- Skills applied: `ui-ux-pro-max` (`data/stacks/jetpack-compose.csv`, `data/ux-guidelines.csv`), `design-taste-frontend`, `ponytail-audit`

## Parent decisions (2026-12-19)

1. Q1 `pm default-state`: probe on the A03 during implementation; if unsupported, save the exact prior enabled state (`pm list packages -d -u`) and restore with `pm enable` / `pm disable-user`.
2. Q2 `app_process` launch: keep the su shim behind a `BrokerLauncher` interface and probe on the A03. A native launcher or Shizuku `UserService` is a fallback, never a silent shell fallback.
3. Q3 Shizuku launch: keep the pinned `newProcess` reflection behind the launch interface for the first implementation; evaluate `UserService` later.
4. Q4 toybox tar flags: probe on the A03; degrade to supported flags and document reduced fidelity instead of guessing.
5. Q5 privileged recording migration: follow-up, not part of bridge v1.
6. Q6 navigation: Settings entry with a full-screen Power tools hub, not a sixth tab.
7. Q7 backup scope: v1 excludes external `/sdcard/Android/data` and APK files.
8. Q8 audit retention: 2 MiB x 3 JSONL with text export is sufficient.

## Claude security review triage (2026-12-19)

Source: `docs/reviews/su-bridge-claude-brief.md` run in the user's Claude web account. Claude fetched this document from GitHub. Decisions below supersede the named sections where they conflict.

| ID | Severity | Decision | Superseding change |
| --- | --- | --- | --- |
| C1 | High | Accepted | The launch secret, socket name, and expiry go on the broker's stdin (Shizuku stream or root ProcessBuilder stdin), never in a 0600 config file. The broker reads once and discards. Supersedes §2.2 steps 1/3/4 and the config details of Q3. |
| C2 | High | Accepted | The app is the only writer of `audit.jsonl` and `journal.json`. The broker sends an `intent` event and blocks for `intent.ack` (sent after fsync), then executes and sends `result`. Supersedes the broker-written journal in §2.2/§2.7. |
| C3 | High | Accepted | Kill switch sets a lock-free atomic flag first and kills tracked children immediately; `tryLock(2s)` only for the audit entry. Use a dedicated socket-reader thread. Launch children with `setsid` and kill the process group, or kill the PID plus `/proc` descendants. Add kill-during-restore to A03 tests. |
| C4 | High | Accepted | Set and verify ownership and labels in staging before touching the live dir. Swap by rename with a root-only `STATE` marker and startup recovery. Label verification is mandatory: refuse restore if it fails. Capture and restore `cache`/`code_cache` ownership. Supersedes the reduced-fidelity wording of Q4. |
| C5 | Medium | Device test | Test connecting to the shell-domain abstract socket from the app on the A03. If SELinux denies it, switch to inherited stdio transport with the same framing and HMAC. |
| C6 | Medium | Accepted | One broker-side `PackageSafety` check for every mutating op. Hard-block Clopsie itself, installed root managers, Shizuku, launcher/IME/dialer/SMS, and device admins. |
| C7 | Medium | Device test | Compare `/proc/self/ns/mnt` with `/proc/1/ns/mnt` at broker start. `nsenter` to the init namespace, or report `MOUNT_NS_ISOLATED` and disable backup/restore. |
| C8 | Medium | Device test | Gate features on `CapEff` plus a staging capability probe, not on UID 0. A non-zero tar exit or "Permission denied" means a failed backup. |
| C9 | Medium | Accepted | Suspend the target for the whole backup/restore, journal it, re-check `pidof` before the swap, and use no-clobber moves. |
| C10 | Medium | Accepted | Count decompressed bytes in the TarGuard pass and during extraction. A root `lstat` walk of staging is authoritative before any live change. |
| C11 | Medium | Accepted | Refuse to start unless `UserHandle.myUserId() == 0`; the broker also requires `uid / 100000 == 0`. |
| C12 | Medium | Accepted | State the trust boundary plainly: the bridge is a safety and audit layer, not isolation from the Clopsie UID. Lock `runShell` down to recording with constant commands before v1, and prevent Link/AI from depending on the privilege package. |
| C13 | Medium | Accepted | Use `android.util.AtomicFile` or an append-only fsynced journal, and derive the audit head from the last line. |
| C14 | Low | Waived, partial fix | Set `accessibilityDataSensitive` on Power screens and dialogs on API 34+. Residual tapjacking risk below 34 is documented. |
| C15 | Low | Accepted | Extend redaction: URL userinfo, `x-api-key`/`apikey`/`authorization`, JSON and escaped key forms, stateful PEM blocks, NFKC normalization, long base64/hex runs, possessive regexes, and an 8 KiB fuzz test. |
| C16 | Low | Accepted | Stream dropbox through a tail ring buffer with a truncation flag and longer timeout; run logcat per PID. |
| C17 | Low | Accepted | Apply the listed one-line fixes (exact package token parse, peercred-only rate cap, delete failed launch configs, absolute `/system/bin` paths in the shim, mark plans used before exec, warn that Keystore-wrapped restore data will not decrypt after reinstall). |

**Checked and believed sound by Claude:** mutual HMAC domain separation and nonce binding, constant-time compare, peercred-before-read, frame caps, command/argument building, the `input` charset and keycode allowlist, `pm path` equality, plan single-use/TTL/recheck, tracked-PID stop, the root-detection helper wording, the screen-off limit, and the shell rows in the privilege matrix.
