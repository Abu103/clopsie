package org.clopsie.app.bridge.commands

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.attribute.BasicFileAttributes
import org.clopsie.app.bridge.BridgeProtocolException

data class PackageUid(val packageName: String, val uid: Int?)

data class PackagePermissionState(
    val permission: String,
    val granted: Boolean,
    val flags: Set<String>,
) {
    val isPolicyFixed: Boolean get() = flags.any { it == "POLICY_FIXED" || it == "SYSTEM_FIXED" }
    val isUserFixed: Boolean get() = "USER_FIXED" in flags
    val isUserSet: Boolean get() = "USER_SET" in flags
}

data class PackageDetails(
    val packageName: String,
    val versionCode: Long?,
    val appId: Int?,
    val dataDir: String?,
    val enabled: Int?,
    val runtimePermissions: Map<String, PackagePermissionState>,
) {
    val isDisabled: Boolean get() = PackageDetailsParser.isDisabled(enabled)
}

data class AppOpEntry(val token: String, val mode: String)

object PackageDetailsParser {
    private val permissionRegex = Regex("^(android\\.permission\\.[A-Z0-9_]+):\\s*granted=(true|false)(?:,\\s*flags=\\[([^\\]]*)\\])?.*$")
    private val versionRegex = Regex("versionCode=(\\d+)")
    private val appIdRegex = Regex("appId=(\\d+)")
    private val dataDirRegex = Regex("dataDir=(\\S+)")
    private val enabledRegex = Regex("enabled=(\\d)")

    fun isDisabled(enabled: Int?): Boolean = enabled == 2 || enabled == 3 || enabled == 4

    fun parse(packageName: String, output: String): PackageDetails {
        val version = versionRegex.find(output)?.groupValues?.getOrNull(1)?.toLongOrNull()
        val appId = appIdRegex.find(output)?.groupValues?.getOrNull(1)?.toIntOrNull()
        val dataDir = dataDirRegex.find(output)?.groupValues?.getOrNull(1)
        val userIndex = output.indexOf("User 0:")
        val enabled = if (userIndex >= 0) {
            val section = output.substring(userIndex)
            // Prefer the enabled= token on the User 0 line itself; fall back to
            // the User 0 block only (never a later user or package section).
            val firstLine = section.substringBefore('\n')
            val nextUser = Regex("\\n\\s*User \\d+:").find(section, 1)?.range?.first ?: section.length
            enabledRegex.find(firstLine)?.groupValues?.getOrNull(1)?.toIntOrNull()
                ?: enabledRegex.find(section.substring(0, nextUser))?.groupValues?.getOrNull(1)?.toIntOrNull()
        } else {
            enabledRegex.find(output)?.groupValues?.getOrNull(1)?.toIntOrNull()
        }
        val permissions = LinkedHashMap<String, PackagePermissionState>()
        val lines = output.lines()
        var sectionIndent = -1
        var inRuntime = false
        var foundSection = false
        for (line in lines) {
            val trimmed = line.trim()
            val indent = line.indexOfFirst { !it.isWhitespace() }.let { if (it < 0) 0 else it }
            if (trimmed == "runtime permissions:") {
                inRuntime = true
                foundSection = true
                sectionIndent = indent
                continue
            }
            if (!inRuntime) continue
            if (trimmed.isEmpty()) continue
            if (indent <= sectionIndent) {
                inRuntime = false
                continue
            }
            val match = permissionRegex.matchEntire(trimmed)
            if (match != null) {
                val permission = match.groupValues[1]
                val granted = match.groupValues[2] == "true"
                val flags = match.groupValues[3]
                    .split('|')
                    .map { it.trim().uppercase() }
                    .filter { it.isNotEmpty() }
                    .toSet()
                permissions[permission] = PackagePermissionState(permission, granted, flags)
            }
        }
        if (!foundSection) {
            for (line in lines) {
                val trimmed = line.trim()
                val match = permissionRegex.matchEntire(trimmed) ?: continue
                val permission = match.groupValues[1]
                val granted = match.groupValues[2] == "true"
                val flags = match.groupValues[3]
                    .split('|')
                    .map { it.trim().uppercase() }
                    .filter { it.isNotEmpty() }
                    .toSet()
                permissions[permission] = PackagePermissionState(permission, granted, flags)
            }
        }
        return PackageDetails(
            packageName = packageName,
            versionCode = version,
            appId = appId,
            dataDir = dataDir,
            enabled = enabled,
            runtimePermissions = permissions,
        )
    }
}

