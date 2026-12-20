package org.clopsie.app.bridge.broker

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.attribute.BasicFileAttributes
import java.util.UUID
import org.clopsie.app.bridge.AuditActor
import org.clopsie.app.bridge.AuditConsent
import org.clopsie.app.bridge.AuditDraft
import org.clopsie.app.bridge.CapabilityProbe
import org.clopsie.app.bridge.TarGuard
import org.clopsie.app.bridge.TarGuardException
import org.clopsie.app.bridge.TarPolicy
import org.clopsie.app.bridge.commands.BackupIncludeList
import org.clopsie.app.bridge.commands.AppOpsCatalog
import org.clopsie.app.bridge.commands.AppOpsParser
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.bridge.commands.ContextParser
import org.clopsie.app.bridge.commands.DynamicGuards
import org.clopsie.app.bridge.commands.InputScript
import org.clopsie.app.bridge.commands.InputStep
import org.clopsie.app.bridge.commands.NetPolicyParser
import org.clopsie.app.bridge.commands.OpKind
import org.clopsie.app.bridge.commands.OperationCatalog
import org.clopsie.app.bridge.commands.OperationException
import org.clopsie.app.bridge.commands.PackageDetailsParser
import org.clopsie.app.bridge.commands.PackageListParser
import org.clopsie.app.bridge.commands.PackagePermissionState
import org.clopsie.app.bridge.commands.PackageSafety
import org.clopsie.app.bridge.commands.PermissionCatalog
import org.clopsie.app.bridge.commands.PidofParser
import org.clopsie.app.bridge.commands.SafetyDecision
import org.clopsie.app.bridge.commands.WmSizeParser
import org.clopsie.app.bridge.sha256Hex
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings

data class ReadOutcome(val data: JsonValue.Obj, val stream: ByteArray? = null)

data class PlannedBatch(val ops: List<PlannedOp>, val typedConfirm: String?, val summary: String)

