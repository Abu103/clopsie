package org.clopsie.app.privilege

import android.content.Context
import android.content.pm.PackageManager
import java.io.File
import java.nio.file.AccessDeniedException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
import java.util.concurrent.TimeUnit

/**
 * Android/ProcessBuilder probes for the report-only root helper. Readers are
 * injectable so classification is tested on the JVM without a device.
 */
class RootDetectionProbes(private val context: Context? = null) {
    fun collect(): RootExposureData = collect(
        statPath = ::defaultStat,
        readText = ::defaultRead,
        packageInstalled = ::defaultPackageInstalled,
        runGetprop = ::defaultGetprop,
    )

    fun collect(
        statPath: (String) -> RootPathProbeData,
        readText: (String) -> String?,
        packageInstalled: (String) -> Boolean?,
        runGetprop: (String) -> String?,
    ): RootExposureData {
        val su = probeSu(statPath)
        val managers = probeManagers(packageInstalled)
        val mounts = probeMounts(readText)
        val errors = LinkedHashSet<String>()
        val props = LinkedHashMap<String, String>()
        for (property in RootExposureHelper.bootProperties) {
            val value = try {
                runGetprop(property)
            } catch (_: Exception) {
                null
            }
            if (value == null) errors.add(property) else props[property] = value.trim()
        }
        val rootPaths = listOf(
            "/data/adb",
            "/data/adb/magisk",
            "/data/adb/modules",
            "/data/adb/ksu",
            "/data/adb/ap",
        ).map { path -> statPath(path) }
        return RootExposureData(
            su = su,
            managers = managers,
            mounts = mounts,
            bootProperties = BootPropertyProbeData(props, errors),
            rootPaths = rootPaths,
        )
    }

    private fun probeSu(statPath: (String) -> RootPathProbeData): SuProbeData {
        val candidates = RootDetection.candidatePaths(System.getenv("PATH"))
        var blocked: RootPathProbeData? = null
        for (candidate in candidates) {
            val result = statPath(candidate)
            when (result.status) {
                FindingStatus.DETECTED -> return SuProbeData(foundPath = candidate)
                FindingStatus.COULD_NOT_CHECK -> if (blocked == null) blocked = result
                FindingStatus.NOT_DETECTED -> Unit
            }
        }
        return SuProbeData(
            foundPath = null,
            blockedPath = blocked?.path,
            blockedEvidence = blocked?.evidence,
        )
    }

    private fun probeManagers(packageInstalled: (String) -> Boolean?): ManagerProbeData {
        val installed = ArrayList<String>()
        var checked = false
        var error: String? = null
        try {
            for (pkg in RootExposureHelper.rootManagerPackages.keys) {
                val result = packageInstalled(pkg)
                if (result == null) {
                    error = "Package visibility check was blocked for $pkg."
                } else {
                    checked = true
                    if (result) installed.add(pkg)
                }
            }
        } catch (error: Exception) {
            return ManagerProbeData(false, installed, error.message ?: "Package check failed.")
        }
        if (!checked && error != null) return ManagerProbeData(false, installed, error)
        return ManagerProbeData(true, installed, null)
    }

    private fun probeMounts(readText: (String) -> String?): MountProbeData {
        val mountInfo = readText("/proc/self/mountinfo")
        val mounts = readText("/proc/mounts")
        if (mountInfo == null && mounts == null) {
            return MountProbeData(readOk = false)
        }
        val evidence = ArrayList<String>()
        val combined = (mountInfo ?: "") + "\n" + (mounts ?: "")
        for (rawLine in combined.lines()) {
            val line = rawLine.trim()
            if (line.isEmpty()) continue
            val lower = line.lowercase()
            val trace =
                lower.contains("magisk") ||
                    lower.contains("kernelsu") ||
                    lower.contains("/data/adb/ksu") ||
                    lower.contains("apatch") ||
                    (lower.contains("tmpfs") && (lower.contains("/sbin") || lower.contains("/debug_ramdisk"))) ||
                    (lower.contains("overlay") && (
                        lower.contains(" /system") ||
                            lower.contains(" /vendor") ||
                            lower.contains(" /product") ||
                            lower.contains(" /odm") ||
                            lower.contains("/data/adb")
                        ))
            if (trace && evidence.size < 6) {
                evidence.add(line.take(240))
            }
        }
        return MountProbeData(readOk = true, evidence = evidence.distinct())
    }

    private fun defaultStat(path: String): RootPathProbeData {
        return try {
            val attrs = Files.readAttributes(File(path).toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            val type = if (attrs.isDirectory) "directory" else if (attrs.isRegularFile) "file" else "entry"
            RootPathProbeData(path, FindingStatus.DETECTED, "$path exists ($type).")
        } catch (_: NoSuchFileException) {
            RootPathProbeData(path, FindingStatus.NOT_DETECTED, "$path is not present.")
        } catch (_: AccessDeniedException) {
            RootPathProbeData(path, FindingStatus.COULD_NOT_CHECK, "$path is blocked by the app sandbox.")
        } catch (_: SecurityException) {
            RootPathProbeData(path, FindingStatus.COULD_NOT_CHECK, "$path is blocked by the app sandbox.")
        } catch (error: Exception) {
            val message = error.message ?: error.javaClass.simpleName
            if (message.contains("Permission denied", ignoreCase = true) || message.contains("EACCES")) {
                RootPathProbeData(path, FindingStatus.COULD_NOT_CHECK, "$path is blocked by the app sandbox.")
            } else {
                RootPathProbeData(path, FindingStatus.NOT_DETECTED, "$path could not be read: $message")
            }
        }
    }

    private fun defaultRead(path: String): String? = try {
        val file = File(path)
        if (!file.isFile || !file.canRead()) null
        else {
            val bytes = file.readBytes()
            if (bytes.size > 2 * 1024 * 1024) String(bytes, 0, 2 * 1024 * 1024, Charsets.UTF_8)
            else String(bytes, Charsets.UTF_8)
        }
    } catch (_: Exception) {
        null
    }

    private fun defaultPackageInstalled(packageName: String): Boolean? {
        val ctx = context ?: return null
        return try {
            ctx.packageManager.getPackageInfo(packageName, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        } catch (_: SecurityException) {
            null
        } catch (_: Exception) {
            null
        }
    }

    private fun defaultGetprop(name: String): String? {
        var process: Process? = null
        return try {
            process = ProcessBuilder("/system/bin/getprop", name).redirectErrorStream(true).start()
            val finished = process.waitFor(2000, TimeUnit.MILLISECONDS)
            if (!finished) {
                process.destroyForcibly()
                null
            } else {
                val bytes = process.inputStream.readBytes()
                if (bytes.size > 4096) String(bytes, 0, 4096, Charsets.UTF_8) else String(bytes, Charsets.UTF_8)
            }
        } catch (_: Exception) {
            try {
                process?.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
            null
        }
    }
}