object PackageListParser {
    /** Exact package token parse: matches the whole `package:<name>` token, never a prefix. */
    fun parse(output: String): List<PackageUid> {
        val result = ArrayList<PackageUid>()
        for (line in output.lines()) {
            val tokens = line.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (tokens.isEmpty()) continue
            val first = tokens[0]
            if (!first.startsWith("package:")) continue
            val pkg = first.removePrefix("package:")
            if (pkg.isEmpty()) continue
            val uid = tokens.drop(1)
                .firstOrNull { it.startsWith("uid:") }
                ?.removePrefix("uid:")
                ?.toIntOrNull()
            result.add(PackageUid(pkg, uid))
        }
        return result
    }

    fun installed(output: String): Set<String> = parse(output).map { it.packageName }.toSet()

    fun uidFor(output: String, packageName: String): Int? =
        parse(output).firstOrNull { it.packageName == packageName }?.uid

    fun exactPackagePresent(output: String, packageName: String): Boolean =
        parse(output).any { it.packageName == packageName }
}

object AppOpsParser {
    private val lineRegex = Regex("^\\s*([A-Za-z0-9_:]+):\\s*(allow|ignore|deny|default|foreground|off|errored|allow_if_watched)\\b", RegexOption.IGNORE_CASE)

    fun parse(output: String): Map<String, AppOpEntry> {
        val result = LinkedHashMap<String, AppOpEntry>()
        for (line in output.lines()) {
            val match = lineRegex.find(line) ?: continue
            val token = match.groupValues[1]
            val mode = match.groupValues[2].lowercase()
            val normalized = AppOpsCatalog.normalize(token)
            result[normalized] = AppOpEntry(token, mode)
            result.putIfAbsent(token.uppercase(), AppOpEntry(token, mode))
        }
        return result
    }

    fun entryFor(output: String, catalogOp: String): AppOpEntry? {
        val all = parse(output)
        val normalized = AppOpsCatalog.normalize(catalogOp)
        return all[normalized] ?: all.values.firstOrNull { AppOpsCatalog.normalize(it.token) == normalized }
    }
}

object NetPolicyParser {
    fun parseGlobalRestrictBackground(output: String): Boolean? {
        val lower = output.lowercase()
        if (lower.contains("restrict background") || lower.contains("restrict_background")) {
            val tail = lower.substringAfterLast(':')
            if (tail.contains("disabled") || tail.contains("false") || tail.trim() == "0") return false
            if (tail.contains("enabled") || tail.contains("true") || tail.trim() == "1") return true
        }
        val trimmed = lower.trim()
        if (trimmed.contains("disabled") || trimmed == "false" || trimmed == "0") return false
        if (trimmed.contains("enabled") || trimmed == "true" || trimmed == "1") return true
        return null
    }

    fun parseUidList(output: String): Set<Int> {
        val result = LinkedHashSet<Int>()
        for (line in output.lines()) {
            if (line.contains("restrict", ignoreCase = true) && !line.any { it.isDigit() }) continue
            val matches = Regex("\\b(\\d{3,9})\\b").findAll(line)
            for (match in matches) {
                val value = match.groupValues[1].toIntOrNull() ?: continue
                result.add(value)
            }
        }
        return result
    }
}

object PidofParser {
    fun parse(output: String): Set<Int> =
        Regex("\\b(\\d+)\\b").findAll(output).mapNotNull { it.groupValues[1].toIntOrNull() }.toSet()
}

object WmSizeParser {
    private val sizeRegex = Regex("(\\d+)\\s*x\\s*(\\d+)")

