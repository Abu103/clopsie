package org.clopsie.app.recording

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri

object RecordingShare {
    fun shareChooser(context: Context, entry: RecordingEntry): Intent {
        val uri = Uri.parse(entry.mediaUri)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "video/mp4"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, entry.displayName)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            clipData = ClipData.newRawUri(entry.displayName, uri)
        }
        val chooser = Intent.createChooser(send, "Share recording")
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (context !is Activity) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return chooser
    }

    fun share(context: Context, entry: RecordingEntry): Boolean = try {
        if (entry.mediaUri.isBlank()) return false
        context.startActivity(shareChooser(context, entry))
        true
    } catch (_: Exception) {
        false
    }
}
