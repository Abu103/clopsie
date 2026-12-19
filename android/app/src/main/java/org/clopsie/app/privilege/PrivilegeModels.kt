package org.clopsie.app.privilege

import androidx.compose.runtime.Immutable

/**
 * Pure, JVM-testable models and helpers for the optional privileged recording
 * backends (Shizuku/Sui/compatible forks and direct root via `su`).
 *
 * Nothing in this file touches Android APIs, so command building, quoting,
 * status mapping, root `id` parsing, backend resolution and segment-chaining
 * decisions are covered by plain unit tests.
 */

/** Persisted user preference for which recording backend to use. */
enum class RecordingBackendPreference(
    val id: String,
    val label: String,
    val description: String,
) {
    AUTO(
        id = "auto",
        label = "Auto",
        description = "Shizuku when ready, then root when ready, otherwise MediaProjection.",
    ),
    MEDIA_PROJECTION(
        id = "media_projection",
        label = "MediaProjection",
        description = "The standard Android screen-capture flow, with optional microphone audio.",
    ),
    SHIZUKU(
        id = "shizuku",
        label = "Shizuku",
        description = "Privileged screenrecord through Shizuku/Sui or a compatible fork. No microphone track.",
    ),
    ROOT(
        id = "root",
        label = "Root (su)",
        description = "Privileged screenrecord through a root shell (`su`). No microphone track.",
    );

    val isPrivileged: Boolean
        get() = this == SHIZUKU || this == ROOT

    companion object {
        fun fromId(id: String?): RecordingBackendPreference =
            entries.firstOrNull { it.id == id } ?: AUTO
    }
}

/** A concrete backend that can actually record. */
enum class EffectiveBackend(
    val id: String,
    val label: String,
) {
    MEDIA_PROJECTION("media_projection", "MediaProjection"),
    SHIZUKU("shizuku", "Shizuku"),
    ROOT("root", "Root (su)");

    val isPrivileged: Boolean
        get() = this != MEDIA_PROJECTION

    companion object {
        fun fromId(id: String?): EffectiveBackend =
            entries.firstOrNull { it.id == id } ?: MEDIA_PROJECTION
    }
}

/**
 * Shizuku availability, detected only through the Shizuku binder API
 * (`Shizuku.pingBinder()` plus its permission calls), never by package name,
 * so Shizuku, Sui and compatible forks are all recognised.
 */
enum class ShizukuStatus(val label: String) {
    /** No binder has been received; Shizuku/Sui/a fork is not running or not installed. */
    NOT_DETECTED("Not detected"),

    /** A binder was received earlier in this process but is currently dead. */
    NOT_RUNNING("Not running"),

    /** The binder is alive but this app has not been granted Shizuku permission. */
    PERMISSION_NEEDED("Permission needed"),

    /** Binder alive and permission granted; privileged commands may run. */
    READY("Ready");

    val isReady: Boolean get() = this == READY
}

object ShizukuStatusMapping {
    /**
     * Map raw binder facts to a [ShizukuStatus].
     *
     * [binderSeenBefore] distinguishes "not running" (a binder arrived earlier
     * and then died) from "not detected" (no binder ever arrived this process).
     */
    fun map(
        binderAlive: Boolean,
        permissionGranted: Boolean,
        isPreV11: Boolean = false,
        binderSeenBefore: Boolean = false,
    ): ShizukuStatus = when {
        isPreV11 -> ShizukuStatus.NOT_RUNNING
        binderAlive && permissionGranted -> ShizukuStatus.READY
        binderAlive -> ShizukuStatus.PERMISSION_NEEDED
        binderSeenBefore -> ShizukuStatus.NOT_RUNNING
        else -> ShizukuStatus.NOT_DETECTED
    }
}

/** Root (`su`) availability. */
enum class RootStatusKind(val label: String) {
    UNKNOWN("Unknown"),
    NOT_FOUND("Not found"),
    NOT_ROOT("Found, but not root"),
    READY("Ready");

    val isReady: Boolean get() = this == READY
}

@Immutable
data class RootStatus(
    val kind: RootStatusKind = RootStatusKind.UNKNOWN,
    val suPath: String? = null,
    val detail: String? = null,
) {
    val isReady: Boolean get() = kind.isReady && suPath != null
}

