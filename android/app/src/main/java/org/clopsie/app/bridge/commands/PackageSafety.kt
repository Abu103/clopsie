package org.clopsie.app.bridge.commands

/**
 * Pure package safety policy evaluated by the broker for every mutating
 * operation, at plan time and again immediately before execution.
 */
data class DynamicGuards(
    val launcherPackages: Set<String> = emptySet(),
    val inputMethodPackages: Set<String> = emptySet(),
    val defaultImePackage: String? = null,
    val dialerPackages: Set<String> = emptySet(),
    val smsPackages: Set<String> = emptySet(),
    val deviceAdminPackages: Set<String> = emptySet(),
    val accessibilityPackages: Set<String> = emptySet(),
    val alwaysOnVpnPackage: String? = null,
    /** Guard categories whose probe command failed. Non-empty means fail closed. */
    val unverified: Set<String> = emptySet(),
)

sealed interface SafetyDecision {
    data object Allowed : SafetyDecision
    data class Blocked(val code: String, val reason: String) : SafetyDecision
    data class SoftBlocked(val code: String, val reason: String) : SafetyDecision
}

object PackageSafety {
    /** Never overridable. Clopsie core, system UI, telephony, installers, network, root managers and Shizuku. */
    val hardBlockedPackages: Set<String> = setOf(
        "org.clopsie.app",
        "android",
        "com.android.systemui",
        "com.android.settings",
        "com.android.phone",
        "com.android.server.telecom",
        "com.android.shell",
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller",
        "com.android.providers.settings",
        "com.android.providers.media",
        "com.android.providers.media.module",
        "com.android.providers.telephony",
        "com.android.providers.contacts",
        "com.android.networkstack",
        "com.android.networkstack.tethering",
        "com.android.networkstack.permissionconfig",
        "com.android.tethering",
        "com.android.bluetooth",
        "com.android.nfc",
        "com.android.keychain",
        "com.android.certinstaller",
        "com.android.wifi.resources",
        "com.android.wifi",
        "com.android.se",
        "com.android.localtransport",
        "com.android.externalstorage",
        "com.android.documentsui",
        "com.android.mtp",
        "com.android.dynsystem",
        "com.android.rkpdapp",
        "com.android.ons",
        "com.android.stk",
        "com.android.smspush",
        "com.android.phone.common",
        // Root managers and Shizuku-family servers.
        "com.topjohnwu.magisk",
        "me.weishu.kernelsu",
        "com.rifsxd.ksunext",
        "me.bmax.apatch",
        "eu.chainfire.supersu",
        "com.noshufou.android.su",
        "com.koushikdutta.superuser",
        "moe.shizuku.privileged.api",
        "af.shizuku.plus.api",
        "me.yuki.sui",
        "com.kingroot.kinguser",
        "com.kingo.root",
    )

    /** Prefix families for core system packages. */
    val hardBlockedPrefixes: List<String> = listOf(
        "com.android.systemui",
        "com.android.settings",
        "com.android.providers.settings",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller",
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.android.networkstack",
        "com.android.providers.telephony",
        "com.android.server.telecom",
        "com.android.wifi.resources",
        "com.android.bluetooth",
        "com.android.nfc",
        "com.topjohnwu.magisk",
    )

    /** Explicit minimal soft blocklist: requires typed package confirmation in addition to normal consent. */
    val softBlockedPackages: Set<String> = setOf(
        "com.google.android.webview",
        "com.android.webview",
        "com.google.android.trichromelibrary",
        "com.google.android.gms",
        "com.android.vending",
        "com.android.documentui",
        "com.google.android.setupwizard",
    )

    fun check(packageName: String, guards: DynamicGuards = DynamicGuards()): SafetyDecision {
        if (packageName == "org.clopsie.app") {
            return SafetyDecision.Blocked("BLOCKED_CORE", "Clopsie will not change its own package.")
        }
        if (packageName == "android") {
            return SafetyDecision.Blocked("BLOCKED_CORE", "The Android framework package cannot be changed.")
        }
        if (packageName in hardBlockedPackages) {
            return SafetyDecision.Blocked(
                "BLOCKED_CORE",
                "Needed by Android or another core function. Clopsie will not change it.",
            )
        }
        val prefix = hardBlockedPrefixes.firstOrNull { packageName.startsWith("$it.") || packageName == it }
        if (prefix != null) {
            return SafetyDecision.Blocked("BLOCKED_CORE", "Part of a protected Android core package family ($prefix).")
        }
        if (guards.unverified.isNotEmpty()) {
            return SafetyDecision.Blocked(
                "GUARDS_UNAVAILABLE",
                "Could not verify which apps are your launcher, keyboard, dialer or other protected apps" +
                    " (${guards.unverified.sorted().joinToString(", ")}). Nothing was changed; try again.",
            )
        }
        if (packageName in guards.launcherPackages) {
            return SafetyDecision.Blocked(
                "BLOCKED_LAUNCHER",
                "This is your current launcher. Disabling it can leave you without a home screen.",
            )
        }
        if (packageName == guards.defaultImePackage || packageName in guards.inputMethodPackages && guards.inputMethodPackages.size <= 1) {
            return SafetyDecision.Blocked(
                "BLOCKED_IME",
                "This is your current or only enabled keyboard. Disabling it would leave you unable to type.",
            )
        }
        if (packageName in guards.dialerPackages) {
            return SafetyDecision.Blocked("BLOCKED_DIALER", "This is your dialer. Disabling it can break calling and emergency access.")
        }
        if (packageName in guards.smsPackages) {
            return SafetyDecision.Blocked("BLOCKED_SMS", "This is your messaging app. Disabling it can break SMS and verification codes.")
        }
        if (packageName in guards.deviceAdminPackages) {
            return SafetyDecision.Blocked("BLOCKED_ADMIN", "This package is an active device administrator.")
        }
        if (packageName in guards.accessibilityPackages) {
            return SafetyDecision.Blocked("BLOCKED_ACCESSIBILITY", "This package provides an enabled accessibility service.")
        }
        if (packageName == guards.alwaysOnVpnPackage) {
            return SafetyDecision.Blocked("BLOCKED_VPN", "This package is your always-on VPN.")
        }
        if (packageName in softBlockedPackages || packageName.startsWith("com.android.webview.")) {
            return SafetyDecision.SoftBlocked(
                "SOFT_BLOCKED",
                "Changing this package can break other apps. Type the package name to confirm.",
            )
        }
        return SafetyDecision.Allowed
    }
}
