package org.clopsie.app.privilege

enum class FindingStatus(val label: String) {
    DETECTED("Detected"),
    NOT_DETECTED("Not detected"),
    COULD_NOT_CHECK("Could not check"),
}

data class Finding(
    val section: String,
    val title: String,
    val status: FindingStatus,
    val evidence: String,
    val meaning: String,
)

data class SuProbeData(
    val foundPath: String?,
    val blockedPath: String? = null,
    val blockedEvidence: String? = null,
)

data class ManagerProbeData(
    val checked: Boolean,
    val installed: List<String> = emptyList(),
    val error: String? = null,
)

data class MountProbeData(
    val readOk: Boolean,
    val evidence: List<String> = emptyList(),
)

data class BootPropertyProbeData(
    val values: Map<String, String>,
    val errors: Set<String> = emptySet(),
)

data class RootPathProbeData(
    val path: String,
    val status: FindingStatus,
    val evidence: String,
)

data class RootExposureData(
    val su: SuProbeData,
    val managers: ManagerProbeData,
    val mounts: MountProbeData,
    val bootProperties: BootPropertyProbeData,
    val rootPaths: List<RootPathProbeData>,
)

/**
 * Pure, report-only classification of root-exposure signals. This helper never
 * hides, hooks, spoofs, or claims a device is unrooted.
 */
object RootExposureHelper {
    const val SECTION_ROOT_ACCESS = "Root access"
    const val SECTION_MANAGERS = "Root managers"
    const val SECTION_MOUNTS = "Mounts"
    const val SECTION_BOOT = "Boot and build state"
    const val SECTION_PATHS = "Root storage paths"

    val rootManagerPackages: Map<String, String> = linkedMapOf(
        "com.topjohnwu.magisk" to "Magisk",
        "me.weishu.kernelsu" to "KernelSU",
        "com.rifsxd.ksunext" to "KernelSU Next",
        "me.bmax.apatch" to "APatch",
        "eu.chainfire.supersu" to "SuperSU",
    )

    val bootProperties: List<String> = listOf(
        "ro.boot.verifiedbootstate",
        "ro.boot.flash.locked",
        "ro.boot.vbmeta.device_state",
        "ro.debuggable",
        "ro.secure",
        "ro.build.tags",
        "ro.build.type",
    )

