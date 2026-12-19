package org.clopsie.app.bridge

import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.time.Instant
import org.clopsie.app.bridge.redact.Redactor
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.obj
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings

data class AuditActor(val pkg: String, val uid: Int, val pid: Int) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("pkg", pkg)
        put("uid", uid)
        put("pid", pid)
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): AuditActor = AuditActor(
            pkg = obj.optString("pkg") ?: "org.clopsie.app",
            uid = obj.optLong("uid")?.toInt() ?: 0,
            pid = obj.optLong("pid")?.toInt() ?: 0,
        )
    }
}

data class AuditConsent(val tier: String, val confirmed: Boolean) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("tier", tier)
        put("confirmed", confirmed)
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): AuditConsent = AuditConsent(
            tier = obj.optString("tier") ?: "reversible",
            confirmed = obj.optBoolean("confirmed") ?: false,
        )
    }
}

data class AuditDraft(
    val ts: String? = null,
    val session: String,
    val actor: AuditActor? = null,
    val backend: String,
    val brokerUid: Int,
    val op: String,
    val phase: String,
    val planId: String? = null,
    val journalId: String? = null,
    val target: JsonValue? = null,
    val before: JsonValue? = null,
    val after: JsonValue? = null,
    val consent: AuditConsent? = null,
    val result: String = "pending",
    val errorCode: String? = null,
    val message: String? = null,
    val durationMs: Long? = null,
    val extra: JsonValue? = null,
) {
    fun redacted(): AuditDraft = copy(
        target = target?.let { AuditRedaction.redactJson(it) },
        before = before?.let { AuditRedaction.redactJson(it) },
        after = after?.let { AuditRedaction.redactJson(it) },
        extra = extra?.let { AuditRedaction.redactJson(it) },
        message = message?.let { Redactor.redactStructured("message", it) },
        errorCode = errorCode,
        result = result,
        op = op,
        phase = phase,
        session = session,
        backend = backend,
        planId = planId,
        journalId = journalId,
    )

    fun toJson(): JsonValue.Obj = buildJson {
        ts?.let { put("ts", it) }
        put("session", session)
        actor?.let { put("actor", it.toJson()) }
        put("backend", backend)
        put("brokerUid", brokerUid)
        put("op", op)
        put("phase", phase)
        planId?.let { put("planId", it) }
        journalId?.let { put("journalId", it) }
        target?.let { put("target", it) }
        before?.let { put("before", it) }
        after?.let { put("after", it) }
        consent?.let { put("consent", it.toJson()) }
        put("result", result)
        errorCode?.let { put("errorCode", it) }
        message?.let { put("message", it) }
        durationMs?.let { put("durationMs", it) }
        extra?.let { put("extra", it) }
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): AuditDraft = AuditDraft(
            ts = obj.optString("ts"),
            session = obj.optString("session") ?: "s-unknown",
            actor = obj.optObject("actor")?.let { AuditActor.fromJson(it) },
            backend = obj.optString("backend") ?: "none",
            brokerUid = obj.optLong("brokerUid")?.toInt() ?: -1,
            op = obj.optString("op") ?: "unknown",
            phase = obj.optString("phase") ?: "result",
            planId = obj.optString("planId"),
            journalId = obj.optString("journalId"),
            target = obj.fields["target"],
            before = obj.fields["before"],
            after = obj.fields["after"],
            consent = obj.optObject("consent")?.let { AuditConsent.fromJson(it) },
            result = obj.optString("result") ?: "pending",
            errorCode = obj.optString("errorCode"),
            message = obj.optString("message"),
            durationMs = obj.optLong("durationMs"),
            extra = obj.fields["extra"],
        )
    }
}

