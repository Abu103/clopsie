# SU bridge security review brief for Claude web

Purpose: independent security review of the Clopsie controlled SU bridge design and Power panel (issues #19, #20, #21). This file is self-contained and can be pasted into Claude web without repository access. No code changes happen in the review issue. The triage table at the end is for recording Claude's findings and decisions.

How to use:

1. Paste everything from "BEGIN BRIEF" through "END BRIEF" into Claude web.
2. Paste Claude's reply findings into the triage table in Part 2 or ask Claude to answer in that table shape.
3. Triage each finding into accept/fix issue, waive with reason, or test-needed.

# Part 1: Pasteable brief

BEGIN BRIEF

You are reviewing the security design of a privileged Android bridge ("SU bridge") in an open-source app called Clopsie (application ID `org.clopsie.app`, Apache-2.0, no telemetry). The app already has optional root and Shizuku screen recording. A new Power panel adds reversible debloat, a permission firewall, AppOps and background network controls, root-only app data backup/restore, log/crash collection, input automation, and a report-only root-detection helper.

The bridge is a long-lived privileged broker started only by explicit user action. It listens on a local socket and executes a closed set of structured operations for the app. It never accepts arbitrary shell commands from the client.

Review this design for concrete security failure cases and give the smallest fix for each. Focus on what can actually go wrong, not style. If something is fine, do not pad the answer. Assume Android app sandboxing and SELinux hold for unprivileged third-party apps, the user's root manager is trusted to grant root to Clopsie when the user approves, the app signing key and app-private storage are uncompromised, and the device is a single-user primary profile. Root malware is out of scope, but confused deputies, local malicious apps, paired-peer abuse, privilege escalation from the app UID, data loss, and audit gaps are in scope.

## 1. Architecture

Processes:

- App process: UID `u0_aXXX` (for example 10234), unprivileged. Contains Compose UI, `BridgeClient`, `BridgeService` (foreground service with persistent notification and Stop bridge action), stores, and Power panel screens.
- Broker process: separate process started with elevated identity. Root path: one `su` invocation runs a fixed shell shim, which `exec`s `app_process` with `CLASSPATH` set to the installed Clopsie base APK and main class `org.clopsie.app.bridge.broker.BrokerMain`. Shizuku path: app starts the same `BrokerMain` via Shizuku's privileged process API (UserService preferred, pinned `newProcess` reflection fallback) with argv array and env `CLASSPATH=<apk>`, `PATH=/system/bin:/system/xbin`. Broker probes its real UID and reports `Root (UID 0)` or `Shell (UID 2000)`; a root-started Shizuku can yield UID 0.
- No boot start, no background start, no exported components, no Link/AI/PC trigger. Start requires a local UI tap after a one-time power-user warning acknowledgement.

Session lifecycle:

1. App generates a 32-byte random launch secret and a 128-bit random abstract socket name `clopsie-su-bridge-v1-<32 hex>`.
2. App writes `filesDir/run/bridge-session-<nonce>.json` mode 0600 containing protocol version, socket name, secret base64, package `org.clopsie.app`, allowlisted UID (app's own `Process.myUid()`), userId, `expiresAtMs = now + 60s`.
3. App launches broker (root shim or Shizuku). Broker reads config, checks file owner equals allowlisted UID and mode has no group/other bits, checks expiry, unlinks config, binds `LocalServerSocket(name)`, waits up to 30s for app connection, otherwise exits.
4. App connects. Broker checks `SO_PEERCRED` via `LocalSocket.getPeerCredentials()`: `uid` must equal allowlisted UID before reading any payload; pid/gid recorded for audit. Broker also verifies `pm list packages -U --user <userId> org.clopsie.app` resolves to that UID when runnable.
5. Mutual HMAC-SHA256 handshake with the launch secret:
   - Broker sends `hello {protocol:1, sessionId, nonceB(base64 16 random bytes)}`.
   - Client sends `auth {nonceC(base64 16 random bytes), macC = HMAC-SHA256(secret, "clopsie-auth-v1|client|" + sessionId + "|" + nonceB + "|" + nonceC)}`.
   - Broker verifies `macC` with constant-time compare (`MessageDigest.isEqual`), replies `auth.ok {macB = HMAC-SHA256(secret, "clopsie-auth-v1|broker|" + sessionId + "|" + nonceB + "|" + nonceC)}` and `ready {protocol:1, sessionId, uid, gid, backend}`.
   - Client verifies `macB`; on failure disconnects and reports an error.
6. Exactly one authenticated connection per broker session. Once authenticated, new connections are closed. Handshake timeout 2s, max message 64 KiB JSON, max 1 MiB response outside streaming, max 4 accept attempts per second then backoff, max 2 concurrent sockets.
7. Framing: `kind:u8 | length:u32 big-endian | payload[length]`. `kind 'J'` UTF-8 JSON; `kind 'B'` binary chunks for backup/log streams (`transferId`, `seq`, payload). Unknown kind, oversized frame, invalid UTF-8/JSON closes connection.
8. When the client connection closes for any reason (app death, service stop, kill switch, socket error), broker enters shutdown: revoke plans, kill tracked child process groups, write audit if possible, exit. No reconnect to a dead broker session; new start requires new explicit tap.

Broker is pure JVM/Kotlin using public `android.net.LocalServerSocket` and `LocalSocket`, `ProcessBuilder`, `javax.crypto.Mac`, no Android `Context`.

## 2. Su shim source

The shim is Clopsie's own launcher wrapper only. It is not on PATH, does not replace system/Magisk `su`, and accepts no arbitrary command. App invokes `ProcessBuilder(su, "-c", shimCommand)` where `shimCommand` is built with POSIX single-quote quoting on each argument.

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

## 3. Command parsing and quoting

Rules:

- Closed `op` enum. Unknown op, unknown key, wrong type, or out-of-range value rejects the request.
- Broker never accepts a command string, shell fragment, path, or environment override from the client. Paths are derived from validated package names and fixed roots.
- Each op has a pure builder returning `List<String>`, run with `ProcessBuilder(argv)` (or Shizuku argv process API). No `sh -c` for any operation command.
- Validation:
  - Package: `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`, max 255, must exist in broker's cached `pm list packages -U --user 0` output.
  - User ID int 0..999; v1 primary user 0 only.
  - Runtime permission: `^android\.permission\.[A-Z0-9_]+$` and must be in that package's parsed runtime permissions.
  - App-op name: must be a token reported by `appops get` on the device and in the curated catalog.
  - UID for netpolicy: derived by broker from package, never from UI.
  - Coordinates ints within display bounds read by broker; durations 1..10000 ms; input script max 100 steps, max 120s, wait 1..5000 ms.
  - Bridge input text: printable ASCII `[A-Za-z0-9 .,@_:/+-]`, max 200 chars, spaces encoded as `%s`; `%`, newlines, NUL, non-ASCII rejected (Accessibility backend handles Unicode).
  - Key events allowlist only: BACK(4), HOME(3), ENTER(66), DEL(67), TAB(61), DPAD_UP/DOWN/LEFT/RIGHT/CENTER(19..23), APP_SWITCH(187). No POWER, SLEEP, WAKEUP, CALL, CAMERA.
  - App-op mode token: allow, ignore, deny, default, foreground.
  - Archive entries: validated before extraction (below).
- Processes: concurrent stdout/stderr drain, cap output 2 MiB for command ops, timeouts (reads 5s, mutations 20s), kill tracked process group on timeout or kill switch. Broker does not call `su` again per operation.
- Mutations serialized under one mutation lock; reads bounded to 2 workers.

Example builder and validator shape (proposed Kotlin, illustrative):

```kotlin
data class OpRequest(val op: String, val params: Map<String, String>)

sealed interface ValidationError { data class Bad(val code: String, val message: String) : ValidationError }

object PackageName {
    private val re = Regex("""^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$""")
    fun validate(raw: String, installed: Set<String>): ValidationError? =
        if (raw.length > 255 || !re.matches(raw)) ValidationError.Bad("BAD_PACKAGE", "Invalid package name")
        else if (raw !in installed) ValidationError.Bad("NOT_INSTALLED", "Package is not installed")
        else null
}

fun buildDisable(pkg: String): List<String> = listOf("pm", "disable-user", "--user", "0", pkg)
fun buildEnable(pkg: String): List<String> = listOf("pm", "enable", "--user", "0", pkg)
fun buildDefaultState(pkg: String): List<String> = listOf("pm", "default-state", "--user", "0", pkg)

fun buildPermission(perm: String, grant: Boolean, pkg: String): List<String> =
    listOf("pm", if (grant) "grant" else "revoke", "--user", "0", pkg, perm)

fun buildAppOps(pkg: String, op: String, mode: String, uidScoped: Boolean): List<String> =
    if (uidScoped) listOf("appops", "set", "--user", "0", "--uid", pkg, op, mode)
    else listOf("appops", "set", "--user", "0", pkg, op, mode)

fun buildNetPolicyWhitelist(uid: Int, add: Boolean): List<String> =
    listOf("cmd", "netpolicy", if (add) "add" else "remove", "restrict-background-whitelist", uid.toString())

fun buildInputTap(x: Int, y: Int): List<String> = listOf("input", "tap", x.toString(), y.toString())
fun buildInputText(encoded: String): List<String> = listOf("input", "text", encoded)
```

Operation registry v1:

- Reads: `packages.list` (`pm list packages -U`, `-d`, `-e`, `dumpsys package <pkg>`), `permissions.get` (`dumpsys package <pkg>`), `appops.get` (`appops get --user 0 <pkg>`), `netpolicy.get` (`cmd netpolicy get restrict-background`, `list restrict-background-whitelist`, `list restrict-background-blacklist`), `logs.dropboxIndex` (`dumpsys dropbox`), `logs.dropboxPrint` (`dumpsys dropbox --print <tag>` allowlisted tags), `logs.logcat` (`logcat -d -b <buffers> -t <n>` plus `--pid=<pid>`), `logs.pids` (`pidof <pkg>`).
- Mutations: `package.setEnabled` (disable-user/enable/default-state), `permission.set` (`pm grant/revoke` plus `pm set-permission-flags`/`clear-permission-flags --user 0 <pkg> <perm> user-set user-fixed`), `appops.set`, `netpolicy.setGlobal` (`cmd netpolicy set restrict-background true|false`), `netpolicy.setUid` (add/remove whitelist/blacklist UID).
- Input: `input.exec` from approved script plan only, `record.stopOwned` signals only broker-tracked child PID (never `pkill screenrecord`).
- Backup/restore (root only): `backup.create` uses broker-generated NUL-separated include list of dirs/regular files (skips symlinks/sockets/FIFOs/devices, excludes cache/code_cache/lib) and `tar --selinux --numeric-owner -czf - -C <fixed parent> --null -T <listfile>` streamed over binary frames. Restore streams archive to fresh root-only staging dir `/data/local/tmp/clopsie-restore-<random>` 0700, verifies size/SHA-256, scans tar headers with `TarGuard` before extraction (reject non-regular/non-dir, absolute paths, `..`, outside `<pkg>/`, NUL/newline names, oversized archives, too many entries), extracts with `tar -xzf archive -C staging --selinux --numeric-owner`, force-stops app, verifies stopped, saves rollback snapshot when free space allows, swaps data under lock, chowns to current appId, verifies ownership and SELinux contexts, rollback on failure.

## 4. Allowlist and consent

- Power-user gate: first opening Power tools requires checking an acknowledgement that actions can break apps or lose data. Stored ack version. Gate starts nothing.
- Bridge start: separate explicit tap, then root manager or Shizuku prompt. No boot/background/auto start.
- Consent tiers:
  - Read-only (lists, inspections, on-demand log/crash collection): tapping the feature button is consent for that capture; every call audited; no background capture and no persisted auto-consent.
  - Reversible mutation: plan-then-apply confirmation dialog listing exact targets, before values, after values, plain-language effects. Default selection empty.
  - Destructive/side effects (restore app data, input script): typed package-name confirmation (restore) or explicit script confirmation with cannot-be-undone warning (input).
- Plan/apply:
  - Client sends `plan {ops}`. Broker validates, takes mutation lock, reads live before-state, checks blocklists/capabilities, computes canonical digest over ops + before + sessionId, stores `planId` (random 128-bit) -> `{digest, before, expiresAt=now+120s, used=false, argvPlan}`, returns summary + before/after.
  - Client shows dialog. On confirm sends `apply {planId, digest, confirmText?}`. Broker requires ACTIVE state, plan exists/unused/unexpired, digest matches, backend capabilities still valid; re-reads live state under mutation lock, compares to stored before; on mismatch deletes plan, audits `stale_plan`, returns `STALE_STATE`; no state changed.
  - Broker revalidates again immediately before each item. Before executing: writes journal pending entry and append+fsync audit `intent`; if either write fails, do not execute. Executes, reads back live state, appends audit result, updates journal applied/failed. On hard failure stops remaining items and returns partial results; app keeps restore entries for changed items.
  - Plans are broker-memory only, single-use, 120s TTL, revoked on kill switch or disconnect.
- Trust boundary: broker cannot prove a human saw a dialog; it enforces plan, audit, state check, and local app UID. Power tools screens and services are not exported; no deep links or implicit intents reach plan/apply; Link, Agent Bridge, AI, and PC callers have no code path into `BridgeClient.plan/apply`. Confirm button checks obscured touches.

## 5. Audit log and redaction

Audit JSONL entry fields: v, seq, ts, monoMs, session, actor{pkg,uid,pid}, backend, brokerUid, op, phase(intent/result/plan/rejected/killed), planId, journalId, target, before, after, consent{tier,confirmed}, result, errorCode, durationMs, prev hash, hash (sha256 of canonical entry without hash). Append-only `filesDir/su-bridge/audit.jsonl`, max 2 MiB per file, current + 2 rotations, head hash in `audit-head.json`. Intent appended and `fd.sync()` before mutation. Redaction before serialization. Typed input text never logged (only `textLength` and backend). Secrets/launch secret/plan internals/raw payloads never logged. Backup audit logs package, size, sha256, counts; no file names or contents.

Redaction rules (line-oriented, max line 8 KiB, ordered):

- Authorization/bearer tokens and `password|passwd|pwd|secret|token|api_key|access_token|refresh_token|session_id|cookie` = value -> `[redacted]`.
- Known key shapes `sk-...`, `AIza...`, `ghp_...`, `xox[baprs]-...`, JWT `eyJ...` triples.
- Emails -> `[redacted-email]`.
- IPv4 and common IPv6 -> `[redacted-ip]`.
- Long phone/account digit runs (10-19 digits with common separators) -> `[redacted-number]`.
- URL query/fragment values -> `[redacted-query]`.
- `/storage/emulated/0/...` and `/sdcard/...` path tails -> `[redacted-path]`.
- Keep package names, permission names, app-op names, timestamps, error codes.

Logs/crash reports redacted line by line before saving to app-private `filesDir/reports/`; UI shows redaction counts; share only explicit user tap via FileProvider single-file grant; no upload. Audit export explicit user tap; export action itself audited. Audit hash chain detects casual edits only; root can rewrite files.

## 6. Race and TOCTOU analysis

- Plan dialog vs apply: plan stores expected before; broker re-reads under mutation lock at apply and before each item; mismatch -> STALE_STATE. TTL 120s, single use.
- External change after broker read: post-verify live state; journal stores actual; restore list shows conflicts; no silent success claim.
- Journal pending reconcile: broker crash between intent and result leaves pending journal entry; app reconciles on next start by reading live state, marks unknown if unreadable.
- Kill switch race: shutdown uses same mutation lock; sets KILLED, revokes plans, kills child groups. In-flight item that holds lock either finishes and audits or is killed before launch. App clears plans immediately.
- Backup/restore: app force-stopped and verified before backup and restore swap. Broker-generated include list excludes special files. TarGuard validation before extraction. Fresh staging dir, validate staging, swap under lock, chown current appId, verify context, rollback on failure. Restore applies only root; shell broker returns ROOT_REQUIRED.
- Input automation: validate coordinates against display size at start and before each step; abort if display size/rotation changes or screen is off/locked. Stop cancels schedule and kills broker-owned input child.
- AppOps: catalog chooses package vs UID target form; read back effective mode; if unchanged, revert and return UNSUPPORTED_OP.

## 7. Kill switch

`Stop bridge` in Power tools, hub, persistent notification, and running input automation screen. One tap, no confirmation dialog.

1. App sets local STOPPING, cancels UI coroutines, clears in-memory plans, stops input scheduling, marks pending journal entries for verification.
2. App sends `shutdown {reason:"kill_switch"}` if connected.
3. Broker acquires mutation lock, sets KILLED, rejects further requests, clears plans, terminates tracked child process groups (SIGTERM, SIGKILL after 2s), writes kill_switch audit entry with revoked plan count and killed process count, flushes audit, closes socket, exits.
4. If broker unresponsive within 3s, app closes socket and destroys BridgeService; broker sees EOF and runs shutdown. UI notes user can stop lingering root process in root manager.
5. App enters KILLED/STOPPED, removes notification. Start again requires explicit tap.

Guarantees: no pending plan executes after switch; no broker-started child continues after switch completes or kill failure is reported; no further requests accepted. Does not undo already-applied changes; UI links to Restore lists and says so.

## 8. Root vs Shizuku shell matrix

Broker probes effective UID and UI labels actual UID, not launcher. Shizuku started via ADB/wireless debugging gives UID 2000 (`shell`); Shizuku started via root can give UID 0.

| Feature | Root broker (UID 0) | Shizuku shell (UID 2000) | App alone |
| --- | --- | --- | --- |
| Start/stop bridge | Yes, one su prompt | Yes, Shizuku permission | n/a |
| Debloat pm disable-user/enable/default-state | Yes | Yes for normal packages; protected packages may refuse, report error | No |
| Permission firewall pm grant/revoke/flags | Yes runtime permissions; non-runtime not changed by pm | Same for runtime; OEM may restrict flags, report error | No |
| AppOps read/set | Yes | Generally yes for curated ops; some ops/OEM builds refuse, report unsupported | No |
| Background network cmd netpolicy | Yes | Generally yes; OEM may restrict, report error | No |
| Logcat/dropbox | Yes | Yes (shell has DUMP/log access); OEM may trim, report error | No |
| Input automation via input | Yes | Yes (shell holds inject permission) | AccessibilityService only |
| screenrecord start/stop own child | Yes | Yes | MediaProjection only |
| App data backup/restore | Yes | No (shell cannot read/write other apps' private data) | No |
| Screen-off recording | No | No | No |
| Root detection helper | Report only | Report only | Report only |

## 9. Root-detection helper boundaries (issue #20)

Report-only helper lists signals Clopsie can see: su binary paths/PATH, known root manager packages (Magisk, KernelSU, APatch, SuperSU; repackaged managers may be invisible), mount traces, boot/build properties (`ro.boot.verifiedbootstate`, `ro.boot.flash.locked`, `ro.boot.vbmeta.device_state`, `ro.debuggable`, `ro.secure`, `ro.build.tags`, `ro.build.type`), and root state paths (`/data/adb`, etc.). Blocked inspection is reported as `Could not check`, not `Not detected`. No hide/spoof/hook/DenyList automation. UI states plainly: Play Integrity and hardware-backed attestation cannot be defeated by Clopsie; hiding root is a cat-and-mouse game better served by Magisk DenyList, Shamiko, or similar modules; Clopsie does not compete with them and never pretends the device is not rooted.

## 10. Threat model summary

- Malicious paired Link/PC peer sends crafted messages: no bridge verbs in Link/Agent Bridge; only local UI initiates plans; no exported screens/deep links; socket requires app UID.
- Malicious local app: connects to abstract socket or squats name; blocked by SO_PEERCRED UID check before reading, mutual HMAC handshake with app-private secret, single session, rate limits.
- Stale broker after uninstall/update/UID reuse: broker exits on client disconnect, startup timeout, config expiry; no boot persistence.
- Confused deputy via intents/overlay: non-exported components, local confirm dialog with exact targets, obscured-touch filtering, safety blocklist.
- TOCTOU/races: covered in section 6.
- Shell/argument injection: closed opcode registry, typed validation, argv no-shell, strict text charset.
- Silent root start or fake prompt: start only from local tap, persistent notification, audit start; user's root manager owns prompt.
- Audit/redaction leak: app-private storage, allowBackup false, redaction before write, no typed text logged, explicit share, root can tamper residual.
- Data exfiltration via backup/report: local only, no network code path, explicit share warning.
- Screen-off fake capture: not offered; UI states honest limit; no black-frame claim.
- Accessibility abuse: script actions only, foreground notification and Stop, stops on screen off/rotation, no scheduled/remote trigger.
- Resource exhaustion: connection caps, output/report caps, backup free-space checks (512 MiB margin, 4 GiB archive cap), input script caps, audit rotation.

## 11. What to review

Please find concrete failure cases and the smallest fix for each. Prioritize real exploitable or data-loss bugs over hardening wishes. Areas I want challenged:

1. Socket identity and handshake: abstract socket squatting, `SO_PEERCRED` semantics, config file race or symlink attacks, UID resolution across users/work profiles, replay, nonce handling, HMAC canonicalization, secret lifetime and memory, PID reuse, single-connection assumptions, accept DoS.
2. Su shim and launch: argument validation bypasses, glob/case pattern weaknesses, APK path check bypass, `pm path` multi-line/split APK behavior, environment issues, symlink or TOCTOU between shim checks and `exec`, `app_process` CLASSPATH behavior, root manager quirks (Magisk/KernelSU/APatch), what happens if app process dies mid-start or broker never connects.
3. Command building and argument parsing: can any validated value still act as an option (leading dash) or confuse `pm`, `appops`, `cmd netpolicy`, `input`, `tar`, `dumpsys dropbox`, `logcat`, `pidof`, `am`, `chown`, `chcon`? Check package regex, permission regex, op token handling, `input text` `%s` encoding, spaces, locale, output parsing assumptions.
4. Allowlist and consent: can a non-UI path reach plan/apply, can plan digest be confused, TTL, reuse, state mismatch, partial batch failure, UI tapjacking, Shizuku/root-started UID mislabeling, exported component assumptions, backup restore confirmation.
5. Audit and redaction: missing sensitive fields, redaction bypasses (multiline secrets, base64, JSON escapes, Unicode, URLs, stack traces, file paths), regex DoS, log injection/forged lines, hash chain weaknesses, rotation/head races, fsync assumptions, export path traversal, FileProvider URI scope, storage exhaustion.
6. Races/TOCTOU: plan vs apply, external change, kill switch vs inflight op, journal crash windows, backup process restart, tar extraction, symlink swap, chown/chcon ordering, restore rollback, app restart during restore, input rotation/display change.
7. Kill switch: can a plan survive, can a child survive, can broker hang, what if AppOps/netpolicy/tar hangs, what if socket write blocks, what if the app process is killed, what if root manager started broker with different process group or daemonizes, notification action vs in-app action races.
8. Backup/restore: TarGuard parser correctness (PAX/GNU long names, sparse files, hardlinks, duplicate entries, trailing garbage, gzip bombs), staging dir symlink/race, SELinux label behavior with `tar --selinux`, chown/chcon failures mid-swap, free-space race, version mismatch, rollback reliability, permissions of backup files.
9. Privilege matrix and Android API assumptions: anything marked shell-doable that UID 2000 cannot actually do on modern Android (or OEM builds), anything root-only that is not, `pm default-state` availability, AppOps UID vs package target form, `cmd netpolicy` behavior, `input` from root, `dumpsys dropbox` output truncation/parsing, `pidof` multiple PIDs, screen-off/lock behavior of MediaProjection and screenrecord, Accessibility path risks.
10. Root-detection helper: false claims, probes that mislead because of sandbox EACCES, package visibility limits, wording that could imply hiding or bypassing.

## 12. Reply format

Return a short list of findings, most severe first. Each finding must use this exact table shape so it can be pasted into the triage table, and must include a concrete failure scenario (specific input, state, or sequence), severity (critical/high/medium/low), confidence (high/medium/low), and the smallest concrete fix (code or design change, ideally one or two sentences). Do not include generic best-practice advice without a concrete failure case. Do not propose a rewrite of the architecture unless you explain the failing case that requires it. If a claimed protection does not hold, say why with a concrete sequence. Also list anything you checked and believe is sound, in one short paragraph, so I do not re-review it blindly.

END BRIEF

# Part 2: Triage table for Claude's reply

Instructions for triage after pasting the brief into Claude web:

- Give each finding an ID `C1`, `C2`, and so on in the order received.
- Set Triage to one of `accept (fix issue)`, `accept (design edit)`, `waive (reason)`, `needs device test`, or `duplicate`.
- Link any GitHub issue created for a fix in Owner issue, for example `#NN`.
- Do not implement code in the review issue (#21). Code changes go to the Android session under a separate fix issue.

| ID | Severity | Area | Claude failure case (specific input/state/sequence) | Smallest fix | Triage | Owner issue / notes |
| --- | --- | --- | --- | --- | --- | --- |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |
|  |  |  |  |  |  |  |

Review status: brief prepared for user paste into Claude web. No API session or automated review was run. Triage rows are intentionally empty until the reply is pasted and triaged.

## Review checklist after paste

- [ ] Every accepted finding has a fix issue or a design edit note.
- [ ] Every waived finding states why it is out of scope, accepted residual risk, or covered elsewhere.
- [ ] Every device-dependent finding is added to the A03 test list in `docs/design/su-bridge.md` section 8.
- [ ] No finding was copied into code without an owner; #21 stays docs-only.

## Repository access for Claude (claude.ai cannot see local files)

Clopsie's repository is public: https://github.com/Abu103/clopsie (branch `main`). Fetch these links before reviewing, and do not assume any local file is available.

- Design under review: https://raw.githubusercontent.com/Abu103/clopsie/main/docs/design/su-bridge.md
- This brief: https://raw.githubusercontent.com/Abu103/clopsie/main/docs/reviews/su-bridge-claude-brief.md
- Link protocol: https://raw.githubusercontent.com/Abu103/clopsie/main/docs/contracts/link-v1.md
- Agent Bridge protocol: https://raw.githubusercontent.com/Abu103/clopsie/main/docs/contracts/agent-bridge-v1.md
- Privilege code: https://github.com/Abu103/clopsie/tree/main/android/app/src/main/java/org/clopsie/app/privilege
- Repo rules: https://raw.githubusercontent.com/Abu103/clopsie/main/AGENTS.md
- Related issues: https://github.com/Abu103/clopsie/issues/19 , https://github.com/Abu103/clopsie/issues/20 , https://github.com/Abu103/clopsie/issues/21

If a link returns 404, say so instead of guessing its content. Cite the file and section for every finding. Answer in the requested format: concrete failure cases, the smallest fix for each, and the filled triage table. Do not propose a fake-root or hiding mode.