    fun classifyBootProperty(name: String, value: String?): Pair<FindingStatus, String> {
        val trimmed = value?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "unknown") {
            return FindingStatus.COULD_NOT_CHECK to "Could not read $name (blocked or unavailable)."
        }
        return when (name) {
            "ro.boot.verifiedbootstate" -> when (trimmed.lowercase()) {
                "orange", "yellow" -> FindingStatus.DETECTED to "$name=$trimmed (bootloader unlocked or verification not enforcing)."
                "green" -> FindingStatus.NOT_DETECTED to "$name=green (verified boot state)."
                else -> FindingStatus.COULD_NOT_CHECK to "$name=$trimmed (unrecognized value)."
            }
            "ro.boot.flash.locked" -> when (trimmed) {
                "0" -> FindingStatus.DETECTED to "$name=0 (bootloader flash lock is off)."
                "1" -> FindingStatus.NOT_DETECTED to "$name=1 (flash locked)."
                else -> FindingStatus.COULD_NOT_CHECK to "$name=$trimmed (unrecognized value)."
            }
            "ro.boot.vbmeta.device_state" -> when (trimmed.lowercase()) {
                "unlocked" -> FindingStatus.DETECTED to "$name=unlocked."
                "locked" -> FindingStatus.NOT_DETECTED to "$name=locked."
                else -> FindingStatus.COULD_NOT_CHECK to "$name=$trimmed (unrecognized value)."
            }
            "ro.debuggable" -> when (trimmed) {
                "1" -> FindingStatus.DETECTED to "ro.debuggable=1."
                "0" -> FindingStatus.NOT_DETECTED to "ro.debuggable=0."
                else -> FindingStatus.COULD_NOT_CHECK to "ro.debuggable=$trimmed (unrecognized value)."
            }
            "ro.secure" -> when (trimmed) {
                "0" -> FindingStatus.DETECTED to "ro.secure=0."
                "1" -> FindingStatus.NOT_DETECTED to "ro.secure=1."
                else -> FindingStatus.COULD_NOT_CHECK to "ro.secure=$trimmed (unrecognized value)."
            }
            "ro.build.tags" -> when {
                trimmed.contains("test-keys", ignoreCase = true) || trimmed.contains("dev-keys", ignoreCase = true) ->
                    FindingStatus.DETECTED to "ro.build.tags=$trimmed."
                trimmed.contains("release-keys", ignoreCase = true) ->
                    FindingStatus.NOT_DETECTED to "ro.build.tags=$trimmed."
                else -> FindingStatus.COULD_NOT_CHECK to "ro.build.tags=$trimmed (unrecognized value)."
            }
            "ro.build.type" -> when (trimmed.lowercase()) {
                "userdebug", "eng" -> FindingStatus.DETECTED to "ro.build.type=$trimmed."
                "user" -> FindingStatus.NOT_DETECTED to "ro.build.type=user."
                else -> FindingStatus.COULD_NOT_CHECK to "ro.build.type=$trimmed (unrecognized value)."
            }
            else -> FindingStatus.COULD_NOT_CHECK to "$name=$trimmed."
        }
    }

    fun buildReport(data: RootExposureData): List<Finding> {
        val findings = ArrayList<Finding>()
        // Root access.
        findings.add(
            when {
                data.su.foundPath != null -> Finding(
                    SECTION_ROOT_ACCESS,
                    "su binary",
                    FindingStatus.DETECTED,
                    data.su.foundPath,
                    "A su binary exists at a well-known location or on PATH.",
                )
                data.su.blockedPath != null -> Finding(
                    SECTION_ROOT_ACCESS,
                    "su binary",
                    FindingStatus.COULD_NOT_CHECK,
                    data.su.blockedEvidence ?: "Access to ${data.su.blockedPath} is blocked by the app sandbox.",
                    "Android denied inspection of a path where su is commonly found. This is not proof either way.",
                )
                else -> Finding(
                    SECTION_ROOT_ACCESS,
                    "su binary",
                    FindingStatus.NOT_DETECTED,
                    "No su binary was found in the usual locations or on PATH.",
                    "Clopsie could not see a su binary. Some root setups hide or rename it.",
                )
            },
        )
        // Root managers.
        if (!data.managers.checked) {
            findings.add(
                Finding(
                    SECTION_MANAGERS,
                    "Root manager packages",
                    FindingStatus.COULD_NOT_CHECK,
                    data.managers.error ?: "Package visibility check failed.",
                    "Clopsie could not list installed packages.",
                ),
            )
        } else {
            for ((pkg, label) in rootManagerPackages) {
                val installed = pkg in data.managers.installed
                findings.add(
                    Finding(
                        SECTION_MANAGERS,
                        label,
                        if (installed) FindingStatus.DETECTED else FindingStatus.NOT_DETECTED,
                        if (installed) "Package $pkg is visible to Clopsie." else "Package $pkg is not visible to Clopsie.",
                        if (installed) {
                            "A known root manager package is installed."
                        } else {
                            "Hidden or repackaged managers may not be visible to other apps."
                        },
                    ),
                )
            }
        }
        // Mounts.
        if (!data.mounts.readOk) {
            findings.add(
                Finding(
                    SECTION_MOUNTS,
                    "Mount table",
                    FindingStatus.COULD_NOT_CHECK,
                    "Could not read /proc/self/mountinfo or /proc/mounts.",
                    "Mount inspection was blocked by the sandbox; this is not proof either way.",
                ),
            )
        } else if (data.mounts.evidence.isEmpty()) {
            findings.add(
                Finding(
                    SECTION_MOUNTS,
                    "Mount table",
                    FindingStatus.NOT_DETECTED,
                    "No Magisk, KernelSU, APatch, overlay-on-system or /sbin tmpfs traces were visible.",
                    "Clopsie did not see common mount traces. Other apps may check differently.",
                ),
            )
        } else {
            findings.add(
                Finding(
                    SECTION_MOUNTS,
                    "Mount table",
                    FindingStatus.DETECTED,
                    data.mounts.evidence.joinToString("\n"),
                    "Mount entries commonly associated with root solutions were visible to Clopsie.",
                ),
            )
        }
        // Boot and build properties.
        for (property in bootProperties) {
            val error = property in data.bootProperties.errors
            val value = data.bootProperties.values[property]
            val (status, evidence) = if (error && value == null) {
                FindingStatus.COULD_NOT_CHECK to "Could not read $property (blocked or unavailable)."
            } else {
                classifyBootProperty(property, value)
            }
            findings.add(
                Finding(
                    SECTION_BOOT,
                    property,
                    status,
                    evidence,
                    "Read-only build property.",
                ),
            )
        }
        // Root storage paths.
        for (path in data.rootPaths) {
            findings.add(
                Finding(
                    SECTION_PATHS,
                    path.path,
                    path.status,
                    path.evidence,
                    when (path.status) {
                        FindingStatus.DETECTED -> "A root solution directory exists at this path."
                        FindingStatus.NOT_DETECTED -> "This path was not present or not accessible as a root directory."
                        FindingStatus.COULD_NOT_CHECK -> "Access to this path was blocked; absence cannot be concluded."
                    },
                ),
            )
        }
        return findings
    }

    fun formatReport(findings: List<Finding>): String {
        val out = StringBuilder()
        out.append("Clopsie root detection helper (report only; Clopsie does not hide root)\n")
        var currentSection = ""
        for (finding in findings) {
            if (finding.section != currentSection) {
                currentSection = finding.section
                out.append('\n').append(currentSection).append('\n')
            }
            out.append("- ").append(finding.title).append(": ").append(finding.status.label)
            if (finding.evidence.isNotBlank()) out.append(" (").append(finding.evidence.replace('\n', ' ')).append(')')
            out.append('\n')
        }
        out.append("\nPlay Integrity and hardware-backed attestation cannot be defeated by Clopsie.\n")
        return out.toString()
    }
}