data class AuditEntry(
    val v: Int,
    val seq: Long,
    val ts: String,
    val monoMs: Long,
    val session: String,
    val actor: AuditActor,
    val backend: String,
    val brokerUid: Int,
    val op: String,
    val phase: String,
    val planId: String?,
    val journalId: String?,
    val target: JsonValue?,
    val before: JsonValue?,
    val after: JsonValue?,
    val consent: AuditConsent?,
    val result: String,
    val errorCode: String?,
    val message: String?,
    val durationMs: Long?,
    val extra: JsonValue?,
    val prev: String,
    val hash: String,
) {
    fun withoutHash(): JsonValue.Obj = buildJson {
        put("v", v)
        put("seq", seq)
        put("ts", ts)
        put("monoMs", monoMs)
        put("session", session)
        put("actor", actor.toJson())
        put("backend", backend)
        put("brokerUid", brokerUid)
        put("op", op)
        put("phase", phase)
        planId?.let { put("planId", it) }
        journalId?.let { put("journalId", it) }
        target?.let { put("target", it) }
        before?.let { put("before", it) }
        after?.let { put("after", it) }
        consent?.let { put("consent", it.toJson()) }
        put("result", result)
        errorCode?.let { put("errorCode", it) }
        message?.let { put("message", it) }
        durationMs?.let { put("durationMs", it) }
        extra?.let { put("extra", it) }
        put("prev", prev)
    }

    fun toJson(): JsonValue.Obj {
        val base = withoutHash().fields.toMutableMap()
        base["hash"] = JsonValue.Str(hash)
        return JsonValue.Obj(base)
    }

    fun toLine(): String = Json.stringify(toJson())

    companion object {
        const val VERSION = 1
        val GENESIS_PREV: String = "0".repeat(64)

        fun parse(text: String): AuditEntry? = try {
            val obj = Json.parse(text).obj("audit")
            AuditEntry(
                v = obj.optLong("v")?.toInt() ?: VERSION,
                seq = obj.requireLong("seq"),
                ts = obj.optString("ts") ?: "",
                monoMs = obj.optLong("monoMs") ?: 0L,
                session = obj.optString("session") ?: "",
                actor = obj.optObject("actor")?.let { AuditActor.fromJson(it) } ?: AuditActor("", 0, 0),
                backend = obj.optString("backend") ?: "",
                brokerUid = obj.optLong("brokerUid")?.toInt() ?: -1,
                op = obj.optString("op") ?: "",
                phase = obj.optString("phase") ?: "",
                planId = obj.optString("planId"),
                journalId = obj.optString("journalId"),
                target = obj.fields["target"],
                before = obj.fields["before"],
                after = obj.fields["after"],
                consent = obj.optObject("consent")?.let { AuditConsent.fromJson(it) },
                result = obj.optString("result") ?: "",
                errorCode = obj.optString("errorCode"),
                message = obj.optString("message"),
                durationMs = obj.optLong("durationMs"),
                extra = obj.fields["extra"],
                prev = obj.optString("prev") ?: "",
                hash = obj.optString("hash") ?: "",
            )
        } catch (_: Exception) {
            null
        }

        fun hashWithout(obj: JsonValue.Obj): String = sha256Hex(Json.stringify(obj))

        fun seal(draft: AuditDraft, seq: Long, prev: String, monoMs: Long, nowMs: Long): AuditEntry {
            val redacted = draft.redacted()
            val ts = redacted.ts ?: Instant.ofEpochMilli(nowMs).toString()
            val base = buildJson {
                put("v", VERSION)
                put("seq", seq)
                put("ts", ts)
                put("monoMs", monoMs)
                put("session", redacted.session)
                put("actor", (redacted.actor ?: AuditActor("org.clopsie.app", 0, 0)).toJson())
                put("backend", redacted.backend)
                put("brokerUid", redacted.brokerUid)
                put("op", redacted.op)
                put("phase", redacted.phase)
                redacted.planId?.let { put("planId", it) }
                redacted.journalId?.let { put("journalId", it) }
                redacted.target?.let { put("target", it) }
                redacted.before?.let { put("before", it) }
                redacted.after?.let { put("after", it) }
                redacted.consent?.let { put("consent", it.toJson()) }
                put("result", redacted.result)
                redacted.errorCode?.let { put("errorCode", it) }
                redacted.message?.let { put("message", it) }
                redacted.durationMs?.let { put("durationMs", it) }
                redacted.extra?.let { put("extra", it) }
                put("prev", prev)
            }
            val hash = hashWithout(base)
            val baseJson = Json.stringify(base)
            val fullJson = baseJson.dropLast(1) + ",\"hash\":\"" + hash + "\"}"
            return parse(fullJson)!!
        }
    }
}

object AuditRedaction {
    private val protectedKeys = Redactor.auditProtectedKeys

    fun redactJson(value: JsonValue, key: String? = null): JsonValue = when (value) {
        is JsonValue.Str -> {
            if (key != null && key.lowercase() in protectedKeys) {
                value
            } else {
                JsonValue.Str(Redactor.redactStructured(key, value.value))
            }
        }
        is JsonValue.Arr -> JsonValue.Arr(value.items.map { redactJson(it, null) })
        is JsonValue.Obj -> JsonValue.Obj(
            LinkedHashMap<String, JsonValue>().apply {
                for ((fieldKey, fieldValue) in value.fields) {
                    put(fieldKey, redactJson(fieldValue, fieldKey))
                }
            },
        )
        else -> value
    }
}

data class AuditVerification(
    val ok: Boolean,
    val entries: Int,
    val brokenSeq: Long? = null,
    val reason: String? = null,
)

object AuditChainVerifier {
    fun parseLines(lines: List<String>): List<AuditEntry> =
        lines.mapNotNull { line -> line.trim().takeIf { it.isNotEmpty() }?.let { AuditEntry.parse(it) } }

