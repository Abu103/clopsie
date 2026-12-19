package org.clopsie.app.bridge.commands

enum class OpKind {
    READ,
    MUTATE,
    INPUT,
    BACKUP,
    RESTORE,
}

data class OpSpec(
    val id: String,
    val kind: OpKind,
    val rootOnly: Boolean = false,
    val destructive: Boolean = false,
    val description: String,
)

/**
 * Closed opcode registry. Any op not in this table is rejected before any
 * validation or process launch.
 */
object OperationCatalog {
    val specs: List<OpSpec> = listOf(
        OpSpec("packages.list", OpKind.READ, description = "List installed packages with UIDs."),
        OpSpec("packages.details", OpKind.READ, description = "Read package details with dumpsys."),
        OpSpec("permissions.get", OpKind.READ, description = "Read runtime permission state."),
        OpSpec("appops.get", OpKind.READ, description = "Read app-op modes."),
        OpSpec("netpolicy.get", OpKind.READ, description = "Read background network policy."),
        OpSpec("logs.dropboxIndex", OpKind.READ, description = "List dropbox crash report tags."),
        OpSpec("logs.dropboxPrint", OpKind.READ, description = "Read one allowlisted dropbox tag."),
        OpSpec("logs.logcat", OpKind.READ, description = "Read logcat buffers."),
        OpSpec("logs.pids", OpKind.READ, description = "Resolve package PIDs."),
        OpSpec("display.info", OpKind.READ, description = "Read current display bounds."),
        OpSpec("package.setEnabled", OpKind.MUTATE, description = "Enable or disable a package."),
        OpSpec("permission.set", OpKind.MUTATE, description = "Grant or revoke a runtime permission."),
        OpSpec("appops.set", OpKind.MUTATE, description = "Change a curated app-op mode."),
        OpSpec("netpolicy.setGlobal", OpKind.MUTATE, description = "Change device-wide Data Saver."),
        OpSpec("netpolicy.setUid", OpKind.MUTATE, description = "Change app background network access."),
        OpSpec("record.stopOwned", OpKind.MUTATE, description = "Stop a broker-tracked recording child only."),
        OpSpec(
            "input.exec",
            OpKind.INPUT,
            destructive = true,
            description = "Run a validated input script.",
        ),
        OpSpec(
            "backup.create",
            OpKind.BACKUP,
            rootOnly = true,
            destructive = true,
            description = "Stream a force-stopped app data backup.",
        ),
        OpSpec(
            "restore.apply",
            OpKind.RESTORE,
            rootOnly = true,
            destructive = true,
            description = "Validate and swap staged app data from a backup archive.",
        ),
    )

    private val byId: Map<String, OpSpec> = specs.associateBy { it.id }

    fun find(id: String): OpSpec? = byId[id]

    fun isMutating(spec: OpSpec): Boolean = spec.kind != OpKind.READ

    fun allIds(): Set<String> = byId.keys
}