    fun parse(output: String): Pair<Int, Int>? {
        var physical: Pair<Int, Int>? = null
        var override: Pair<Int, Int>? = null
        for (line in output.lines()) {
            val match = sizeRegex.find(line) ?: continue
            val width = match.groupValues[1].toIntOrNull() ?: continue
            val height = match.groupValues[2].toIntOrNull() ?: continue
            if (width <= 0 || height <= 0) continue
            val lower = line.lowercase()
            if (lower.contains("override")) override = width to height
            else if (lower.contains("physical")) physical = width to height
        }
        return override ?: physical
    }
}

object ContextParser {
    private val contextRegex = Regex("u:object_r:[A-Za-z0-9_]+:s0(?::[A-Za-z0-9_,:.]+)?")

    fun parse(output: String): String? = contextRegex.find(output)?.value
}

object CommandBuilders {
    const val BIN_PM = "/system/bin/pm"
    const val BIN_APP_OPS = "/system/bin/appops"
    const val BIN_CMD = "/system/bin/cmd"
    const val BIN_DUMPSYS = "/system/bin/dumpsys"
    const val BIN_LOGCAT = "/system/bin/logcat"
    const val BIN_PIDOF = "/system/bin/pidof"
    const val BIN_INPUT = "/system/bin/input"
    const val BIN_AM = "/system/bin/am"
    const val BIN_TAR = "/system/bin/tar"
    const val BIN_CHOWN = "/system/bin/chown"
    const val BIN_CHMOD = "/system/bin/chmod"
    const val BIN_CHCON = "/system/bin/chcon"
    const val BIN_LS = "/system/bin/ls"
    const val BIN_RM = "/system/bin/rm"
    const val BIN_DF = "/system/bin/df"
    const val BIN_WM = "/system/bin/wm"
    const val BIN_GETPROP = "/system/bin/getprop"
    const val BIN_SETSID = "/system/bin/setsid"

    private val packageRegex = Regex("\\A[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+\\z")
    private val permissionRegex = Regex("\\Aandroid\\.permission\\.[A-Z0-9_]+\\z")
    private val appOpTokenRegex = Regex("^[A-Za-z][A-Za-z0-9_:]*$")
    private val modeRegex = Regex("^(allow|ignore|deny|default|foreground)$")
    private val propertyRegex = Regex("^[a-z0-9._-]+$")
    private val safePathChars = Regex("^[A-Za-z0-9_./-]+$")

    val dropboxTags: List<String> = listOf(
        "data_app_crash",
        "data_app_anr",
        "data_app_native_crash",
        "system_app_crash",
        "system_app_anr",
        "SYSTEM_TOMBSTONE",
    )

    val logcatBuffers: List<String> = listOf("crash", "main", "system")

    fun requirePackage(packageName: String) {
        require(packageName.length <= 255 && packageRegex.matches(packageName)) {
            "Invalid package name."
        }
    }

    fun requirePermission(permission: String) {
        require(PermissionCatalog.isValidName(permission) && permissionRegex.matches(permission)) {
            "Invalid permission name."
        }
    }

    fun requireAppOpToken(token: String) {
        require(token.length <= 128 && appOpTokenRegex.matches(token)) { "Invalid app-op token." }
    }

    fun requireMode(mode: String) {
        require(modeRegex.matches(mode)) { "Invalid app-op mode." }
    }

    fun requireSafePath(path: String) {
        require(path.isNotEmpty() && path.length <= 512 && path.startsWith("/") && safePathChars.matches(path)) {
            "Unsafe path."
        }
        require(!path.split('/').any { it == ".." || it == "." }) { "Unsafe path segment." }
    }

    fun requireTempPath(path: String) {
        requireSafePath(path)
        require(path.startsWith("/data/local/tmp/clopsie-")) { "Path must be in the broker temp area." }
    }