    fun verify(entries: List<AuditEntry>): AuditVerification {
        if (entries.isEmpty()) return AuditVerification(true, 0)
        var prev = entries.first().prev
        var expectedSeq = entries.first().seq
        for ((index, entry) in entries.withIndex()) {
            if (entry.seq != expectedSeq) {
                return AuditVerification(false, entries.size, entry.seq, "expected seq $expectedSeq")
            }
            if (index > 0 && entry.prev != prev) {
                return AuditVerification(false, entries.size, entry.seq, "prev hash mismatch")
            }
            if (entry.prev.length != 64) {
                return AuditVerification(false, entries.size, entry.seq, "invalid prev hash length")
            }
            val recomputed = AuditEntry.hashWithout(entry.withoutHash())
            if (recomputed != entry.hash) {
                return AuditVerification(false, entries.size, entry.seq, "entry hash mismatch")
            }
            prev = entry.hash
            expectedSeq++
        }
        return AuditVerification(true, entries.size)
    }
}

class AuditLogFile(
    private val dir: File,
    private val maxBytes: Long = 2L * 1024 * 1024,
    private val rotations: Int = 2,
) {
    private val lock = Any()
    private val currentFile = File(dir, "audit.jsonl")

    fun fileFor(index: Int): File = if (index == 0) currentFile else File(dir, "audit.$index.jsonl")

    fun append(
        draft: AuditDraft,
        nowMs: Long = System.currentTimeMillis(),
        monoMs: Long = System.nanoTime() / 1_000_000,
    ): AuditEntry = synchronized(lock) {
        if (!dir.exists()) dir.mkdirs()
        val head = readHeadLocked()
        val seq = head.first + 1
        val prev = head.second
        val entry = AuditEntry.seal(draft, seq, prev, monoMs, nowMs)
        val bytes = (entry.toLine() + "\n").toByteArray(Charsets.UTF_8)
        if (currentFile.isFile && currentFile.length() > 0 && currentFile.length() + bytes.size > maxBytes) {
            rotateLocked()
        }
        FileOutputStream(currentFile, true).use { out ->
            out.write(bytes)
            out.flush()
            out.fd.sync()
        }
        entry
    }

    /** Head (seq, hash) is derived from the last valid line of the log, never a side file. */
    fun readHead(): Pair<Long, String> = synchronized(lock) { readHeadLocked() }

    private fun readHeadLocked(): Pair<Long, String> {
        for (index in 0..rotations) {
            val file = fileFor(index)
            if (!file.isFile) continue
            val lines = try {
                file.readLines(Charsets.UTF_8)
            } catch (_: Exception) {
                emptyList()
            }
            for (line in lines.asReversed()) {
                if (line.isBlank()) continue
                val parsed = AuditEntry.parse(line)
                if (parsed != null) return parsed.seq to parsed.hash
            }
        }
        return 0L to AuditEntry.GENESIS_PREV
    }

    private fun rotateLocked() {
        for (index in rotations downTo 1) {
            val source = fileFor(index - 1)
            val target = fileFor(index)
            if (!source.isFile) continue
            if (index == rotations && target.exists()) target.delete()
            if (target.exists()) target.delete()
            if (!source.renameTo(target)) {
                source.copyTo(target, overwrite = true)
                source.delete()
            }
        }
    }

    fun readAll(): List<AuditEntry> = synchronized(lock) {
        val result = ArrayList<AuditEntry>()
        for (index in rotations downTo 0) {
            val file = fileFor(index)
            if (!file.isFile) continue
            try {
                for (line in file.readLines(Charsets.UTF_8)) {
                    if (line.isBlank()) continue
                    AuditEntry.parse(line)?.let { result.add(it) }
                }
            } catch (_: Exception) {
                // Corrupt tail is surfaced by verifyAll; keep reading other files.
            }
        }
        result.sortBy { it.seq }
        result
    }

    fun verifyAll(): AuditVerification {
        val entries = readAll()
        val result = AuditChainVerifier.verify(entries)
        if (!result.ok) return result
        return result
    }

    fun exportTo(destination: File): Int {
        val entries = readAll()
        destination.parentFile?.mkdirs()
        destination.writeText(entries.joinToString("\n", postfix = if (entries.isEmpty()) "" else "\n") { it.toLine() })
        return entries.size
    }
}

fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    val out = StringBuilder(digest.size * 2)
    for (byte in digest) {
        val value = byte.toInt() and 0xFF
        out.append("0123456789abcdef"[value ushr 4])
        out.append("0123456789abcdef"[value and 0x0F])
    }
    return out.toString()
}

fun sha256Hex(text: String): String = sha256Hex(text.toByteArray(Charsets.UTF_8))
