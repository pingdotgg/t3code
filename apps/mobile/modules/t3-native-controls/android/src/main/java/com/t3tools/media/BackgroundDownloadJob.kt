package com.t3tools.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Keeps the app's network while a download the user started runs. Android 15 and later cut it
 * seconds after the app leaves the screen, except during a user-initiated transfer. The download
 * itself runs in the app as before; the job only shows a notification until it ends.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
class BackgroundDownloadJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    // Android can start the job again after the app's process dies, but the download died with it.
    val name = running[params.jobId] ?: return false
    getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW),
    )
    val openApp = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val notification = Notification.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_download_done)
      .setContentTitle(name)
      .setProgress(0, 0, true)
      .setContentIntent(openApp)
      .build()
    setNotification(
      params,
      NOTIFICATION_ID_BASE + params.jobId,
      notification,
      JOB_END_NOTIFICATION_POLICY_REMOVE,
    )
    return true
  }

  override fun onStopJob(params: JobParameters) = false

  companion object {
    private const val CHANNEL = "t3_downloads"

    // A range of its own, so a download never replaces one of the app's other notifications.
    private const val NOTIFICATION_ID_BASE = 0x7D10_0000
    private val nextId = AtomicInteger(1)
    private val running = ConcurrentHashMap<Int, String>()

    fun begin(context: Context, name: String): Int {
      val id = nextId.getAndIncrement()
      running[id] = name
      val result = runCatching {
        // The default request rules out VPNs. Any network will do, validated or not.
        val network = NetworkRequest.Builder()
          .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
          .build()
        val job = JobInfo.Builder(id, ComponentName(context, BackgroundDownloadJob::class.java))
          .setUserInitiated(true)
          .setRequiredNetwork(network)
          .build()
        scheduler(context).schedule(job)
      }
      if (result.getOrNull() == JobScheduler.RESULT_SUCCESS) return id
      // Without the job the download still works while the app stays on screen.
      Log.w(
        "BackgroundDownloadJob",
        "Could not keep the network for a download",
        result.exceptionOrNull(),
      )
      running.remove(id)
      return 0
    }

    fun end(context: Context, id: Int) {
      running.remove(id)
      runCatching { scheduler(context).cancel(id) }
    }

    private fun scheduler(context: Context) =
      context.getSystemService(JobScheduler::class.java).forNamespace("background-downloads")
  }
}

/** An id for [endBackgroundDownload], or 0 if there is no job (always before Android 14). */
fun beginBackgroundDownload(context: Context, name: String): Int =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
    BackgroundDownloadJob.begin(context, name)
  } else {
    0
  }

fun endBackgroundDownload(context: Context, id: Int) {
  if (id != 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
    BackgroundDownloadJob.end(context, id)
  }
}