object RootDetection {
    /** Well-known `su` locations, searched before falling back to `$PATH`. */
    val wellKnownSuPaths: List<String> = listOf(
        "/system/bin/su",
        "/system/xbin/su",
        "/sbin/su",
        "/system/su",
        "/vendor/bin/su",
        "/su/bin/su",
        "/data/local/su",
        "/data/local/bin/su",
        "/data/local/xbin/su",
    )

    /** Candidate `su` paths: well-known locations first, then each `$PATH` entry. */
    fun candidatePaths(pathEnv: String?): List<String> {
        val fromPath = pathEnv
            ?.split(':')
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            ?.map { entry -> if (entry.endsWith("/")) "${entry}su" else "$entry/su" }
            ?: emptyList()
        return (wellKnownSuPaths + fromPath).distinct()
    }

    /** First candidate for which [exists] is true, or null. */
    fun findSu(candidates: List<String>, exists: (String) -> Boolean): String? =
        candidates.firstOrNull { exists(it) }

    private val uidRegex = Regex("""(?:^|\s)uid=([0-9]+)""")

    /** Parse the numeric uid out of `id` output, or null if there is none. */
    fun parseUid(idOutput: String?): Int? {
        if (idOutput.isNullOrBlank()) return null
        return uidRegex.find(idOutput)?.groupValues?.getOrNull(1)?.toIntOrNull()
    }

    /** True when `su -c id` output proves a root shell, i.e. `uid=0`. */
    fun isRootIdOutput(idOutput: String?): Boolean = parseUid(idOutput) == 0
}

/** Backend resolution shared by the UI and the recording services. */
object BackendResolver {
    /**
     * Resolve the effective backend for a preference.
     *
     * AUTO prefers Shizuku, then root, then MediaProjection — the only case
     * allowed to fall back silently. An explicit SHIZUKU/ROOT preference
     * resolves to that backend only when it is ready, otherwise null, so the
     * caller can show an inline fix action instead of silently falling back.
     */
    fun resolve(
        preference: RecordingBackendPreference,
        shizukuStatus: ShizukuStatus,
        rootStatus: RootStatus,
    ): EffectiveBackend? = when (preference) {
        RecordingBackendPreference.AUTO -> when {
            shizukuStatus.isReady -> EffectiveBackend.SHIZUKU
            rootStatus.isReady -> EffectiveBackend.ROOT
            else -> EffectiveBackend.MEDIA_PROJECTION
        }
        RecordingBackendPreference.MEDIA_PROJECTION -> EffectiveBackend.MEDIA_PROJECTION
        RecordingBackendPreference.SHIZUKU ->
            if (shizukuStatus.isReady) EffectiveBackend.SHIZUKU else null
        RecordingBackendPreference.ROOT ->
            if (rootStatus.isReady) EffectiveBackend.ROOT else null
    }
}

/** POSIX single-quote quoting for one shell word. */
object ShellQuoting {
    fun quote(value: String): String =
        "'" + value.replace("'", "'\\''") + "'"

    fun join(args: List<String>): String = args.joinToString(" ") { quote(it) }
}

/** Builds `screenrecord` invocations and the privileged stop/copy commands. */
object ScreenrecordCommands {
    /** Per-invocation cap many Android builds enforce; chaining kicks in after this. */
    const val SEGMENT_MIN_MS = 60_000L

    /**
     * Per-invocation time limit in seconds. Android 13 rejects `0` with
     * "Time limit 0s outside acceptable range [1,180]", so ask for the
     * documented maximum explicitly and chain segments.
     */
    const val SEGMENT_SECONDS = 180

    data class Spec(
        val width: Int,
        val height: Int,
        val bitRateBps: Int,
        val outputPath: String,
    )

    fun buildArgs(spec: Spec): List<String> {
        require(spec.width > 0 && spec.height > 0) { "screenrecord size must be positive" }
        require(spec.bitRateBps > 0) { "screenrecord bit-rate must be positive" }
        require(spec.outputPath.isNotBlank()) { "screenrecord output path must not be blank" }
        return listOf(
            "screenrecord",
            "--size", "${spec.width}x${spec.height}",
            "--bit-rate", spec.bitRateBps.toString(),
            "--time-limit", SEGMENT_SECONDS.toString(),
            spec.outputPath,
        )
    }

    /** The same invocation as a single safely-quoted shell string (for `su -c`). */
    fun buildShell(spec: Spec): String = ShellQuoting.join(buildArgs(spec))