    fun pmListPackages(filter: String = "all"): List<String> {
        val base = mutableListOf(BIN_PM, "list", "packages", "-U", "--user", "0")
        when (filter) {
            "all" -> Unit
            "disabled" -> base.add("-d")
            "enabled" -> base.add("-e")
            "user" -> base.add("-3")
            "system" -> base.add("-s")
            else -> throw IllegalArgumentException("Unknown package filter.")
        }
        return base
    }

    fun pmListPackageUid(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "list", "packages", "-U", "--user", "0", packageName)
    }

    fun dumpsysPackage(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_DUMPSYS, "package", packageName)
    }

    fun pmDisableUser(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "disable-user", "--user", "0", packageName)
    }

    fun pmDisable(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "disable", "--user", "0", packageName)
    }

    fun pmDisableUntilUsed(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "disable-until-used", "--user", "0", packageName)
    }

    fun pmEnable(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "enable", "--user", "0", packageName)
    }

    fun pmDefaultState(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PM, "default-state", "--user", "0", packageName)
    }

    fun pmHelp(): List<String> = listOf(BIN_PM)

    fun pmGrant(packageName: String, permission: String): List<String> {
        requirePackage(packageName)
        requirePermission(permission)
        return listOf(BIN_PM, "grant", "--user", "0", packageName, permission)
    }

    fun pmRevoke(packageName: String, permission: String): List<String> {
        requirePackage(packageName)
        requirePermission(permission)
        return listOf(BIN_PM, "revoke", "--user", "0", packageName, permission)
    }

    fun pmSetPermissionFlags(packageName: String, permission: String, vararg flags: String): List<String> {
        requirePackage(packageName)
        requirePermission(permission)
        if (flags.isEmpty()) throw IllegalArgumentException("No flags supplied.")
        for (flag in flags) require(flag == "user-set" || flag == "user-fixed") { "Unsupported permission flag." }
        return listOf(BIN_PM, "set-permission-flags", "--user", "0", packageName, permission) + flags
    }

    fun pmClearPermissionFlags(packageName: String, permission: String, vararg flags: String): List<String> {
        requirePackage(packageName)
        requirePermission(permission)
        if (flags.isEmpty()) throw IllegalArgumentException("No flags supplied.")
        for (flag in flags) require(flag == "user-set" || flag == "user-fixed") { "Unsupported permission flag." }
        return listOf(BIN_PM, "clear-permission-flags", "--user", "0", packageName, permission) + flags
    }

    fun appOpsGet(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_APP_OPS, "get", "--user", "0", packageName)
    }

    fun appOpsSet(packageName: String, opToken: String, mode: String, uidScoped: Boolean): List<String> {
        requirePackage(packageName)
        requireAppOpToken(opToken)
        requireMode(mode)
        val base = mutableListOf(BIN_APP_OPS, "set", "--user", "0")
        if (uidScoped) base.add("--uid")
        base.add(packageName)
        base.add(opToken)
        base.add(mode)
        return base
    }

    fun netPolicyGetGlobal(): List<String> = listOf(BIN_CMD, "netpolicy", "get", "restrict-background")

    fun netPolicyListWhitelist(): List<String> =
        listOf(BIN_CMD, "netpolicy", "list", "restrict-background-whitelist")

    fun netPolicyListBlacklist(): List<String> =
        listOf(BIN_CMD, "netpolicy", "list", "restrict-background-blacklist")

    fun netPolicySetGlobal(restrictBackground: Boolean): List<String> =
        listOf(BIN_CMD, "netpolicy", "set", "restrict-background", restrictBackground.toString())

    fun netPolicySetUid(list: String, uid: Int, add: Boolean): List<String> {
        require(uid in 1..999_999) { "Invalid uid." }
        require(list == "restrict-background-whitelist" || list == "restrict-background-blacklist") {
            "Invalid netpolicy list."
        }
        return listOf(BIN_CMD, "netpolicy", if (add) "add" else "remove", list, uid.toString())
    }

    fun dropboxIndex(): List<String> = listOf(BIN_DUMPSYS, "dropbox")

    fun dropboxPrint(tag: String): List<String> {
        require(tag in dropboxTags) { "Dropbox tag is not allowlisted." }
        return listOf(BIN_DUMPSYS, "dropbox", "--print", tag)
    }

    fun logcat(lines: Int, buffers: List<String>, pid: Int?): List<String> {
        require(lines in 1..5000) { "Logcat line count out of range." }
        require(buffers.isNotEmpty() && buffers.all { it in logcatBuffers }) { "Unsupported logcat buffer." }
        val args = mutableListOf(BIN_LOGCAT, "-d")
        for (buffer in buffers.distinct()) {
            args.add("-b")
            args.add(buffer)
        }
        args.add("-t")
        args.add(lines.toString())
        if (pid != null) {
            require(pid > 0) { "Invalid pid." }
            args.add("--pid=$pid")
        }
        return args
    }

    fun pidof(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_PIDOF, packageName)
    }

    fun forceStop(packageName: String): List<String> {
        requirePackage(packageName)
        return listOf(BIN_AM, "force-stop", "--user", "0", packageName)
    }

    fun inputTap(x: Int, y: Int): List<String> {
        require(x >= 0 && y >= 0) { "Coordinates must be non-negative." }
        return listOf(BIN_INPUT, "tap", x.toString(), y.toString())
    }

    fun inputSwipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): List<String> {
        require(x1 >= 0 && y1 >= 0 && x2 >= 0 && y2 >= 0) { "Coordinates must be non-negative." }
        require(durationMs in 1..10_000) { "Swipe duration out of range." }
        return listOf(BIN_INPUT, "swipe", x1.toString(), y1.toString(), x2.toString(), y2.toString(), durationMs.toString())
    }

    fun inputText(raw: String): List<String> {
        val error = InputScript.validateText(raw)
        require(error == null) { error ?: "Invalid text." }
        return listOf(BIN_INPUT, "text", InputScript.encodeText(raw))
    }

    fun inputKey(code: Int): List<String> {
        require(code in InputScript.allowedKeyCodes) { "Key code is not allowlisted." }
        return listOf(BIN_INPUT, "keyevent", code.toString())
    }

    fun inputForKeyName(name: String): List<String> {
        val code = InputScript.allowedKeys[name] ?: throw IllegalArgumentException("Key is not allowlisted.")
        return inputKey(code)
    }

    fun wmSize(): List<String> = listOf(BIN_WM, "size")

    fun settingsGetSecure(key: String): List<String> {
        require(Regex("^[a-z0-9_]{1,64}$").matches(key)) { "Invalid settings key." }
        return listOf("/system/bin/settings", "get", "secure", key)
    }

    fun homeResolveActivity(): List<String> = listOf(
        BIN_CMD, "package", "resolve-activity", "--brief",
        "-a", "android.intent.action.MAIN",
        "-c", "android.intent.category.HOME",
    )

    fun imeList(): List<String> = listOf("/system/bin/ime", "list", "-s")

    fun dpmList(): List<String> = listOf("/system/bin/dpm", "list")

    fun dumpsysDevicePolicy(): List<String> = listOf(BIN_DUMPSYS, "device_policy")

    fun roleHolders(role: String): List<String> {
        require(Regex("^android\\.app\\.role\\.[A-Z_]+$").matches(role)) { "Invalid role." }
        return listOf(BIN_CMD, "role", "get-role-holders", role)
    }

    fun lsContext(path: String): List<String> {
        requireSafePath(path)
        return listOf(BIN_LS, "-Zd", path)
    }

    fun lsContextSample(path: String): List<String> {
        requireSafePath(path)
        return listOf(BIN_LS, "-Z", path)
    }

    fun chownRecursive(uid: Int, gid: Int, path: String): List<String> {
        require(uid >= 0 && gid >= 0) { "Invalid owner." }
        requireSafePath(path)
        return listOf(BIN_CHOWN, "-hR", "$uid:$gid", path)
    }

    fun chown(uid: Int, gid: Int, path: String): List<String> {
        require(uid >= 0 && gid >= 0) { "Invalid owner." }
        requireSafePath(path)
        return listOf(BIN_CHOWN, "-h", "$uid:$gid", path)
    }

    fun chmodRecursive(mode: String, path: String): List<String> {
        require(Regex("^[0-7]{3,4}$").matches(mode)) { "Invalid mode." }
        requireSafePath(path)
        return listOf(BIN_CHMOD, "-R", mode, path)
    }

    fun chcon(context: String, path: String, recursive: Boolean = false): List<String> {
        require(Regex("^u:object_r:[A-Za-z0-9_]+:s0(?::[A-Za-z0-9_,:.]+)?$").matches(context)) {
            "Invalid SELinux context."
        }
        requireSafePath(path)
        val args = mutableListOf(BIN_CHCON)
        if (recursive) args.add("-R")
        args.add(context)
        args.add(path)
        return args
    }

    fun tarCreateGzip(parentDir: String, listFile: String): List<String> {
        require(parentDir == "/data/user/0" || parentDir == "/data/user_de/0") { "Unsupported tar parent." }
        requireTempPath(listFile)
        return listOf(
            BIN_TAR,
            "--selinux",
            "--numeric-owner",
            // The include list already names every child. Recursing from a listed
            // directory would re-add children (duplicates) and pull in excluded
            // trees (cache, code_cache, lib, symlinks, special files).
            "--no-recursion",
            "-czf",
            "-",
            "-C",
            parentDir,
            "--null",
            "-T",
            listFile,
        )
    }

    fun tarCreateGzipToFile(parentDir: String, listFile: String, archive: String): List<String> {
        require(parentDir == "/data/user/0" || parentDir == "/data/user_de/0") { "Unsupported tar parent." }
        requireTempPath(listFile)
        requireTempPath(archive)
        return listOf(
            BIN_TAR,
            "--selinux",
            "--numeric-owner",
            "--no-recursion",
            "-czf",
            archive,
            "-C",
            parentDir,
            "--null",
            "-T",
            listFile,
        )
    }

    fun tarExtractGzip(archive: String, destinationDir: String): List<String> {
        requireTempPath(archive)
        requireTempPath(destinationDir)
        // Never let the archive choose owners or SELinux labels: the broker
        // rewrites both in staging and verifies them before the swap. Android's
        // toybox tar spells "--no-same-owner" as "-o" (Ignore owner); the long
        // option is not supported there, and GNU tar means the same with -o on
        // extraction.
        return listOf(
            BIN_TAR,
            "-o",
            "-xzf",
            archive,
            "-C",
            destinationDir,
            "--numeric-owner",
        )
    }

    fun tarProbe(workDir: String, listFile: String): List<String> {
        requireTempPath(workDir)
        requireTempPath(listFile)
        return listOf(
            BIN_TAR,
            "--selinux",
            "--numeric-owner",
            "-cf",
            "/dev/null",
            "-C",
            workDir,
            "--null",
            "-T",
            listFile,
        )
    }

    fun dfDataKilobytes(): List<String> = listOf(BIN_DF, "-k", "/data")

    fun getprop(name: String): List<String> {
        require(propertyRegex.matches(name)) { "Invalid property name." }
        return listOf(BIN_GETPROP, name)
    }

    fun rmRecursiveTemp(path: String): List<String> {
        requireTempPath(path)
        return listOf(BIN_RM, "-rf", "--", path)
    }

    fun validateDropboxTag(tag: String) {
        require(tag in dropboxTags) { "Dropbox tag is not allowlisted." }
    }

    fun requireAllowedLogcatBuffers(buffers: List<String>) {
        require(buffers.isNotEmpty() && buffers.all { it in logcatBuffers }) { "Unsupported logcat buffer." }
    }
}

