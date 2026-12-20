/**
 * Fixed identifiers for `clopsie bridge setup`.
 *
 * These are the values the Android app ships with (application id in
 * `android/app/build.gradle.kts`, accessibility service in
 * `android/app/src/main/AndroidManifest.xml`, and bridge port in
 * `BridgeProtocol.DEFAULT_PORT`). The Android side owns them; this module only
 * mirrors them so the CLI can act over ADB without guessing.
 */

export const CLOPSIE_PACKAGE = "org.clopsie.app";

export const CLOPSIE_ACCESSIBILITY_SERVICE =
  `${CLOPSIE_PACKAGE}/org.clopsie.app.interactions.InteractionAccessibilityService`;

/** Agent Bridge TLS listener port on the phone (docs/contracts/agent-bridge-v1.md). */
export const BRIDGE_DEFAULT_PORT = 47924;

/** Android `minSdk` from the app module; older devices cannot run this APK. */
export const MIN_SDK = 26;

export const WRITE_SECURE_SETTINGS = "android.permission.WRITE_SECURE_SETTINGS";

/** Secure settings keys used to enable an accessibility service from adb shell. */
export const ACCESSIBILITY_SERVICES_KEY = "enabled_accessibility_services";
export const ACCESSIBILITY_ENABLED_KEY = "accessibility_enabled";