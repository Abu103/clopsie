package org.clopsie.app.agentbridge

import org.clopsie.app.link.sanitizeDisplayText

/**
 * Pure notification copy for the Agent Bridge foreground service (issue #60).
 * While a peer is connected or subscribed the notification is the visible
 * indicator: the title names the peer and the Stop action ends the session and
 * turns remote control off. Text is the signal; color is redundant.
 */
object BridgeNotificationPolicy {
    const val LISTENING_TITLE = "Clopsie Agent Bridge is listening"

    private fun sanitizedPeer(controllingPeerName: String?): String? =
        controllingPeerName
            ?.let { sanitizeDisplayText(it, maxCodePoints = 80) }
            ?.takeIf { it.isNotEmpty() }

    fun title(controllingPeerName: String?): String {
        val peer = sanitizedPeer(controllingPeerName) ?: return LISTENING_TITLE
        return "Clopsie Agent Bridge: $peer is controlling this phone"
    }

    fun text(controllingPeerName: String?, listening: Boolean): String {
        val peer = sanitizedPeer(controllingPeerName)
        return when {
            peer != null ->
                "$peer is controlling this phone. Stop ends the session and turns remote control off."
            listening ->
                "Listening for paired PCs on port ${BridgeProtocol.DEFAULT_PORT} · only PCs paired in Link can connect"
            else ->
                "Starting the Agent Bridge listener"
        }
    }

    fun detail(controllingPeerName: String?): String {
        val peer = sanitizedPeer(controllingPeerName)
        val prefix = if (peer != null) {
            "Remote control is active for $peer. Stop ends the session and turns remote control off. "
        } else {
            ""
        }
        return prefix +
            "A paired PC can see and control this screen while the bridge runs. " +
            "Only PCs paired in Clopsie Link and allowed for remote control on this phone can connect; " +
            "passwords are never typed by the bridge, and Clopsie excludes its own screen. " +
            "Android 15+ stops dataSync services after about six hours; Clopsie stops cleanly, " +
            "and you can start it again from Clopsie Settings."
    }

    fun actionLabel(controllingPeerName: String?): String = "Stop"
}