object BackupIncludeList {
    const val MAX_ENTRIES = 200_000

    /** Thrown when a package tree has more entries than a backup can safely stream. */
    class TooManyEntries : Exception("App data has too many files to back up safely.")

    data class Collected(val entries: List<String>, val fileCount: Int)

    /**
     * Pure filter: relative entry name is included when it is not in the
     * excluded trees and does not contain unsafe characters.
     */
    fun shouldInclude(relativePath: String, isDirectory: Boolean, isRegularFile: Boolean): Boolean {
        if (relativePath.isEmpty()) return false
        if (relativePath.any { it == '\n' || it == '\r' || it == '\u0000' }) return false
        if (relativePath.startsWith("/")) return false
        val segments = relativePath.split('/')
        if (segments.any { it == ".." || it == "." || it.isEmpty() }) return false
        // Excluded trees are top-level entries inside <package>/.
        if (segments.size >= 2 && segments[1] in setOf("cache", "code_cache", "lib")) return false
        if (!isDirectory && !isRegularFile) return false
        return true
    }

    /**
     * Enumerate the entries to archive: every included directory and regular
     * file below [sourceDir], sorted, with symlinks and special files skipped.
     * Paths are relative to [baseDir], which is the tar `-C` parent.
     */
    fun collect(
        sourceDir: File,
        pkg: String,
        baseDir: File = File("/data/user/0"),
        maxEntries: Int = MAX_ENTRIES,
    ): Collected = walkEntries(
        sourceDir = sourceDir,
        pkg = pkg,
        baseDir = baseDir,
        maxEntries = maxEntries,
        listChildren = { dir ->
            try {
                dir.listFiles()?.sortedBy { it.name } ?: emptyList()
            } catch (_: Exception) {
                emptyList()
            }
        },
        kindOf = { child ->
            try {
                val attrs = Files.readAttributes(
                    child.toPath(),
                    BasicFileAttributes::class.java,
                    LinkOption.NOFOLLOW_LINKS,
                )
                when {
                    attrs.isSymbolicLink -> WalkEntryKind.OTHER
                    attrs.isDirectory -> WalkEntryKind.DIRECTORY
                    attrs.isRegularFile -> WalkEntryKind.REGULAR_FILE
                    else -> WalkEntryKind.OTHER
                }
            } catch (_: Exception) {
                WalkEntryKind.OTHER
            }
        },
    )