    // Stop commands, tried in order: pkill first, killall as fallback.
    val stopCommands: List<String> = listOf(
        "pkill -INT screenrecord",
        "killall -INT screenrecord",
    )

    fun buildCopyShell(sourcePath: String, destinationPath: String): String =
        "cp -- ${ShellQuoting.quote(sourcePath)} ${ShellQuoting.quote(destinationPath)}"

    fun buildRemoveShell(path: String): String =
        "rm -rf -- ${ShellQuoting.quote(path)}"

    fun buildMkdirShell(path: String): String =
        "mkdir -p -- ${ShellQuoting.quote(path)}"
}

object RecordingCommandPolicy {
    private const val GETEVENT_LIST = "/system/bin/getevent -pl 2>/dev/null"

    /**
     * C12: only the existing recording backend commands are accepted by
     * PrivilegeManager.runShell. Power panel operations never use this path.
     */
    fun isAllowed(command: String): Boolean {
        if (command == GETEVENT_LIST) return true
        val prefixes = listOf(
            "mkdir -p -- ",
            "test -s ",
            "rm -rf -- ",
        )
        for (prefix in prefixes) {
            if (command.startsWith(prefix)) {
                return isSingleQuotedWord(command.removePrefix(prefix))
            }
        }
        if (command.startsWith("cp -- ")) {
            val rest = command.removePrefix("cp -- ")
            val parts = splitQuotedWords(rest)
            return parts != null && parts.size == 2 && parts.all { isSingleQuotedWord(it) }
        }
        return false
    }

    fun isSingleQuotedWord(word: String): Boolean {
        if (word.length < 2 || !word.startsWith("'") || !word.endsWith("'")) return false
        val inner = word.substring(1, word.length - 1)
        val pieces = inner.split("'\\''")
        return pieces.none { it.contains('\'') }
    }

    /** Splits space-separated single-quoted shell words as produced by ShellQuoting.join. */
    fun splitQuotedWords(text: String): List<String>? {
        val words = ArrayList<String>()
        var index = 0
        while (index < text.length) {
            if (text[index] != '\'') return null
            val start = index
            index++
            var closed = false
            while (index < text.length) {
                val ch = text[index]
                if (ch == '\'') {
                    if (index + 3 < text.length && text[index + 1] == '\\' && text[index + 2] == '\'' && text[index + 3] == '\'') {
                        index += 4
                        continue
                    }
                    index++
                    closed = true
                    break
                }
                index++
            }
            if (!closed) return null
            words.add(text.substring(start, index))
            if (index < text.length) {
                if (text[index] != ' ') return null
                index++
                if (index == text.length) return null
            }
        }
        return words
    }
}

/**
 * Tracks remote `screenrecord` segments produced by the Shizuku backend so the
 * only copy is never deleted: the remote directory may be removed only after
 * every produced segment has a verified local copy. A failed copy leaves the
 * segment unverified, and the remote originals are kept.
 */
class RemoteSegmentLedger {
    private var produced = 0
    private var verified = 0

    @Synchronized
    fun onSegmentProduced() {
        produced += 1
    }

    @Synchronized
    fun onCopyVerified() {
        verified += 1
    }

    @Synchronized
    fun unverifiedSegments(): Int = (produced - verified).coerceAtLeast(0)

    @Synchronized
    fun canRemoveRemote(): Boolean = unverifiedSegments() == 0

    @Synchronized
    fun reset() {
        produced = 0
        verified = 0
    }
}

object SegmentDecisions {
    /**
     * True when a `screenrecord` process that ended on its own ran long enough
     * (>= 60s, i.e. it hit a per-invocation cap rather than failing instantly)
     * and the user has not asked to stop, so recording should chain into the
     * next segment instead of finishing.
     */
    fun shouldChain(segmentElapsedMs: Long, stopRequested: Boolean): Boolean =
        !stopRequested && segmentElapsedMs >= ScreenrecordCommands.SEGMENT_MIN_MS

    /** On-disk segment file name for a 1-based segment index. */
    fun segmentFileName(index: Int): String {
        require(index >= 1) { "segment index is 1-based" }
        return "recording-part-$index.mp4"
    }

    /**
     * Name a segment carries inside a Link recording bundle: part 1 is the
     * bundle's canonical `recording.mp4`, later parts keep their file name.
     */
    fun bundleMemberName(index: Int): String =
        if (index <= 1) "recording.mp4" else segmentFileName(index)
}