class OperationRegistry(
    private val state: BrokerState,
    private val executor: CommandExecutor,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val fs: RootFs = RootFs(executor),
    private val sizeEstimator: (String) -> Long = { path -> estimateDirectoryBytes(path) },
) {
    private val caps: org.clopsie.app.bridge.BridgeCapabilities get() = state.capabilities

    // ------------------------------------------------------------------
    // Read operations
    // ------------------------------------------------------------------

    fun read(op: String, params: JsonValue.Obj): ReadOutcome {
        val spec = OperationCatalog.find(op) ?: throw OperationException("UNKNOWN_OP", "Unknown operation.")
        if (spec.kind != OpKind.READ) throw OperationException("BAD_REQUEST", "Not a read operation.")
        return when (op) {
            "packages.list" -> {
                checkKeys(params, setOf("filter"))
                val filter = optString(params, "filter") ?: "all"
                if (filter != "all" && filter != "disabled" && filter != "enabled" &&
                    filter != "user" && filter != "system"
                ) {
                    throw OperationException("BAD_PARAM", "Unknown package filter.")
                }
                val result = runOk(CommandBuilders.pmListPackages(filter), 15_000)
                ReadOutcome(buildJson { put("text", result.stdoutText()) })
            }
            "packages.details", "permissions.get" -> {
                checkKeys(params, setOf("package"))
                val pkg = requirePackageParam(params)
                val result = runOk(CommandBuilders.dumpsysPackage(pkg), 15_000)
                ReadOutcome(buildJson { put("text", result.stdoutText()) })
            }
            "appops.get" -> {
                checkKeys(params, setOf("package"))
                val pkg = requirePackageParam(params)
                val result = runOk(CommandBuilders.appOpsGet(pkg), 15_000)
                ReadOutcome(buildJson { put("text", result.stdoutText()) })
            }
            "netpolicy.get" -> {
                checkKeys(params, emptySet())
                val global = bestEffort(CommandBuilders.netPolicyGetGlobal(), 10_000)
                val white = bestEffort(CommandBuilders.netPolicyListWhitelist(), 10_000)
                val black = bestEffort(CommandBuilders.netPolicyListBlacklist(), 10_000)
                ReadOutcome(buildJson {
                    put("global", global)
                    put("whitelist", white)
                    put("blacklist", black)
                })
            }
            "logs.dropboxIndex" -> {
                checkKeys(params, emptySet())
                val result = runOk(CommandBuilders.dropboxIndex(), 20_000)
                ReadOutcome(buildJson { put("text", result.stdoutText()) })
            }
            "logs.dropboxPrint" -> {
                checkKeys(params, emptySet())
                val tag = params.fields["tag"]?.let { (it as? JsonValue.Str)?.value }
                    ?: throw OperationException("BAD_PARAM", "Missing dropbox tag.")
                try {
                    CommandBuilders.validateDropboxTag(tag)
                } catch (error: IllegalArgumentException) {
                    throw OperationException("BAD_PARAM", error.message ?: "Invalid dropbox tag.")
                }
                val result = executor.execute(
                    CommandBuilders.dropboxPrint(tag),
                    45_000,
                    outputCapBytes = 512 * 1024,
                    captureMode = CaptureMode.TAIL,
                )
                if (result.killed) throw OperationException("KILLED", "Kill switch active.")
                if (result.exitCode != 0 && result.stdout.isEmpty()) {
                    throw OperationException("EXEC_FAILED", "Could not read dropbox tag (exit ${result.exitCode}).")
                }
                val bytes = result.stdout
                ReadOutcome(
                    buildJson {
                        put("tag", tag)
                        put("size", bytes.size)
                        put("sha256", sha256Hex(bytes))
                        put("truncated", result.truncated || result.timedOut)
                    },
                    stream = bytes,
                )
            }
            "logs.logcat" -> {
                checkKeys(params, setOf("buffers", "lines", "package"))
                val buffers = params.fields["buffers"]?.let { raw ->
                    val arr = raw as? JsonValue.Arr ?: throw OperationException("BAD_PARAM", "buffers must be an array.")
                    arr.strings("buffers")
                } ?: CommandBuilders.logcatBuffers
                try {
                    CommandBuilders.requireAllowedLogcatBuffers(buffers)
                } catch (error: IllegalArgumentException) {
                    throw OperationException("BAD_PARAM", error.message ?: "Bad buffers.")
                }
                val lines = optLong(params, "lines")?.toInt() ?: 2000
                if (lines !in 1..5000) throw OperationException("BAD_PARAM", "lines must be 1..5000.")
                val pkg = optString(params, "package")
                val pids = if (pkg != null) {
                    val validated = validatePackageString(pkg)
                    pidsof(validated).take(8)
                } else {
                    emptyList()
                }
                val combined = java.io.ByteArrayOutputStream()
                var truncated = false
                var lastExit: Int? = 0
                val targets: List<Int?> = if (pids.isEmpty()) listOf(null) else pids
                for (pid in targets) {
                    if (executor.isKilled()) throw OperationException("KILLED", "Kill switch active.")
                    val result = executor.execute(
                        CommandBuilders.logcat(lines, buffers, pid),
                        20_000,
                        outputCapBytes = 4 * 1024 * 1024 - combined.size(),
                        captureMode = CaptureMode.TAIL,
                    )
                    if (result.killed) throw OperationException("KILLED", "Kill switch active.")
                    if (result.truncated || result.timedOut) truncated = true
                    combined.write(result.stdout)
                    if (result.exitCode != 0) lastExit = result.exitCode
                    if (combined.size() >= 4 * 1024 * 1024) {
                        truncated = true
                        break
                    }
                }
                val bytes = combined.toByteArray()
                if (bytes.isEmpty() && lastExit != 0) {
                    throw OperationException("EXEC_FAILED", "Could not read logcat (exit $lastExit).")
                }
                ReadOutcome(
                    buildJson {
                        put("size", bytes.size)
                        put("sha256", sha256Hex(bytes))
                        put("truncated", truncated)
                        put("pids", jsonArr(pids.map { org.clopsie.app.core.jsonInt(it) }))
                    },
                    stream = bytes,
                )
            }
            "logs.pids" -> {
                checkKeys(params, setOf("package"))
                val pkg = requirePackageParam(params)
                val pids = pidsof(pkg)
                ReadOutcome(buildJson { put("pids", jsonArr(pids.map { org.clopsie.app.core.jsonInt(it) })) })
            }
            "display.info" -> {
                checkKeys(params, emptySet())
                val size = displaySize() ?: throw OperationException("UNSUPPORTED_OP", "Display size is unavailable.")
                ReadOutcome(buildJson {
                    put("width", size.first)
                    put("height", size.second)
                })
            }
            else -> throw OperationException("UNKNOWN_OP", "Unknown operation.")
        }
    }

    // ------------------------------------------------------------------
    // Plan building
    // ------------------------------------------------------------------

    fun buildPlan(rawOps: JsonValue.Arr): PlannedBatch {
        if (rawOps.items.isEmpty()) throw OperationException("BAD_REQUEST", "Plan has no operations.")
        if (rawOps.items.size > 100) throw OperationException("BAD_REQUEST", "Plan has too many operations.")
        val planned = ArrayList<PlannedOp>()
        val typedTokens = LinkedHashSet<String>()
        for ((index, raw) in rawOps.items.withIndex()) {
            val obj = try {
                raw.obj("ops[$index]")
            } catch (_: JsonException) {
                throw OperationException("BAD_REQUEST", "Operation $index must be an object.")
            }
            val unknownTop = obj.fields.keys - setOf("op", "params")
            if (unknownTop.isNotEmpty()) throw OperationException("BAD_REQUEST", "Unknown operation field.")
            val op = optString(obj, "op") ?: throw OperationException("BAD_REQUEST", "Operation $index has no op.")
            val spec = OperationCatalog.find(op) ?: throw OperationException("UNKNOWN_OP", "Unknown operation: $op")
            if (spec.kind == OpKind.READ) throw OperationException("BAD_REQUEST", "$op is a read operation, not a plan item.")
            val params = obj.fields["params"]?.let {
                try {
                    it.obj("params")
                } catch (_: JsonException) {
                    throw OperationException("BAD_PARAM", "Operation params must be an object.")
                }
            } ?: JsonValue.Obj(emptyMap())
            if (spec.rootOnly) requireRootCapability()
            val item = planOp(spec, params)
            item.requiresTypedConfirm?.let { typedTokens.add(it) }
            planned.add(item)
        }
        if (typedTokens.size > 1) {
            throw OperationException(
                "ONE_TYPED_CONFIRM_PER_PLAN",
                "Split this plan so each destructive confirmation has its own typed target.",
            )
        }
        val summary = planned.joinToString("\n") { it.summary }
        return PlannedBatch(planned, typedTokens.firstOrNull(), summary)
    }

    private fun planOp(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        return when (spec.id) {
            "package.setEnabled" -> planSetEnabled(spec, params)
            "permission.set" -> planPermissionSet(spec, params)
            "appops.set" -> planAppOpsSet(spec, params)
            "netpolicy.setGlobal" -> planNetPolicyGlobal(spec, params)
            "netpolicy.setUid" -> planNetPolicyUid(spec, params)
            "record.stopOwned" -> planStopOwned(spec, params)
            "input.exec" -> planInputExec(spec, params)
            "backup.create" -> planBackupCreate(spec, params)
            "restore.apply" -> planRestoreApply(spec, params)
            else -> throw OperationException("UNKNOWN_OP", "Unknown operation.")
        }
    }

    private fun planSetEnabled(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package", "state"))
        val pkg = requirePackageParam(params)
        val state = reqString(params, "state")
        if (state != "enabled" && state != "disabled" && state != "default" &&
            state != "disabled_exact" && state != "disabled_until_used"
        ) {
            throw OperationException(
                "BAD_PARAM",
                "state must be enabled, disabled, disabled_exact, disabled_until_used or default.",
            )
        }
        val details = requireInstalledAndDetails(pkg)
        val softConfirm = safetyConfirmFor(pkg)
        val before = enabledStateJson(details.enabled, details.isDisabled)
        val after: JsonValue.Obj
        val summary: String
        when (state) {
            "disabled" -> {
                if (details.isDisabled) throw OperationException("ALREADY_IN_STATE", "$pkg is already disabled.")
                after = buildJson {
                    put("enabled", 3)
                    put("disabled", true)
                    put("defaultFallback", false)
                }
                summary = "Disable $pkg (was ${enabledLabel(details.enabled)})."
            }
            "disabled_exact" -> {
                if (details.enabled == 2) throw OperationException("ALREADY_IN_STATE", "$pkg is already disabled.")
                after = buildJson {
                    put("enabled", 2)
                    put("disabled", true)
                    put("defaultFallback", false)
                }
                summary = "Disable $pkg to its exact prior state (was ${enabledLabel(details.enabled)})."
            }
            "disabled_until_used" -> {
                if (details.enabled == 4) throw OperationException("ALREADY_IN_STATE", "$pkg is already disabled until used.")
                after = buildJson {
                    put("enabled", 4)
                    put("disabled", true)
                    put("defaultFallback", false)
                }
                summary = "Disable $pkg until used (was ${enabledLabel(details.enabled)})."
            }
            "enabled" -> {
                if (details.enabled == 1) throw OperationException("ALREADY_IN_STATE", "$pkg is already enabled.")
                after = buildJson {
                    put("enabled", 1)
                    put("disabled", false)
                    put("defaultFallback", false)
                }
                summary = "Enable $pkg (was ${enabledLabel(details.enabled)})."
            }
            else -> {
                if (details.enabled == 0) throw OperationException("ALREADY_IN_STATE", "$pkg is already in the default state.")
                val supported = caps.defaultStateSupported
                after = buildJson {
                    put("enabled", if (supported) 0 else 1)
                    put("disabled", false)
                    put("defaultFallback", !supported)
                }
                summary = if (supported) {
                    "Restore $pkg to default state (was ${enabledLabel(details.enabled)})."
                } else {
                    "Enable $pkg as default-equivalent (default-state is unsupported on this device; was ${enabledLabel(details.enabled)})."
                }
            }
        }
        val normalized = buildJson {
            put("package", pkg)
            put("state", state)
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson { put("package", pkg) },
            before = before,
            after = after,
            summary = summary,
            consentTier = "reversible",
            journalFeature = "debloat",
            requiresTypedConfirm = softConfirm,
        )
    }

    private fun planPermissionSet(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package", "permission", "grant", "userSet", "userFixed"))
        val pkg = requirePackageParam(params)
        val permission = reqString(params, "permission")
        try {
            CommandBuilders.requirePermission(permission)
        } catch (error: IllegalArgumentException) {
            throw OperationException("BAD_PARAM", error.message ?: "Invalid permission.")
        }
        val grant = reqBool(params, "grant")
        val userSet = optBool(params, "userSet")
        val userFixed = optBool(params, "userFixed")
        requireInstalled(pkg)
        val softConfirm = safetyConfirmFor(pkg)
        val details = requirePackageDetails(pkg)
        val permissionState = details.runtimePermissions[permission]
            ?: throw OperationException("NOT_RUNTIME_PERMISSION", "$permission is not a runtime permission of $pkg.")
        if (permissionState.isPolicyFixed) {
            throw OperationException("READ_ONLY_PERMISSION", "$permission is fixed by policy and is read-only.")
        }
        if (permissionState.granted == grant && userSet == null && userFixed == null) {
            throw OperationException("ALREADY_IN_STATE", "Permission is already in that state.")
        }
        val desiredFlags = desiredPermissionFlags(permissionState.flags, grant, userSet, userFixed)
        val before = buildJson {
            put("granted", permissionState.granted)
            put("flags", jsonArr(permissionState.flags.sorted().map { org.clopsie.app.core.jsonString(it) }))
        }
        val after = buildJson {
            put("granted", grant)
            put("flags", jsonArr(desiredFlags.sorted().map { org.clopsie.app.core.jsonString(it) }))
        }
        val info = PermissionCatalog.info(permission)
        val normalized = buildJson {
            put("package", pkg)
            put("permission", permission)
            put("grant", grant)
            userSet?.let { put("userSet", it) }
            userFixed?.let { put("userFixed", it) }
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson {
                put("package", pkg)
                put("permission", permission)
            },
            before = before,
            after = after,
            summary = (if (grant) "Grant " else "Revoke ") + "${info.label} for $pkg.",
            consentTier = "reversible",
            journalFeature = "permissions",
            requiresTypedConfirm = softConfirm,
        )
    }

    private fun desiredPermissionFlags(
        current: Set<String>,
        grant: Boolean,
        userSet: Boolean?,
        userFixed: Boolean?,
    ): Set<String> {
        val flags = current.toMutableSet()
        val applyUserSet = userSet ?: true
        if (applyUserSet) flags.add("USER_SET") else flags.remove("USER_SET")
        val applyUserFixed = when {
            userFixed != null -> userFixed
            grant -> false
            else -> "USER_FIXED" in current
        }
        if (applyUserFixed) flags.add("USER_FIXED") else flags.remove("USER_FIXED")
        return flags
    }

    private fun planAppOpsSet(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package", "op", "mode"))
        val pkg = requirePackageParam(params)
        val rawOp = reqString(params, "op")
        val catalog = AppOpsCatalog.find(rawOp)
            ?: throw OperationException("BAD_PARAM", "App-op is not in the curated catalog.")
        val mode = AppOpsCatalog.modeForToken(reqString(params, "mode"))
            ?: throw OperationException("BAD_PARAM", "Unknown app-op mode.")
        if (mode !in catalog.allowedModes) throw OperationException("BAD_PARAM", "Mode $mode is not allowed for this app-op.")
        requireInstalled(pkg)
        val softConfirm = safetyConfirmFor(pkg)
        val entry = readAppOpEntry(pkg, catalog.op)
            ?: throw OperationException("UNSUPPORTED_OP", "This Android build did not report ${catalog.op} for $pkg.")
        if (entry.mode == mode) throw OperationException("ALREADY_IN_STATE", "App-op is already in that mode.")
        val before = buildJson {
            put("token", entry.token)
            put("mode", entry.mode)
            put("uidScoped", catalog.uidScoped)
        }
        val after = buildJson {
            put("token", entry.token)
            put("mode", mode)
            put("uidScoped", catalog.uidScoped)
        }
        val normalized = buildJson {
            put("package", pkg)
            put("op", catalog.op)
            put("mode", mode)
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson {
                put("package", pkg)
                put("appOp", catalog.op)
            },
            before = before,
            after = after,
            summary = "Set ${catalog.title} (${catalog.op}) for $pkg: ${entry.mode} -> $mode.",
            consentTier = "reversible",
            journalFeature = "appops",
            requiresTypedConfirm = softConfirm,
        )
    }

    private fun planNetPolicyGlobal(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("restrictBackground"))
        val target = reqBool(params, "restrictBackground")
        val current = readNetGlobal()
            ?: throw OperationException("UNSUPPORTED_OP", "This Android build did not report Data Saver state.")
        if (current == target) throw OperationException("ALREADY_IN_STATE", "Data Saver is already in that state.")
        val before = buildJson { put("restrictBackground", current) }
        val after = buildJson { put("restrictBackground", target) }
        val normalized = buildJson { put("restrictBackground", target) }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson { put("scope", "global") },
            before = before,
            after = after,
            summary = if (target) "Turn on Data Saver for all apps." else "Turn off Data Saver.",
            consentTier = "reversible",
            journalFeature = "network",
        )
    }

    private fun planNetPolicyUid(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package", "access"))
        val pkg = requirePackageParam(params)
        val access = reqString(params, "access")
        if (access != "default" && access != "whitelist" && access != "blacklist") {
            throw OperationException("BAD_PARAM", "access must be default, whitelist or blacklist.")
        }
        requireInstalled(pkg)
        val softConfirm = safetyConfirmFor(pkg)
        val uid = uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve the UID of $pkg.")
        val lists = readNetLists()
            ?: throw OperationException("UNSUPPORTED_OP", "This Android build did not report background network lists.")
        val beforeWl = uid in lists.first
        val beforeBl = uid in lists.second
        val desiredWl = access == "whitelist"
        val desiredBl = access == "blacklist"
        if (beforeWl == desiredWl && beforeBl == desiredBl) {
            throw OperationException("ALREADY_IN_STATE", "Background network access is already in that state.")
        }
        val before = buildJson {
            put("uid", uid)
            put("whitelist", beforeWl)
            put("blacklist", beforeBl)
        }
        val after = buildJson {
            put("uid", uid)
            put("whitelist", desiredWl)
            put("blacklist", desiredBl)
        }
        val normalized = buildJson {
            put("package", pkg)
            put("access", access)
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson {
                put("package", pkg)
                put("uid", uid)
            },
            before = before,
            after = after,
            summary = when (access) {
                "default" -> "Allow $pkg background data to follow Data Saver."
                "whitelist" -> "Allow $pkg in Data Saver."
                else -> "Restrict $pkg background data on metered networks."
            },
            consentTier = "reversible",
            journalFeature = "network",
            requiresTypedConfirm = softConfirm,
        )
    }

    private fun planStopOwned(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("pid"))
        val pid = reqLong(params, "pid").toInt()
        if (pid <= 0) throw OperationException("BAD_PARAM", "Invalid pid.")
        val owned = pid in executor.trackedProcessIds()
        if (!owned) throw OperationException("NOT_OWNED", "That process is not owned by this broker.")
        val before = buildJson { put("owned", true) }
        val after = buildJson { put("owned", false) }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = buildJson { put("pid", pid) },
            target = buildJson { put("pid", pid) },
            before = before,
            after = after,
            summary = "Stop broker-owned recording child $pid.",
            consentTier = "reversible",
            journalFeature = "recording",
        )
    }

    private fun planInputExec(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("steps"))
        val steps = try {
            InputScript.parseSteps(params)
        } catch (error: org.clopsie.app.bridge.BridgeProtocolException) {
            throw OperationException("BAD_PARAM", error.message ?: "Invalid steps.")
        }
        val size = displaySize() ?: throw OperationException("UNSUPPORTED_OP", "Display size is unavailable.")
        val error = InputScript.validate(steps, size.first, size.second)
        if (error != null) throw OperationException("BAD_PARAM", error)
        val counts = LinkedHashMap<String, Int>()
        for (step in steps) counts[step.type] = (counts[step.type] ?: 0) + 1
        val typesJson = buildJson {
            for ((type, count) in counts) put(type, count)
        }
        val before = buildJson {
            put("width", size.first)
            put("height", size.second)
            put("stepCount", steps.size)
        }
        val after = buildJson { put("executed", steps.size) }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = InputScript.toJson(steps),
            target = buildJson {
                put("stepCount", steps.size)
                put("stepTypes", typesJson)
            },
            before = before,
            after = after,
            summary = "Run input script: ${steps.size} steps (${counts.entries.joinToString(", ") { "${it.value} ${it.key}" }}). " +
                "Taps, swipes and text act like real input and cannot be undone.",
            consentTier = "destructive",
            journalFeature = "input",
            requiresTypedConfirm = "RUN",
        )
    }

    private fun planBackupCreate(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package"))
        val pkg = requirePackageParam(params)
        requireInstalled(pkg)
        val softConfirm = safetyConfirmFor(pkg)
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val versionCode = details.versionCode ?: throw OperationException("UNSUPPORTED_OP", "Could not read versionCode.")
        val context = fs.context("/data/user/0/$pkg")
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read the live SELinux context.")
        val estimate = sizeEstimator("/data/user/0/$pkg")
        val running = pidsof(pkg).isNotEmpty()
        val before = buildJson {
            put("versionCode", versionCode)
            put("appId", appId)
            put("rootContext", context)
            put("running", running)
            put("estimatedBytes", estimate)
        }
        val after = buildJson {
            put("suspended", true)
            put("estimatedBytes", estimate)
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = buildJson { put("package", pkg) },
            target = buildJson { put("package", pkg) },
            before = before,
            after = after,
            summary = "Back up $pkg data (${estimate / 1024} KiB estimated). Clopsie force-stops the app while copying.",
            consentTier = "reversible",
            journalFeature = "backup",
            requiresTypedConfirm = softConfirm,
        )
    }

    private fun planRestoreApply(spec: org.clopsie.app.bridge.commands.OpSpec, params: JsonValue.Obj): PlannedOp {
        checkKeys(params, setOf("package", "archiveSize", "archiveSha256", "versionCode"))
        val pkg = requirePackageParam(params)
        val archiveSize = reqLong(params, "archiveSize")
        if (archiveSize !in 1..(4L * 1024 * 1024 * 1024)) {
            throw OperationException("BAD_PARAM", "Archive size out of range.")
        }
        val archiveSha = reqString(params, "archiveSha256")
        if (!Regex("^[0-9a-f]{64}$").matches(archiveSha)) {
            throw OperationException("BAD_PARAM", "archiveSha256 must be 64 lowercase hex characters.")
        }
        val versionCode = reqLong(params, "versionCode")
        requireInstalled(pkg)
        safetyConfirmFor(pkg)
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val context = fs.context("/data/user/0/$pkg")
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read the live SELinux context.")
        val currentSize = sizeEstimator("/data/user/0/$pkg")
        val free = fs.freeBytes("/data") ?: 0L
        val rollbackPossible = free > currentSize + ROLLBACK_MARGIN_BYTES
        val running = pidsof(pkg).isNotEmpty()
        val before = buildJson {
            put("versionCode", details.versionCode ?: -1L)
            put("appId", appId)
            put("rootContext", context)
            put("dataDir", details.dataDir ?: "/data/user/0/$pkg")
            put("running", running)
            put("currentBytes", currentSize)
            put("freeBytes", free)
            put("rollbackPossible", rollbackPossible)
        }
        val after = buildJson {
            put("restoredFromVersion", versionCode)
            put("archiveSha256", archiveSha)
        }
        val versionWarning = if (details.versionCode != null && details.versionCode != versionCode) {
            " This backup is from version $versionCode; installed version is ${details.versionCode}. Restoring data across versions can crash the app."
        } else {
            ""
        }
        val normalized = buildJson {
            put("package", pkg)
            put("archiveSize", archiveSize)
            put("archiveSha256", archiveSha)
            put("versionCode", versionCode)
        }
        return PlannedOp(
            op = spec.id,
            spec = spec,
            params = normalized,
            target = buildJson { put("package", pkg) },
            before = before,
            after = after,
            summary = "Restore app data for $pkg from a ${archiveSize / 1024} KiB backup.$versionWarning " +
                "Current data will be replaced. Keystore-wrapped restore data will not decrypt after a reinstall. " +
                (if (rollbackPossible) "A rollback snapshot will be kept." else "There may not be room for a rollback snapshot."),
            consentTier = "destructive",
            journalFeature = "restore",
            requiresTypedConfirm = pkg,
        )
    }

    // ------------------------------------------------------------------
    // Live state for TOCTOU re-check
    // ------------------------------------------------------------------

    fun readLiveBefore(item: PlannedOp): JsonValue.Obj {
        return when (item.op) {
            "package.setEnabled" -> {
                val pkg = reqString(item.params, "package")
                val details = requirePackageDetails(pkg)
                enabledStateJson(details.enabled, details.isDisabled)
            }
            "permission.set" -> {
                val pkg = reqString(item.params, "package")
                val permission = reqString(item.params, "permission")
                val state = requirePackageDetails(pkg).runtimePermissions[permission]
                    ?: throw OperationException("NOT_RUNTIME_PERMISSION", "Permission is no longer present.")
                buildJson {
                    put("granted", state.granted)
                    put("flags", jsonArr(state.flags.sorted().map { org.clopsie.app.core.jsonString(it) }))
                }
            }
            "appops.set" -> {
                val pkg = reqString(item.params, "package")
                val catalog = AppOpsCatalog.find(reqString(item.params, "op"))
                    ?: throw OperationException("BAD_PARAM", "App-op is not in the curated catalog.")
                val entry = readAppOpEntry(pkg, catalog.op)
                    ?: throw OperationException("UNSUPPORTED_OP", "App-op is no longer reported.")
                buildJson {
                    put("token", entry.token)
                    put("mode", entry.mode)
                    put("uidScoped", catalog.uidScoped)
                }
            }
            "netpolicy.setGlobal" -> buildJson {
                val current = readNetGlobal() ?: throw OperationException("UNSUPPORTED_OP", "Data Saver state unavailable.")
                put("restrictBackground", current)
            }
            "netpolicy.setUid" -> {
                val pkg = reqString(item.params, "package")
                val uid = uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve UID.")
                val lists = readNetLists() ?: throw OperationException("UNSUPPORTED_OP", "Network lists unavailable.")
                buildJson {
                    put("uid", uid)
                    put("whitelist", uid in lists.first)
                    put("blacklist", uid in lists.second)
                }
            }
            "record.stopOwned" -> buildJson {
                val pid = reqLong(item.params, "pid").toInt()
                put("owned", pid in executor.trackedProcessIds())
            }
            "input.exec" -> {
                val steps = InputScript.parseSteps(item.params)
                val size = displaySize() ?: throw OperationException("UNSUPPORTED_OP", "Display size is unavailable.")
                buildJson {
                    put("width", size.first)
                    put("height", size.second)
                    put("stepCount", steps.size)
                }
            }
            "backup.create" -> backupBefore(requirePackageParam(item.params))
            "restore.apply" -> restoreBefore(requirePackageParam(item.params))
            else -> throw OperationException("UNKNOWN_OP", "Unknown operation.")
        }
    }

    fun comparableBefore(op: String, before: JsonValue.Obj): JsonValue.Obj = when (op) {
        "backup.create" -> buildJson {
            put("versionCode", reqLong(before, "versionCode"))
            put("appId", reqLong(before, "appId"))
            put("rootContext", reqString(before, "rootContext"))
        }
        "restore.apply" -> buildJson {
            put("versionCode", reqLong(before, "versionCode"))
            put("appId", reqLong(before, "appId"))
            put("rootContext", reqString(before, "rootContext"))
        }
        else -> before
    }

    private fun backupBefore(pkg: String): JsonValue.Obj {
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val versionCode = details.versionCode ?: throw OperationException("UNSUPPORTED_OP", "Could not read versionCode.")
        val context = fs.context("/data/user/0/$pkg")
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read the live SELinux context.")
        val estimate = sizeEstimator("/data/user/0/$pkg")
        val running = pidsof(pkg).isNotEmpty()
        return buildJson {
            put("versionCode", versionCode)
            put("appId", appId)
            put("rootContext", context)
            put("running", running)
            put("estimatedBytes", estimate)
        }
    }

    private fun restoreBefore(pkg: String): JsonValue.Obj {
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val context = fs.context("/data/user/0/$pkg")
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read the live SELinux context.")
        val currentSize = sizeEstimator("/data/user/0/$pkg")
        val free = fs.freeBytes("/data") ?: 0L
        val rollbackPossible = free > currentSize + ROLLBACK_MARGIN_BYTES
        val running = pidsof(pkg).isNotEmpty()
        return buildJson {
            put("versionCode", details.versionCode ?: -1L)
            put("appId", appId)
            put("rootContext", context)
            put("dataDir", details.dataDir ?: "/data/user/0/$pkg")
            put("running", running)
            put("currentBytes", currentSize)
            put("freeBytes", free)
            put("rollbackPossible", rollbackPossible)
        }
    }

    // ------------------------------------------------------------------
    // Execution
    // ------------------------------------------------------------------

    fun executePlanItem(
        plan: StoredPlan,
        item: PlannedOp,
        planId: String,
        journalId: String,
        transfer: TransferContext?,
        emitAudit: (AuditDraft) -> Unit,
    ): ItemResult {
        val started = clock()
        return try {
            if (!state.isActive() || executor.isKilled()) throw OperationException("KILLED", "Kill switch active.")
            val after: JsonValue.Obj
            var auditExtra: JsonValue.Obj? = null
            var journalExtra: JsonValue.Obj? = null
            when (item.op) {
                "package.setEnabled" -> after = executeSetEnabled(plan, item)
                "permission.set" -> after = executePermissionSet(plan, item)
                "appops.set" -> after = executeAppOpsSet(plan, item)
                "netpolicy.setGlobal" -> after = executeNetPolicyGlobal(plan, item)
                "netpolicy.setUid" -> after = executeNetPolicyUid(plan, item)
                "record.stopOwned" -> after = executeStopOwned(item)
                "input.exec" -> {
                    val result = executeInputExec(item, planId, journalId, emitAudit)
                    after = result.first
                    auditExtra = result.second
                }
                "backup.create" -> {
                    val result = executeBackupCreate(plan, item, planId, journalId, transfer, emitAudit)
                    after = result.after
                    auditExtra = result.auditExtra
                    journalExtra = result.journalExtra
                }
                "restore.apply" -> {
                    val result = executeRestoreApply(plan, item, planId, journalId, transfer, emitAudit)
                    after = result.after
                    auditExtra = result.auditExtra
                    journalExtra = result.journalExtra
                }
                else -> throw OperationException("UNKNOWN_OP", "Unknown operation.")
            }
            ItemResult(
                op = item.op,
                target = item.target,
                ok = true,
                before = item.before,
                after = after,
                durationMs = (clock() - started).coerceAtLeast(0L),
                auditExtra = auditExtra,
                journalExtra = journalExtra,
            )
        } catch (error: OperationException) {
            ItemResult(
                op = item.op,
                target = item.target,
                ok = false,
                before = item.before,
                errorCode = error.code,
                message = error.message,
                durationMs = (clock() - started).coerceAtLeast(0L),
            )
        } catch (error: Exception) {
            ItemResult(
                op = item.op,
                target = item.target,
                ok = false,
                before = item.before,
                errorCode = "EXEC_FAILED",
                message = error.message ?: error.javaClass.simpleName,
                durationMs = (clock() - started).coerceAtLeast(0L),
            )
        }
    }

    private fun requireSafeMutationTarget(plan: StoredPlan, item: PlannedOp, pkg: String) {
        val guards = readGuards()
        when (val decision = PackageSafety.check(pkg, guards)) {
            is SafetyDecision.Blocked -> throw OperationException(decision.code, decision.reason)
            is SafetyDecision.SoftBlocked -> {
                if (plan.typedConfirm != pkg) throw OperationException(decision.code, decision.reason)
            }
            is SafetyDecision.Allowed -> Unit
        }
    }

    private fun executeSetEnabled(plan: StoredPlan, item: PlannedOp): JsonValue.Obj {
        val pkg = requirePackageParam(item.params)
        val stateParam = reqString(item.params, "state")
        requireSafeMutationTarget(plan, item, pkg)
        val details = requirePackageDetails(pkg)
        val argv = when (stateParam) {
            "disabled" -> CommandBuilders.pmDisableUser(pkg)
            "disabled_exact" -> CommandBuilders.pmDisable(pkg)
            "disabled_until_used" -> CommandBuilders.pmDisableUntilUsed(pkg)
            "enabled" -> CommandBuilders.pmEnable(pkg)
            else -> if (caps.defaultStateSupported) CommandBuilders.pmDefaultState(pkg) else CommandBuilders.pmEnable(pkg)
        }
        runOk(argv, 20_000)
        val live = requirePackageDetails(pkg)
        val ok = when (stateParam) {
            "disabled" -> live.isDisabled
            "disabled_exact" -> live.enabled == 2
            "disabled_until_used" -> live.enabled == 4
            "enabled" -> live.enabled == 1
            else -> if (caps.defaultStateSupported) {
                live.enabled == 0 || live.enabled == 1
            } else {
                live.enabled == 1
            }
        }
        if (!ok) {
            throw OperationException("VERIFY_FAILED", "Live state did not match the requested package state (enabled=${live.enabled}).")
        }
        return buildJson {
            put("enabled", live.enabled ?: -1)
            put("disabled", live.isDisabled)
            put("defaultFallback", stateParam == "default" && !caps.defaultStateSupported)
        }
    }

    private fun executePermissionSet(plan: StoredPlan, item: PlannedOp): JsonValue.Obj {
        val pkg = requirePackageParam(item.params)
        val permission = reqString(item.params, "permission")
        val grant = reqBool(item.params, "grant")
        val userSet = optBool(item.params, "userSet")
        val userFixed = optBool(item.params, "userFixed")
        requireSafeMutationTarget(plan, item, pkg)
        val current = requirePackageDetails(pkg).runtimePermissions[permission]
            ?: throw OperationException("NOT_RUNTIME_PERMISSION", "Permission is no longer present.")
        if (current.isPolicyFixed) throw OperationException("READ_ONLY_PERMISSION", "Permission is fixed by policy.")
        val desired = desiredPermissionFlags(current.flags, grant, userSet, userFixed)
        try {
            runOk(if (grant) CommandBuilders.pmGrant(pkg, permission) else CommandBuilders.pmRevoke(pkg, permission), 20_000)
            val userSetFlags = listOf("user-set")
            val userFixedFlags = listOf("user-fixed")
            if ("USER_SET" in desired) {
                runOk(CommandBuilders.pmSetPermissionFlags(pkg, permission, *userSetFlags.toTypedArray()), 20_000)
            } else {
                runOk(CommandBuilders.pmClearPermissionFlags(pkg, permission, *userSetFlags.toTypedArray()), 20_000)
            }
            if ("USER_FIXED" in desired) {
                runOk(CommandBuilders.pmSetPermissionFlags(pkg, permission, *userFixedFlags.toTypedArray()), 20_000)
            } else {
                runOk(CommandBuilders.pmClearPermissionFlags(pkg, permission, *userFixedFlags.toTypedArray()), 20_000)
            }
            val live = requirePackageDetails(pkg).runtimePermissions[permission]
                ?: throw OperationException("VERIFY_FAILED", "Permission disappeared after apply.")
            if (live.granted != grant || live.flags != desired) {
                throw OperationException(
                    "VERIFY_FAILED",
                    "Live permission state did not match (granted=${live.granted}, flags=${live.flags}).",
                )
            }
            return buildJson {
                put("granted", live.granted)
                put("flags", jsonArr(live.flags.sorted().map { org.clopsie.app.core.jsonString(it) }))
            }
        } catch (error: Exception) {
            // A later command failing must not leave an earlier one applied with
            // no undo entry. Revert to the state read before the mutation.
            revertPermission(pkg, permission, current)
            throw error
        }
    }

    private fun revertPermission(pkg: String, permission: String, before: PackagePermissionState) {
        try {
            executor.execute(
                if (before.granted) CommandBuilders.pmGrant(pkg, permission) else CommandBuilders.pmRevoke(pkg, permission),
                20_000,
                outputCapBytes = 64 * 1024,
            )
        } catch (_: Exception) {
            // Best effort.
        }
        for ((flag, present) in listOf(
            "user-set" to ("USER_SET" in before.flags),
            "user-fixed" to ("USER_FIXED" in before.flags),
        )) {
            try {
                val argv = if (present) {
                    CommandBuilders.pmSetPermissionFlags(pkg, permission, flag)
                } else {
                    CommandBuilders.pmClearPermissionFlags(pkg, permission, flag)
                }
                executor.execute(argv, 20_000, outputCapBytes = 64 * 1024)
            } catch (_: Exception) {
                // Best effort.
            }
        }
    }

    private fun executeAppOpsSet(plan: StoredPlan, item: PlannedOp): JsonValue.Obj {
        val pkg = requirePackageParam(item.params)
        val catalog = AppOpsCatalog.find(reqString(item.params, "op"))
            ?: throw OperationException("BAD_PARAM", "App-op is not in the curated catalog.")
        val mode = reqString(item.params, "mode")
        requireSafeMutationTarget(plan, item, pkg)
        val liveBefore = readAppOpEntry(pkg, catalog.op)
            ?: throw OperationException("UNSUPPORTED_OP", "App-op is no longer reported.")
        runOk(CommandBuilders.appOpsSet(pkg, liveBefore.token, mode, catalog.uidScoped), 20_000)
        val after = readAppOpEntry(pkg, catalog.op)
        if (after == null || after.mode != mode) {
            // Revert and report unsupported instead of claiming success.
            if (liveBefore.mode in AppOpsCatalog.allModes) {
                try {
                    executor.execute(CommandBuilders.appOpsSet(pkg, liveBefore.token, liveBefore.mode, catalog.uidScoped), 20_000)
                } catch (_: Exception) {
                    // Best effort revert.
                }
            }
            throw OperationException("UNSUPPORTED_OP", "This Android build did not accept the change for this app.")
        }
        return buildJson {
            put("token", after.token)
            put("mode", after.mode)
            put("uidScoped", catalog.uidScoped)
        }
    }

    private fun executeNetPolicyGlobal(plan: StoredPlan, item: PlannedOp): JsonValue.Obj {
        val target = reqBool(item.params, "restrictBackground")
        runOk(CommandBuilders.netPolicySetGlobal(target), 20_000)
        val live = readNetGlobal() ?: throw OperationException("UNSUPPORTED_OP", "Data Saver state unavailable.")
        if (live != target) throw OperationException("VERIFY_FAILED", "Data Saver state did not change.")
        return buildJson { put("restrictBackground", live) }
    }

    private fun executeNetPolicyUid(plan: StoredPlan, item: PlannedOp): JsonValue.Obj {
        val pkg = requirePackageParam(item.params)
        val access = reqString(item.params, "access")
        requireSafeMutationTarget(plan, item, pkg)
        val uid = uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve UID.")
        val lists = readNetLists() ?: throw OperationException("UNSUPPORTED_OP", "Network lists unavailable.")
        val beforeWl = uid in lists.first
        val beforeBl = uid in lists.second
        val desiredWl = access == "whitelist"
        val desiredBl = access == "blacklist"
        try {
            if (beforeWl != desiredWl) {
                runOk(
                    CommandBuilders.netPolicySetUid("restrict-background-whitelist", uid, desiredWl),
                    20_000,
                )
            }
            if (beforeBl != desiredBl) {
                runOk(
                    CommandBuilders.netPolicySetUid("restrict-background-blacklist", uid, desiredBl),
                    20_000,
                )
            }
            val live = readNetLists() ?: throw OperationException("UNSUPPORTED_OP", "Network lists unavailable.")
            if ((uid in live.first) != desiredWl || (uid in live.second) != desiredBl) {
                throw OperationException("VERIFY_FAILED", "Background network lists did not match the requested state.")
            }
            return buildJson {
                put("uid", uid)
                put("whitelist", desiredWl)
                put("blacklist", desiredBl)
            }
        } catch (error: Exception) {
            // A failed second list write must not leave the first one applied
            // with no undo entry.
            if (beforeWl != desiredWl) tryRevertNetUid("restrict-background-whitelist", uid, beforeWl)
            if (beforeBl != desiredBl) tryRevertNetUid("restrict-background-blacklist", uid, beforeBl)
            throw error
        }
    }

    private fun tryRevertNetUid(list: String, uid: Int, present: Boolean) {
        try {
            executor.execute(
                CommandBuilders.netPolicySetUid(list, uid, present),
                20_000,
                outputCapBytes = 64 * 1024,
            )
        } catch (_: Exception) {
            // Best effort.
        }
    }

    private fun executeStopOwned(item: PlannedOp): JsonValue.Obj {
        val pid = reqLong(item.params, "pid").toInt()
        if (!executor.signalOwnedProcess(pid, hard = false)) {
            throw OperationException("NOT_OWNED", "That process is not owned by this broker.")
        }
        return buildJson { put("owned", false) }
    }

    private fun executeInputExec(
        item: PlannedOp,
        planId: String,
        journalId: String,
        emitAudit: (AuditDraft) -> Unit,
    ): Pair<JsonValue.Obj, JsonValue.Obj> {
        val steps = InputScript.parseSteps(item.params)
        val size = displaySize() ?: throw OperationException("UNSUPPORTED_OP", "Display size is unavailable.")
        val error = InputScript.validate(steps, size.first, size.second)
        if (error != null) throw OperationException("BAD_PARAM", error)
        var executed = 0
        val scriptStart = clock()
        fun checkWallTime() {
            if (clock() - scriptStart > InputScript.MAX_TOTAL_MS) {
                throw OperationException(
                    "TIMEOUT",
                    "Input script exceeded the ${InputScript.MAX_TOTAL_MS / 1000} s wall-time limit.",
                )
            }
        }
        for ((index, step) in steps.withIndex()) {
            checkWallTime()
            if (!state.isActive() || executor.isKilled()) throw OperationException("KILLED", "Kill switch active.")
            val liveSize = displaySize()
            if (liveSize != null && liveSize != size) {
                throw OperationException("DISPLAY_CHANGED", "Display size or rotation changed; script stopped.")
            }
            val stepStarted = clock()
            try {
                executeInputStep(step)
            } catch (error: OperationException) {
                emitAudit(
                    stepAuditDraft(
                        planId = planId,
                        journalId = journalId,
                        target = InputScript.auditTarget(step, index + 1),
                        result = "error",
                        errorCode = error.code,
                        durationMs = clock() - stepStarted,
                    ),
                )
                throw error
            }
            executed++
            emitAudit(
                stepAuditDraft(
                    planId = planId,
                    journalId = journalId,
                    target = InputScript.auditTarget(step, index + 1),
                    result = "ok",
                    errorCode = null,
                    durationMs = clock() - stepStarted,
                ),
            )
            checkWallTime()
        }
        val extra = buildJson {
            put("executed", executed)
            put("total", steps.size)
        }
        return buildJson { put("executed", executed) } to extra
    }

    private fun stepAuditDraft(
        planId: String,
        journalId: String,
        target: JsonValue.Obj,
        result: String,
        errorCode: String?,
        durationMs: Long,
    ): AuditDraft = AuditDraft(
        session = state.sessionId,
        actor = AuditActor("org.clopsie.app", state.allowUid, state.actorPid),
        backend = state.backendLabel,
        brokerUid = state.backendUid,
        op = "input.exec.step",
        phase = "result",
        planId = planId,
        journalId = journalId,
        target = target,
        consent = AuditConsent("destructive", true),
        result = result,
        errorCode = errorCode,
        durationMs = durationMs.coerceAtLeast(0L),
    )

    private fun executeInputStep(step: InputStep) {
        when (step.type) {
            "tap" -> runOk(
                CommandBuilders.inputTap(step.x1 ?: -1, step.y1 ?: -1),
                10_000,
            )
            "swipe" -> runOk(
                CommandBuilders.inputSwipe(
                    step.x1 ?: -1,
                    step.y1 ?: -1,
                    step.x2 ?: -1,
                    step.y2 ?: -1,
                    step.durationMs ?: 0,
                ),
                15_000,
            )
            "text" -> runOk(CommandBuilders.inputText(step.text ?: ""), 10_000)
            "key" -> runOk(CommandBuilders.inputKey(step.keyCode ?: 0), 10_000)
            "wait" -> {
                val waited = executor.sleep((step.waitMs ?: 0).toLong())
                if (!waited) throw OperationException("KILLED", "Kill switch active.")
            }
            else -> throw OperationException("BAD_PARAM", "Unknown input step.")
        }
    }

    // ------------------------------------------------------------------
    // Backup and restore (root only)
    // ------------------------------------------------------------------

    private data class BackupExecution(
        val after: JsonValue.Obj,
        val auditExtra: JsonValue.Obj,
        val journalExtra: JsonValue.Obj,
    )

    private fun executeBackupCreate(
        plan: StoredPlan,
        item: PlannedOp,
        planId: String,
        journalId: String,
        transfer: TransferContext?,
        emitAudit: (AuditDraft) -> Unit,
    ): BackupExecution {
        requireRootCapability()
        val pkg = requirePackageParam(item.params)
        requireSafeMutationTarget(plan, item, pkg)
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val versionCode = details.versionCode ?: throw OperationException("UNSUPPORTED_OP", "Could not read versionCode.")
        val sourceDir = File("/data/user/0/$pkg")
        if (!sourceDir.isDirectory) throw OperationException("NOT_FOUND", "App data directory is missing.")
        val context = fs.context(sourceDir.absolutePath)
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read live SELinux context.")
        val estimate = sizeEstimator(sourceDir.absolutePath)
        val sink = transfer?.onStreamChunk ?: throw OperationException("BAD_REQUEST", "No stream transfer was announced.")
        suspendTarget(pkg)
        val tempDir = File("/data/local/tmp/clopsie-backup-${shortId()}")
        if (!fs.mkdirs700(tempDir.absolutePath)) throw OperationException("STAGING_FAILED", "Could not create backup staging directory.")
        try {
            val collected = try {
                BackupIncludeList.collect(sourceDir, pkg)
            } catch (_: BackupIncludeList.TooManyEntries) {
                throw OperationException("BACKUP_FAILED", "App data has too many files to back up safely.")
            }
            val entries = ArrayList<String>(collected.entries.size + 1)
            // The package root header keeps its mode and owner. tar runs with
            // --no-recursion, so listing it cannot pull in excluded trees.
            val pkgEntry = BackupIncludeList.shouldInclude(pkg, isDirectory = true, isRegularFile = false)
            if (pkgEntry) entries.add(pkg)
            entries.addAll(collected.entries)
            val fileCount = collected.fileCount
            val listFile = File(tempDir, "include.list")
            if (!fs.writeFileSynced(listFile, BackupIncludeList.encodeNullSeparated(entries))) {
                throw OperationException("STAGING_FAILED", "Could not write backup include list.")
            }
            val digest = java.security.MessageDigest.getInstance("SHA-256")
            var streamed = 0L
            var tooLarge = false
            val result = executor.execute(
                CommandBuilders.tarCreateGzip("/data/user/0", listFile.absolutePath),
                180_000,
                outputCapBytes = 64 * 1024,
                captureMode = CaptureMode.HEAD,
                streamStdout = { chunk ->
                    streamed += chunk.size
                    if (streamed > MAX_BACKUP_BYTES) {
                        tooLarge = true
                        throw OperationException("BACKUP_TOO_LARGE", "Backup exceeded the 4 GiB archive limit.")
                    }
                    digest.update(chunk)
                    sink(chunk)
                },
            )
            if (tooLarge) throw OperationException("BACKUP_TOO_LARGE", "Backup exceeded the 4 GiB archive limit.")
            if (result.killed) throw OperationException("KILLED", "Kill switch active.")
            if (!result.isSuccess) {
                throw OperationException(
                    "BACKUP_FAILED",
                    "tar exited ${result.exitCode}${if (result.timedOut) " (timeout)" else ""}. Backup was not saved.",
                )
            }
            val stderr = result.stderr.lowercase()
            if (stderr.contains("permission denied") || stderr.contains("not permitted")) {
                throw OperationException("BACKUP_FAILED", "The broker could not read part of the app data (permission denied).")
            }
            if (streamed <= 0L) throw OperationException("BACKUP_FAILED", "Backup archive was empty.")
            val sha = digest.digest().let { bytes ->
                val out = StringBuilder(bytes.size * 2)
                for (b in bytes) {
                    val v = b.toInt() and 0xFF
                    out.append("0123456789abcdef"[v ushr 4])
                    out.append("0123456789abcdef"[v and 0x0F])
                }
                out.toString()
            }
            return BackupExecution(
                after = buildJson {
                    put("suspended", true)
                    put("size", streamed)
                    put("sha256", sha)
                    put("estimatedBytes", estimate)
                },
                auditExtra = buildJson {
                    put("size", streamed)
                    put("sha256", sha)
                    put("estimatedBytes", estimate)
                    put("fileCount", fileCount)
                    put("versionCode", versionCode)
                },
                journalExtra = buildJson {
                    put("size", streamed)
                    put("sha256", sha)
                    put("estimatedBytes", estimate)
                    put("fileCount", fileCount)
                    put("versionCode", versionCode)
                    put("appId", appId)
                    put("rootContext", context)
                },
            )
        } finally {
            try {
                fs.deleteRecursively(tempDir.absolutePath)
            } catch (_: Exception) {
                // best effort
            }
        }
    }

    private data class RestoreExecution(
        val after: JsonValue.Obj,
        val auditExtra: JsonValue.Obj,
        val journalExtra: JsonValue.Obj,
    )

    private fun executeRestoreApply(
        plan: StoredPlan,
        item: PlannedOp,
        planId: String,
        journalId: String,
        transfer: TransferContext?,
        emitAudit: (AuditDraft) -> Unit,
    ): RestoreExecution {
        requireRootCapability()
        val pkg = requirePackageParam(item.params)
        val archiveSize = reqLong(item.params, "archiveSize")
        val archiveSha = reqString(item.params, "archiveSha256")
        requireSafeMutationTarget(plan, item, pkg)
        val incoming = transfer?.incoming
            ?: throw OperationException("MISSING_ARCHIVE", "No archive stream was announced.")
        if (incoming.expectedSize != archiveSize || incoming.expectedSha256 != archiveSha) {
            throw OperationException("BAD_ARCHIVE", "Archive parameters do not match the plan.")
        }
        if (!incoming.await(180_000, { executor.isKilled() || !state.isActive() })) {
            if (executor.isKilled() || !state.isActive()) throw OperationException("KILLED", "Kill switch active.")
            throw OperationException(incoming.failure() ?: "STREAM_TIMEOUT", "Archive transfer did not complete.")
        }
        val archive = incoming.archiveFile
        if (archive.length() != archiveSize) {
            throw OperationException("ARCHIVE_SIZE_MISMATCH", "Archive size did not match the plan.")
        }
        val actualSha = sha256File(archive)
        if (!actualSha.equals(archiveSha, ignoreCase = true)) {
            throw OperationException("ARCHIVE_HASH_MISMATCH", "Archive SHA-256 did not match the plan.")
        }
        val scan = try {
            TarGuard.scanGzip(
                archive,
                TarPolicy(
                    packageName = pkg,
                    maxDecompressedBytes = 4L * 1024 * 1024 * 1024,
                    maxCompressedBytes = archiveSize + 1,
                ),
            )
        } catch (error: TarGuardException) {
            throw OperationException("TAR_GUARD_REJECTED", error.message ?: error.code)
        }
        if (scan.entries.isEmpty() || scan.fileCount == 0) {
            throw OperationException("TAR_GUARD_REJECTED", "Archive contains no app data files.")
        }
        val stagingDir = incoming.stagingDir
        val extractDir = File(stagingDir, "extract")
        if (!fs.mkdirs700(extractDir.absolutePath)) {
            throw OperationException("STAGING_FAILED", "Could not create restore staging directory.")
        }
        val extract = executor.execute(
            CommandBuilders.tarExtractGzip(archive.absolutePath, extractDir.absolutePath),
            120_000,
            outputCapBytes = 512 * 1024,
        )
        if (extract.killed) throw OperationException("KILLED", "Kill switch active.")
        if (!extract.isSuccess) {
            throw OperationException("EXTRACT_FAILED", "tar extraction failed (exit ${extract.exitCode}).")
        }
        val verify = StagingVerifier.verifyTree(extractDir.toPath(), pkg, scan)
        if (!verify.ok) {
            throw OperationException("STAGING_VERIFY_FAILED", verify.reason ?: "Staging verification failed.")
        }
        // L1: the archive chose modes and the extract ran without --selinux, so
        // clamp every staged entry to owner-only and prove it before the swap.
        if (!fs.normalizeStagingModes(File(extractDir, pkg).absolutePath)) {
            throw OperationException("STAGING_VERIFY_FAILED", "Could not normalize the staging modes.")
        }
        val modeCheck = StagingVerifier.verifyOwnerOnly(extractDir.toPath(), pkg)
        if (!modeCheck.ok) {
            throw OperationException(
                "STAGING_VERIFY_FAILED",
                modeCheck.reason ?: "Staging modes are not owner-only.",
            )
        }
        val details = requirePackageDetails(pkg)
        val appId = details.appId ?: uidFor(pkg) ?: throw OperationException("UID_NOT_FOUND", "Could not resolve appId.")
        val targetDir = File("/data/user/0/$pkg")
        val targetPath = targetDir.absolutePath
        val savedRootContext = fs.context(targetPath)
            ?: throw OperationException("LABEL_VERIFY_FAILED", "Could not read live root context.")
        val stagedPkg = File(extractDir, pkg)
        val stagedPath = stagedPkg.absolutePath

        // C4: set and verify ownership and labels in staging before touching live data.
        if (!fs.chownRecursive(stagedPath, appId, appId)) {
            throw OperationException("STAGING_VERIFY_FAILED", "Could not set staging ownership.")
        }
        val stagedOwnership = verifyOwnershipTree(stagedPkg, appId, emptyMap())
        if (!stagedOwnership.ok) {
            throw OperationException("STAGING_VERIFY_FAILED", stagedOwnership.reason ?: "Staging ownership verification failed.")
        }
        if (!fs.chcon(savedRootContext, stagedPath, recursive = true, timeoutMs = 120_000)) {
            throw OperationException("LABEL_VERIFY_FAILED", "Could not set the staged root SELinux context.")
        }
        val stagedRootContext = fs.context(stagedPath)
        if (stagedRootContext != savedRootContext) {
            throw OperationException("LABEL_VERIFY_FAILED", "Staged root label did not verify.")
        }
        val samplePath = sampleChildPath(stagedPkg)
        if (samplePath != null) {
            val sampleContext = fs.context(samplePath)
            if (sampleContext == null || sampleContext.contains("tmpfs") || sampleContext.contains("unlabeled")) {
                throw OperationException("LABEL_VERIFY_FAILED", "Staged child label is missing or invalid.")
            }
        }
        if (executor.isKilled() || !state.isActive()) throw OperationException("KILLED", "Kill switch active.")

        // C9: suspend the target for the whole restore and re-check before the swap.
        suspendTarget(pkg)
        val preserved = ArrayList<PreservedState>()
        for (name in listOf("cache", "code_cache", "lib")) {
            val path = File(targetDir, name).absolutePath
            val stat = fs.lstat(path) ?: continue
            if (stat.isSymlink) {
                preserved.add(
                    PreservedState(
                        name = name,
                        uid = stat.uid,
                        gid = stat.gid,
                        mode = stat.mode,
                        context = null,
                        symlinkTarget = fs.readlink(path),
                    ),
                )
            } else if (stat.isDirectory) {
                preserved.add(
                    PreservedState(
                        name = name,
                        uid = stat.uid,
                        gid = stat.gid,
                        mode = stat.mode,
                        context = fs.context(path),
                        symlinkTarget = null,
                    ),
                )
            }
        }

        val currentSize = sizeEstimator(targetPath)
        val free = fs.freeBytes("/data") ?: 0L
        val wantRollback = free > currentSize + ROLLBACK_MARGIN_BYTES
        var rollbackArchive: File? = null
        if (wantRollback) {
            val rollbackDir = File("/data/local/tmp/clopsie-rollback-${shortId()}")
            if (!fs.mkdirs700(rollbackDir.absolutePath)) {
                throw OperationException("ROLLBACK_FAILED", "Could not create rollback staging directory.")
            }
            val archiveFile = File(rollbackDir, "rollback.tar.gz")
            val listFile = File(rollbackDir, "include.list")
            val rollbackEntries = try {
                listOf(pkg) + BackupIncludeList.collect(targetDir, pkg).entries
            } catch (_: BackupIncludeList.TooManyEntries) {
                fs.deleteRecursively(rollbackDir.absolutePath)
                throw OperationException("ROLLBACK_FAILED", "App data has too many files to snapshot safely.")
            }
            fs.writeFileSynced(listFile, BackupIncludeList.encodeNullSeparated(rollbackEntries))
            val rollback = executor.execute(
                CommandBuilders.tarCreateGzipToFile("/data/user/0", listFile.absolutePath, archiveFile.absolutePath),
                120_000,
                outputCapBytes = 512 * 1024,
            )
            try {
                listFile.delete()
            } catch (_: Exception) {
                // ignore
            }
            if (!rollback.isSuccess || !archiveFile.isFile || archiveFile.length() <= 0L) {
                fs.deleteRecursively(rollbackDir.absolutePath)
                throw OperationException("ROLLBACK_FAILED", "Could not snapshot current app data; nothing was changed.")
            }
            rollbackArchive = archiveFile
        }

        val restoreId = shortId()
        val oldBackup = File(stagingDir, "old")
        if (oldBackup.exists()) {
            fs.deleteRecursively(oldBackup.absolutePath)
        }
        val stateDir = File("/data/local/tmp/clopsie-restore-state")
        if (!fs.mkdirs700(stateDir.absolutePath)) {
            throw OperationException("STATE_MARKER_FAILED", "Could not create restore state directory.")
        }
        val stateFile = File(stateDir, "STATE")
        var restoreState = RestoreState(
            id = restoreId,
            packageName = pkg,
            target = targetPath,
            staged = stagedPath,
            oldBackup = oldBackup.absolutePath,
            rollbackArchive = rollbackArchive?.absolutePath,
            phase = RestoreStateStore.PHASE_PREPARED,
            appId = appId,
            rootContext = savedRootContext,
            preserved = preserved,
            startedAtMs = clock(),
            stagingRoot = stagingDir.absolutePath,
        )
        RestoreStateStore.write(stateFile, restoreState)
        fs.chmod(stateFile.absolutePath, "600")

        var movedOld = false
        var swapped = false
        try {
            if (executor.isKilled() || !state.isActive()) throw OperationException("KILLED", "Kill switch active.")
            if (!fs.moveNoClobber(targetDir, oldBackup)) {
                throw OperationException("SWAP_FAILED", "Could not move the existing app data aside.")
            }
            movedOld = true
            restoreState = restoreState.copy(phase = RestoreStateStore.PHASE_OLD_MOVED)
            RestoreStateStore.write(stateFile, restoreState)
            fs.chmod(stateFile.absolutePath, "600")

            // C9: re-check pidof right before the swap.
            if (pidsof(pkg).isNotEmpty()) {
                throw OperationException("TARGET_RUNNING", "The target app started again before the swap; restore aborted.")
            }
            if (executor.isKilled() || !state.isActive()) throw OperationException("KILLED", "Kill switch active.")
            if (!fs.moveNoClobber(stagedPkg, targetDir)) {
                throw OperationException("SWAP_FAILED", "Could not move staged data into place.")
            }
            swapped = true
            restoreState = restoreState.copy(phase = RestoreStateStore.PHASE_NEW_MOVED)
            RestoreStateStore.write(stateFile, restoreState)
            fs.chmod(stateFile.absolutePath, "600")

            // Preserve cache/code_cache/lib and their captured ownership.
            for (entry in preserved) {
                val oldEntry = File(oldBackup, entry.name)
                val targetEntry = File(targetDir, entry.name)
                if (oldEntry.exists() && !targetEntry.exists()) {
                    fs.moveNoClobber(oldEntry, targetEntry)
                }
            }
            if (!fs.chownRecursive(targetPath, appId, appId)) {
                throw OperationException("OWNERSHIP_VERIFY_FAILED", "Could not apply ownership to restored data.")
            }
            for (entry in preserved) {
                val path = File(targetDir, entry.name).absolutePath
                if (entry.symlinkTarget != null) {
                    val liveLink = fs.readlink(path)
                    if (liveLink != entry.symlinkTarget) {
                        throw OperationException("PRESERVE_FAILED", "Preserved symlink ${entry.name} changed.")
                    }
                    continue
                }
                fs.chown(path, entry.uid, entry.gid)
                fs.chmod(path, Integer.toOctalString(entry.mode and 0x1FF).padStart(3, '0'), recursive = false)
                entry.context?.let { ctx -> fs.chcon(ctx, path, recursive = true) }
            }
            if (!fs.chcon(savedRootContext, targetPath)) {
                throw OperationException("LABEL_VERIFY_FAILED", "Could not apply the root SELinux context.")
            }
            val overrides = LinkedHashMap<String, Pair<Int, Int>>()
            for (entry in preserved) {
                if (entry.symlinkTarget == null) {
                    overrides[entry.name] = entry.uid to entry.gid
                }
            }
            val liveOwnership = verifyOwnershipTree(targetDir, appId, overrides)
            if (!liveOwnership.ok) {
                throw OperationException("OWNERSHIP_VERIFY_FAILED", liveOwnership.reason ?: "Ownership verification failed.")
            }
            val liveContext = fs.context(targetPath)
            if (liveContext != savedRootContext) {
                throw OperationException("LABEL_VERIFY_FAILED", "Live root label did not verify.")
            }
            val liveSample = sampleChildPath(targetDir)
            if (liveSample != null) {
                val ctx = fs.context(liveSample)
                if (ctx == null || ctx.contains("tmpfs") || ctx.contains("unlabeled")) {
                    throw OperationException("LABEL_VERIFY_FAILED", "Live child label did not verify.")
                }
            }
            restoreState = restoreState.copy(phase = RestoreStateStore.PHASE_COMMITTED)
            RestoreStateStore.write(stateFile, restoreState)
            fs.chmod(stateFile.absolutePath, "600")
            try {
                if (oldBackup.exists()) fs.deleteRecursively(oldBackup.absolutePath)
            } catch (_: Exception) {
                // old data no longer needed; startup cleanup can finish
            }
            // Delete the rollback archive and the staging tree while the STATE
            // marker still names them, so a crash cannot orphan them. The marker
            // is kept when a deletion fails so startup recovery retries it.
            if (cleanupRestoreArtifacts(stateFile, stagingDir, rollbackArchive)) {
                rollbackArchive = null
            }
            movedOld = false
            swapped = false
            return RestoreExecution(
                after = buildJson {
                    put("restored", true)
                    put("rollbackArchive", rollbackArchive?.absolutePath ?: "")
                    put("entries", scan.entries.size)
                    put("fileBytes", scan.fileBytes)
                    put("decompressedBytes", scan.decompressedBytes)
                },
                auditExtra = buildJson {
                    put("restored", true)
                    put("entries", scan.entries.size)
                    put("fileBytes", scan.fileBytes)
                    put("decompressedBytes", scan.decompressedBytes)
                    put("archiveSha256", archiveSha)
                    put("rollbackAvailable", rollbackArchive != null)
                    put("versionCode", reqLong(item.params, "versionCode"))
                },
                journalExtra = buildJson {
                    put("rollbackArchive", rollbackArchive?.absolutePath ?: "")
                    put("archiveSha256", archiveSha)
                    put("versionCode", reqLong(item.params, "versionCode"))
                },
            )
        } catch (error: OperationException) {
            val rolledBack = rollbackSwap(fs, targetDir, oldBackup, stagedPkg, movedOld, swapped, restoreState)
            if (rolledBack) {
                if (cleanupRestoreArtifacts(stateFile, stagingDir, rollbackArchive)) {
                    rollbackArchive = null
                }
            }
            throw error
        } catch (error: Exception) {
            val rolledBack = rollbackSwap(fs, targetDir, oldBackup, stagedPkg, movedOld, swapped, restoreState)
            if (rolledBack) {
                if (cleanupRestoreArtifacts(stateFile, stagingDir, rollbackArchive)) {
                    rollbackArchive = null
                }
            }
            throw OperationException("RESTORE_FAILED", error.message ?: error.javaClass.simpleName)
        }
    }

    /** Deletes restore artifacts first and clears the STATE marker only when they are gone. */
    private fun cleanupRestoreArtifacts(stateFile: File, stagingDir: File, rollbackArchive: File?): Boolean =
        RestoreStateStore.cleanupArtifactsThenClearState(
            stateFile = stateFile,
            stagingRoot = stagingDir,
            rollbackArchive = rollbackArchive,
        ) { dir ->
            try {
                fs.deleteRecursively(dir.absolutePath)
            } catch (_: Exception) {
                // verified below
            }
            !dir.exists()
        }

    private fun rollbackSwap(
        fs: RootFs,
        targetDir: File,
        oldBackup: File,
        stagedPkg: File,
        movedOld: Boolean,
        swapped: Boolean,
        state: RestoreState,
    ): Boolean {
        return try {
            if (swapped) {
                // Move any preserved entries merged from oldBackup back into oldBackup first.
                if (oldBackup.isDirectory) {
                    for (entry in state.preserved) {
                        val newEntry = File(targetDir, entry.name)
                        val oldEntry = File(oldBackup, entry.name)
                        if (newEntry.exists() && !oldEntry.exists()) {
                            fs.moveNoClobber(newEntry, oldEntry)
                        }
                    }
                }
                if (targetDir.exists()) {
                    val failedNew = File(stagedPkg.parentFile ?: File("/data/local/tmp"), "failed-new-${shortId()}")
                    if (!fs.moveNoClobber(targetDir, failedNew)) return false
                }
            }
            if (movedOld && oldBackup.exists()) {
                if (!fs.moveNoClobber(oldBackup, targetDir)) return false
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun suspendTarget(pkg: String) {
        val stop = executor.execute(CommandBuilders.forceStop(pkg), 20_000, outputCapBytes = 64 * 1024)
        if (!stop.isSuccess) {
            throw OperationException("SUSPEND_FAILED", "Could not force-stop $pkg (exit ${stop.exitCode}).")
        }
        repeat(4) { attempt ->
            if (pidsof(pkg).isEmpty()) return
            if (attempt < 3) executor.sleep(250)
        }
        throw OperationException("TARGET_RUNNING", "$pkg is still running after force-stop.")
    }

    private data class OwnershipCheck(val ok: Boolean, val reason: String? = null)

    private fun verifyOwnershipTree(
        root: File,
        appId: Int,
        overrides: Map<String, Pair<Int, Int>>,
    ): OwnershipCheck {
        if (!root.exists()) return OwnershipCheck(false, "Expected directory is missing.")
        fun check(file: File, topName: String?): OwnershipCheck {
            val stat = fs.lstat(file.absolutePath)
                ?: return OwnershipCheck(false, "Could not stat ${file.name}.")
            if (stat.isSymlink) {
                if (stat.uid != appId || stat.gid != appId) {
                    return OwnershipCheck(false, "Symlink owner mismatch for ${file.name}.")
                }
                return OwnershipCheck(true)
            }
            if (!stat.isDirectory && !stat.isRegular) {
                return OwnershipCheck(false, "Special file in app data: ${file.name}.")
            }
            val expected = overrides[topName ?: file.name]
            val wantUid = expected?.first ?: appId
            val wantGid = expected?.second ?: appId
            if (stat.uid != wantUid || stat.gid != wantGid) {
                return OwnershipCheck(false, "Ownership mismatch for ${file.name} (${stat.uid}:${stat.gid}).")
            }
            if (stat.isDirectory) {
                val children = file.listFiles() ?: return OwnershipCheck(true)
                for (child in children) {
                    val result = check(child, topName ?: child.name)
                    if (!result.ok) return result
                }
            }
            return OwnershipCheck(true)
        }
        return check(root, null)
    }

    private fun sampleChildPath(dir: File): String? {
        val children = dir.listFiles()?.sortedBy { it.name } ?: return null
        val preferred = children.firstOrNull { it.isFile } ?: children.firstOrNull { it.isDirectory }
        return preferred?.absolutePath
    }

    private fun requireRootCapability() {
        if (!caps.rootUid) {
            throw OperationException("ROOT_REQUIRED", "This operation needs root (UID 0). The shell bridge cannot read app data.")
        }
        if (!caps.mountNamespaceShared) {
            throw OperationException("MOUNT_NS_ISOLATED", caps.backupBlockReason ?: "MOUNT_NS_ISOLATED")
        }
        if (!caps.backupRestoreAvailable) {
            throw OperationException("CAPABILITY_MISSING", caps.backupBlockReason ?: "Backup/restore capability check failed.")
        }
    }

    // ------------------------------------------------------------------
    // Read helpers
    // ------------------------------------------------------------------

    private fun runOk(argv: List<String>, timeoutMs: Long): ExecResult {
        val result = executor.execute(argv, timeoutMs, outputCapBytes = 2 * 1024 * 1024)
        if (result.killed) throw OperationException("KILLED", "Kill switch active.")
        if (!result.isSuccess) {
            throw OperationException(
                "EXEC_FAILED",
                "${argv.firstOrNull()?.substringAfterLast('/') ?: "command"} failed (exit ${result.exitCode}" +
                    (if (result.timedOut) ", timeout" else "") + ").",
            )
        }
        return result
    }

    private fun bestEffort(argv: List<String>, timeoutMs: Long): String {
        return try {
            val result = executor.execute(argv, timeoutMs, outputCapBytes = 128 * 1024)
            if (result.isSuccess) result.stdoutText() else ""
        } catch (_: Exception) {
            ""
        }
    }

    private fun requirePackageParam(params: JsonValue.Obj): String {
        val pkg = reqString(params, "package")
        return validatePackageString(pkg)
    }

    private fun validatePackageString(pkg: String): String {
        try {
            CommandBuilders.requirePackage(pkg)
        } catch (error: IllegalArgumentException) {
            throw OperationException("BAD_PACKAGE", error.message ?: "Invalid package name.")
        }
        return pkg
    }

    private fun installedSet(): Set<String> {
        val result = runOk(CommandBuilders.pmListPackages("all"), 15_000)
        return PackageListParser.installed(result.stdoutText())
    }

    private fun requireInstalled(pkg: String): String {
        validatePackageString(pkg)
        if (pkg !in installedSet()) throw OperationException("NOT_INSTALLED", "Package is not installed.")
        return pkg
    }

    private fun requirePackageDetails(pkg: String): org.clopsie.app.bridge.commands.PackageDetails {
        val result = runOk(CommandBuilders.dumpsysPackage(pkg), 15_000)
        return PackageDetailsParser.parse(pkg, result.stdoutText())
    }

    private fun requireInstalledAndDetails(pkg: String): org.clopsie.app.bridge.commands.PackageDetails {
        validatePackageString(pkg)
        if (pkg !in installedSet()) throw OperationException("NOT_INSTALLED", "Package is not installed.")
        return requirePackageDetails(pkg)
    }

    private fun uidFor(pkg: String): Int? {
        val result = executor.execute(CommandBuilders.pmListPackageUid(pkg), 10_000, outputCapBytes = 128 * 1024)
        if (!result.isSuccess) return null
        return PackageListParser.uidFor(result.stdoutText(), pkg)
    }

    private fun pidsof(pkg: String): List<Int> {
        val result = executor.execute(CommandBuilders.pidof(pkg), 10_000, outputCapBytes = 64 * 1024)
        if (result.killed) throw OperationException("KILLED", "Kill switch active.")
        if (result.exitCode != 0 && result.stdout.isEmpty()) return emptyList()
        return PidofParser.parse(result.stdoutText()).toList().sorted()
    }

    private fun displaySize(): Pair<Int, Int>? {
        val result = executor.execute(CommandBuilders.wmSize(), 10_000, outputCapBytes = 64 * 1024)
        if (!result.isSuccess) return null
        return WmSizeParser.parse(result.stdoutText())
    }

    private fun readAppOpEntry(pkg: String, catalogOp: String): org.clopsie.app.bridge.commands.AppOpEntry? {
        val result = executor.execute(CommandBuilders.appOpsGet(pkg), 15_000, outputCapBytes = 1024 * 1024)
        if (result.killed) throw OperationException("KILLED", "Kill switch active.")
        if (!result.isSuccess) return null
        return AppOpsParser.entryFor(result.stdoutText(), catalogOp)
    }

    private fun readNetGlobal(): Boolean? {
        val result = executor.execute(CommandBuilders.netPolicyGetGlobal(), 10_000, outputCapBytes = 64 * 1024)
        if (!result.isSuccess) return null
        return NetPolicyParser.parseGlobalRestrictBackground(result.stdoutText())
    }

    private fun readNetLists(): Pair<Set<Int>, Set<Int>>? {
        val wl = executor.execute(CommandBuilders.netPolicyListWhitelist(), 10_000, outputCapBytes = 256 * 1024)
        val bl = executor.execute(CommandBuilders.netPolicyListBlacklist(), 10_000, outputCapBytes = 256 * 1024)
        if (!wl.isSuccess || !bl.isSuccess) return null
        return NetPolicyParser.parseUidList(wl.stdoutText()) to NetPolicyParser.parseUidList(bl.stdoutText())
    }

    private fun readGuards(): DynamicGuards {
        val packageRegex = Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+")
        fun packageFromComponent(text: String): String? {
            for (line in text.lines().asReversed()) {
                val trimmed = line.trim()
                if (trimmed.isEmpty() || trimmed == "null") continue
                val component = trimmed.substringBefore(' ')
                if (component.contains('/')) {
                    val pkg = component.substringBefore('/')
                    if (packageRegex.matches(pkg)) return pkg
                }
                if (packageRegex.matches(component)) return component
            }
            return null
        }
        fun packagesFromRole(text: String): LinkedHashSet<String> {
            val result = LinkedHashSet<String>()
            for (line in text.lines()) {
                val trimmed = line.trim()
                if (trimmed.isEmpty() || trimmed == "null") continue
                for (match in packageRegex.findAll(trimmed)) result.add(match.value)
            }
            return result
        }
        fun packagesFromComponents(text: String, separator: Char): Set<String> {
            val result = LinkedHashSet<String>()
            if (text.isBlank() || text.trim() == "null") return result
            for (part in text.trim().split(separator)) {
                val component = part.trim()
                if (component.isEmpty()) continue
                val pkg = component.substringBefore('/')
                if (packageRegex.matches(pkg)) result.add(pkg)
            }
            return result
        }
        val unverified = LinkedHashSet<String>()
        fun probe(argv: List<String>): GuardProbe {
            return try {
                val exec = executor.execute(argv, 5_000, outputCapBytes = 128 * 1024)
                GuardProbe(if (exec.isSuccess) exec.stdoutText() else "", exec.isSuccess)
            } catch (_: Exception) {
                GuardProbe("", false)
            }
        }
        fun adminsFromPolicy(text: String): Set<String> {
            val result = LinkedHashSet<String>()
            var inSection = false
            for (line in text.lines()) {
                if (line.contains("Enabled Device Admins")) {
                    inSection = true
                    continue
                }
                if (!inSection) continue
                val trimmed = line.trim()
                if (trimmed.isEmpty()) continue
                val indent = line.length - line.trimStart().length
                if (indent <= 2) break
                if (indent == 4 && trimmed.contains('/')) {
                    val adminPkg = trimmed.substringBefore('/')
                    if (packageRegex.matches(adminPkg)) result.add(adminPkg)
                }
            }
            return result
        }
        val homeProbe = probe(CommandBuilders.homeResolveActivity())
        val home = packageFromComponent(homeProbe.text)
        if (!homeProbe.ok || home == null) unverified.add("launcher")
        val imeProbe = probe(CommandBuilders.settingsGetSecure("default_input_method"))
        val defaultIme = packageFromComponent(imeProbe.text)
        if (!imeProbe.ok || defaultIme == null) unverified.add("keyboard")
        val enabledImes = packagesFromComponents(probe(CommandBuilders.imeList()).text, '\n')
        val imeSet = LinkedHashSet<String>(enabledImes)
        defaultIme?.let { imeSet.add(it) }
        val smsRole = probe(CommandBuilders.roleHolders("android.app.role.SMS"))
        val smsSetting = probe(CommandBuilders.settingsGetSecure("sms_default_application"))
        val sms = packagesFromRole(smsRole.text)
        packageFromComponent(smsSetting.text)?.let { sms.add(it) }
        if (!smsRole.ok && !smsSetting.ok) unverified.add("SMS app")
        val dialerRole = probe(CommandBuilders.roleHolders("android.app.role.DIALER"))
        val dialerSetting = probe(CommandBuilders.settingsGetSecure("dialer_default_application"))
        val dialer = packagesFromRole(dialerRole.text)
        packageFromComponent(dialerSetting.text)?.let { dialer.add(it) }
        if (!dialerRole.ok && !dialerSetting.ok) unverified.add("dialer")
        val adminProbe = probe(CommandBuilders.dpmList())
        val admins = if (adminProbe.ok) {
            LinkedHashSet(packageRegex.findAll(adminProbe.text).map { it.value }.toList())
        } else {
            // dpm list is missing on older Android; dumpsys is the fallback.
            val policyProbe = probe(CommandBuilders.dumpsysDevicePolicy())
            if (policyProbe.ok) {
                LinkedHashSet(adminsFromPolicy(policyProbe.text))
            } else {
                unverified.add("device admins")
                LinkedHashSet()
            }
        }
        val accessibilityProbe = probe(CommandBuilders.settingsGetSecure("enabled_accessibility_services"))
        val accessibility = packagesFromComponents(accessibilityProbe.text, ':')
        if (!accessibilityProbe.ok) unverified.add("accessibility services")
        val vpnProbe = probe(CommandBuilders.settingsGetSecure("always_on_vpn_app"))
        val vpn = packageFromComponent(vpnProbe.text)
        if (!vpnProbe.ok) unverified.add("always-on VPN")
        return DynamicGuards(
            launcherPackages = home?.let { setOf(it) } ?: emptySet(),
            inputMethodPackages = imeSet,
            defaultImePackage = defaultIme,
            dialerPackages = dialer,
            smsPackages = sms,
            deviceAdminPackages = admins,
            accessibilityPackages = accessibility,
            alwaysOnVpnPackage = vpn,
            unverified = unverified,
        )
    }

    private data class GuardProbe(val text: String, val ok: Boolean)

    private fun safetyConfirmFor(pkg: String): String? {
        val decision = PackageSafety.check(pkg, readGuards())
        return when (decision) {
            is SafetyDecision.Blocked -> throw OperationException(decision.code, decision.reason)
            is SafetyDecision.SoftBlocked -> pkg
            is SafetyDecision.Allowed -> null
        }
    }

    private fun enabledStateJson(enabled: Int?, disabled: Boolean): JsonValue.Obj = buildJson {
        put("enabled", enabled ?: -1)
        put("disabled", disabled)
    }

    private fun enabledLabel(enabled: Int?): String = when (enabled) {
        0 -> "Default (enabled)"
        1 -> "Enabled"
        2 -> "Disabled"
        3 -> "Disabled for user"
        4 -> "Disabled until used"
        else -> "Unknown"
    }

    private fun parseParamsJson(params: JsonValue.Obj): JsonValue.Obj = params

    private fun reqString(obj: JsonValue.Obj, key: String): String = try {
        obj.requireString(key)
    } catch (_: JsonException) {
        throw OperationException("BAD_PARAM", "Missing or invalid string parameter \"$key\".")
    }

    private fun optString(obj: JsonValue.Obj, key: String): String? = try {
        obj.optString(key)
    } catch (_: JsonException) {
        throw OperationException("BAD_PARAM", "Invalid string parameter \"$key\".")
    }

    private fun reqLong(obj: JsonValue.Obj, key: String): Long = try {
        obj.optLong(key) ?: throw OperationException("BAD_PARAM", "Missing parameter \"$key\".")
    } catch (_: JsonException) {
        throw OperationException("BAD_PARAM", "Invalid number parameter \"$key\".")
    }

    private fun optLong(obj: JsonValue.Obj, key: String): Long? = try {
        obj.optLong(key)
    } catch (_: JsonException) {
        throw OperationException("BAD_PARAM", "Invalid number parameter \"$key\".")
    }

    private fun reqBool(obj: JsonValue.Obj, key: String): Boolean {
        val raw = obj.fields[key] as? JsonValue.Bool
            ?: throw OperationException("BAD_PARAM", "Missing or invalid boolean parameter \"$key\".")
        return raw.value
    }

    private fun optBool(obj: JsonValue.Obj, key: String): Boolean? {
        val value = obj.fields[key] ?: return null
        if (value is JsonValue.Null) return null
        return (value as? JsonValue.Bool)?.value
            ?: throw OperationException("BAD_PARAM", "Invalid boolean parameter \"$key\".")
    }

    private fun checkKeys(obj: JsonValue.Obj, allowed: Set<String>) {
        val unknown = obj.fields.keys.filter { it !in allowed }
        if (unknown.isNotEmpty()) {
            throw OperationException("BAD_PARAM", "Unknown parameter(s): ${unknown.joinToString(", ")}.")
        }
    }

    private fun shortId(): String = UUID.randomUUID().toString().replace("-", "").take(12)

    private fun sha256File(file: File): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        val bytes = digest.digest()
        val out = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            out.append("0123456789abcdef"[v ushr 4])
            out.append("0123456789abcdef"[v and 0x0F])
        }
        return out.toString()
    }

    companion object {
        const val ROLLBACK_MARGIN_BYTES = 64L * 1024 * 1024
        const val MAX_BACKUP_BYTES = 4L * 1024 * 1024 * 1024

        fun estimateDirectoryBytes(path: String): Long {
            val root = File(path)
            if (!root.isDirectory) return 0L
            var total = 0L
            val stack = ArrayDeque<File>()
            stack.add(root)
            val base = File("/data/user/0")
            while (stack.isNotEmpty()) {
                val dir = stack.removeLast()
                val children = try {
                    dir.listFiles() ?: continue
                } catch (_: Exception) {
                    continue
                }
                for (child in children) {
                    val relative = try {
                        child.relativeTo(base).path.replace('\\', '/')
                    } catch (_: Exception) {
                        child.name
                    }
                    val attrs = try {
                        Files.readAttributes(child.toPath(), BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
                    } catch (_: Exception) {
                        continue
                    }
                    if (attrs.isSymbolicLink) continue
                    if (attrs.isDirectory) {
                        val segments = relative.split('/')
                        if (segments.size == 2 && segments[1] in setOf("cache", "code_cache", "lib")) continue
                        stack.add(child)
                    } else if (attrs.isRegularFile) {
                        total += attrs.size()
                    }
                }
            }
            return total
        }
    }
}