    internal enum class WalkEntryKind { DIRECTORY, REGULAR_FILE, OTHER }

    /**
     * Iterative pre-order walk. The explicit stack keeps arbitrarily deep app
     * data trees from overflowing the JVM stack during a backup. Separated from
     * [collect] so tests can drive a synthetic tree without touching the disk.
     */
    internal fun walkEntries(
        sourceDir: File,
        pkg: String,
        baseDir: File,
        maxEntries: Int,
        listChildren: (File) -> List<File>,
        kindOf: (File) -> WalkEntryKind,
    ): Collected {
        val entries = ArrayList<String>()
        var fileCount = 0
        val stack = ArrayDeque<File>()
        fun pushChildren(dir: File) {
            val children = listChildren(dir)
            for (index in children.indices.reversed()) stack.addLast(children[index])
        }
        pushChildren(sourceDir)
        while (stack.isNotEmpty()) {
            val child = stack.removeLast()
            val relative = try {
                child.relativeTo(baseDir).path.replace('\\', '/')
            } catch (_: Exception) {
                continue
            }
            val kind = kindOf(child)
            if (kind == WalkEntryKind.OTHER) continue
            val isDirectory = kind == WalkEntryKind.DIRECTORY
            if (!shouldInclude(relative, isDirectory, kind == WalkEntryKind.REGULAR_FILE)) continue
            if (!relative.startsWith("$pkg/")) continue
            entries.add(relative)
            if (entries.size > maxEntries) throw TooManyEntries()
            if (isDirectory) {
                pushChildren(child)
            } else {
                fileCount++
            }
        }
        return Collected(entries, fileCount)
    }

    fun encodeNullSeparated(entries: List<String>): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        for (entry in entries) {
            out.write(entry.toByteArray(Charsets.UTF_8))
            out.write(0)
        }
        return out.toByteArray()
    }
}

class OperationException(val code: String, message: String) : Exception(message)

object BridgeErrors {
    fun error(code: String, message: String) = OperationException(code, message)
}
