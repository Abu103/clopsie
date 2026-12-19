package org.clopsie.app.link

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import java.util.Locale

/** FileProvider access and safe open/share/delete actions for received Link files. */
object LinkInbox {
    fun inboxRoot(context: Context): File = File(context.applicationContext.filesDir, "link/inbox")

    fun isInsideInbox(context: Context, file: File): Boolean = isWithin(inboxRoot(context), file)

    internal fun isWithin(root: File, file: File): Boolean = try {
        val rootPath = root.canonicalFile.toPath()
        val filePath = file.canonicalFile.toPath()
        filePath.startsWith(rootPath) && filePath != rootPath
    } catch (_: Exception) {
        false
    }

    fun uriFor(context: Context, file: File): Uri? {
        if (!isInsideInbox(context, file) || !file.isFile) return null
        return try {
            FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        } catch (_: Exception) {
            null
        }
    }

    fun openReceived(context: Context, file: File): Boolean {
        val uri = uriFor(context, file) ?: return false
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeTypeFor(file.name))
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            clipData = ClipData.newRawUri(file.name, uri)
        }
        return startChooser(context, intent, "Open ${file.name}")
    }

    fun shareReceived(context: Context, file: File): Boolean {
        val uri = uriFor(context, file) ?: return false
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mimeTypeFor(file.name)
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, file.name)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            clipData = ClipData.newRawUri(file.name, uri)
        }
        return startChooser(context, send, "Share ${file.name}")
    }

    private fun startChooser(context: Context, intent: Intent, title: String): Boolean {
        val chooser = Intent.createChooser(intent, title).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(chooser)
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: Exception) {
            false
        }
    }

    /** Delete a received file only when it resolves inside the app inbox. */
    fun deleteReceived(context: Context, file: File): Boolean {
        if (!isInsideInbox(context, file)) return false
        if (!file.exists()) return true
        if (!file.isFile) return false
        val deleted = try {
            file.delete()
        } catch (_: Exception) {
            false
        }
        if (!deleted) return false
        val root = inboxRoot(context).canonicalFile
        var parent = try {
            file.canonicalFile.parentFile
        } catch (_: Exception) {
            null
        }
        while (parent != null && parent != root && parent.path.startsWith(root.path + File.separator)) {
            val children = parent.listFiles()
            if (children != null && children.isEmpty() && parent.delete()) {
                parent = parent.parentFile
            } else {
                break
            }
        }
        return true
    }

    fun mimeTypeFor(name: String): String = when (name.substringAfterLast('.', "").lowercase(Locale.US)) {
        "mp4", "m4v" -> "video/mp4"
        "jpg", "jpeg" -> "image/jpeg"
        "png" -> "image/png"
        "webp" -> "image/webp"
        "txt", "arec" -> "text/plain"
        "json" -> "application/json"
        "pdf" -> "application/pdf"
        else -> "application/octet-stream"
    }
}
