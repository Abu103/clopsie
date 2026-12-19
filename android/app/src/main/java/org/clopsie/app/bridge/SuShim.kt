package org.clopsie.app.bridge

/**
 * Clopsie's own root launcher shim. It launches only BrokerMain from the
 * installed Clopsie base APK and accepts no arbitrary command. Secrets and
 * socket parameters arrive on the broker's stdin (C1), never as arguments.
 */
object SuShim {
    const val BROKER_CLASS = "org.clopsie.app.bridge.broker.BrokerMain"

    fun shellQuote(value: String): String = "'" + value.replace("'", "'\\''") + "'"

    /**
     * Fixed shim body evaluated by the root manager's `su -c` shell after
     * positional parameters have been set with `set --`.
     */
    val shimScript: String = """
        set -eu
        if [ "${'$'}#" -ne 3 ]; then
          echo "clopsie-su-shim: bad argument count" >&2
          exit 64
        fi
        APK_PATH="${'$'}1"
        SOCKET_NAME="${'$'}2"
        BROKER_CLASS="${'$'}3"

        case "${'$'}APK_PATH" in
          /data/app/*/org.clopsie.app-*/base.apk) ;;
          *) echo "clopsie-su-shim: bad apk path" >&2; exit 65 ;;
        esac
        case "${'$'}SOCKET_NAME" in
          clopsie-su-bridge-v1-[0-9a-f]*) ;;
          *) echo "clopsie-su-shim: bad socket name" >&2; exit 66 ;;
        esac
        [ "${'$'}BROKER_CLASS" = "org.clopsie.app.bridge.broker.BrokerMain" ] || {
          echo "clopsie-su-shim: bad broker class" >&2
          exit 67
        }

        INSTALLED_APK="${'$'}(/system/bin/pm path org.clopsie.app 2>/dev/null | /system/bin/sed -n 's/^package://p' | /system/bin/head -n 1)"
        [ -n "${'$'}INSTALLED_APK" ] && [ "${'$'}APK_PATH" = "${'$'}INSTALLED_APK" ] || {
          echo "clopsie-su-shim: apk path mismatch" >&2
          exit 68
        }

        export CLASSPATH="${'$'}APK_PATH"
        exec /system/bin/app_process /system/bin "${'$'}BROKER_CLASS" "${'$'}SOCKET_NAME"
    """.trimIndent()

    fun buildSuCommand(apkPath: String, socketName: String): String {
        require(apkPath.startsWith("/data/app/") && apkPath.endsWith("/base.apk")) { "Invalid APK path." }
        require(BridgeAuth.isValidSocketName(socketName)) { "Invalid socket name." }
        return "set -- ${shellQuote(apkPath)} ${shellQuote(socketName)} ${shellQuote(BROKER_CLASS)}\n$shimScript"
    }
}
