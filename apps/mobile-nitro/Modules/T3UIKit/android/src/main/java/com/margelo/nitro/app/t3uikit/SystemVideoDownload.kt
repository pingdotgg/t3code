package com.margelo.nitro.app.t3uikit

import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Environment
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

private val UNSAFE_FILE_NAME_CHARACTER = Regex("[\\\\/:*?\"<>|\\u0000-\\u001f\\u007f]")

/**
 * Saves a remote video to Movies/T3 Code through the system downloader. Android cuts this app's own
 * connections a few seconds after it leaves the screen; the system's transfer keeps running, picks
 * up after a dropped connection, and finishes even when this process is gone.
 *
 * Returns "saved", "cancelled" (the user stopped it from its notification), or "failed" when the
 * system could not take or finish it, so the caller can still download in-process.
 */
internal suspend fun downloadVideoToMovies(
  context: Context,
  url: String,
  mimeType: String,
  name: String
): String {
  val manager = context.getSystemService(DownloadManager::class.java)
  val fileName = name.replace(UNSAFE_FILE_NAME_CHARACTER, "_").trim().trim('.').ifEmpty { "video" }
  val id = runCatching {
    checkNotNull(manager).enqueue(
      DownloadManager.Request(Uri.parse(url))
        .setMimeType(mimeType)
        .setTitle(fileName)
        .setDestinationInExternalPublicDir(Environment.DIRECTORY_MOVIES, "T3 Code/$fileName")
    )
  }.getOrNull()
  return if (manager == null || id == null) "failed" else awaitDownload(context, manager, id)
}

private suspend fun awaitDownload(context: Context, manager: DownloadManager, id: Long): String {
  return suspendCancellableCoroutine { continuation ->
    val settled = AtomicBoolean(false)
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(receiverContext: Context, intent: Intent) {
        val status = manager.query(DownloadManager.Query().setFilterById(id))?.use { cursor ->
          if (cursor.moveToFirst()) {
            cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
          } else {
            null
          }
        }
        val outcome = when (status) {
          DownloadManager.STATUS_SUCCESSFUL -> "saved"
          DownloadManager.STATUS_FAILED -> "failed"
          // Cancelling from the notification removes the download.
          null -> "cancelled"
          else -> return
        }
        if (!settled.compareAndSet(false, true)) return
        context.unregisterReceiver(this)
        if (outcome == "failed") manager.remove(id)
        continuation.resume(outcome)
      }
    }
    val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
    // The system's download provider sends the broadcast, so the receiver has to be exported.
    ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
    continuation.invokeOnCancellation {
      if (settled.compareAndSet(false, true)) context.unregisterReceiver(receiver)
    }
    // The download may have ended before the receiver was registered.
    receiver.onReceive(context, Intent())
  }
}
