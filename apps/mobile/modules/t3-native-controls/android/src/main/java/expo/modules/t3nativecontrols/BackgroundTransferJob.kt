package expo.modules.t3nativecontrols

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
import androidx.annotation.RequiresApi
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Keeps the app's process and network while a transfer the user started runs in the app. Android
 * cuts both seconds after the app leaves the screen, except during a user-initiated data transfer
 * job. The transfer itself stays in the app; the job only shows a notification until it ends.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
class BackgroundTransferJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    // Android can start the job again after the app's process died; the transfer died with it.
    val title = running[params.jobId] ?: return false
    getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW)
    )
    val openApp = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val notification = Notification.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(title)
      .setProgress(0, 0, true)
      .setContentIntent(openApp)
      .build()
    setNotification(
      params,
      NOTIFICATION_ID_BASE + params.jobId,
      notification,
      JOB_END_NOTIFICATION_POLICY_REMOVE
    )
    return true
  }

  override fun onStopJob(params: JobParameters) = false

  companion object {
    private const val CHANNEL = "t3_downloads"

    // A range of its own, so a transfer never replaces one of the app's other notifications.
    private const val NOTIFICATION_ID_BASE = 0x7D10_0000
    private val nextId = AtomicInteger(1)
    private val running = ConcurrentHashMap<Int, String>()

    fun begin(context: Context, title: String): Int {
      val id = nextId.getAndIncrement()
      running[id] = title
      val scheduled = runCatching {
        // The default request rules out VPNs. Any network will do, validated or not.
        val network = NetworkRequest.Builder()
          .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
          .build()
        val job = JobInfo.Builder(id, ComponentName(context, BackgroundTransferJob::class.java))
          .setUserInitiated(true)
          .setRequiredNetwork(network)
          .build()
        scheduler(context).schedule(job) == JobScheduler.RESULT_SUCCESS
      }.getOrDefault(false)
      // Without the job the transfer still works while the app stays on screen.
      if (!scheduled) running.remove(id)
      return if (scheduled) id else 0
    }

    fun end(context: Context, id: Int) {
      running.remove(id)
      runCatching { scheduler(context).cancel(id) }
    }

    private fun scheduler(context: Context) =
      context.getSystemService(JobScheduler::class.java).forNamespace("background-transfers")
  }
}

/** An id for [endBackgroundTransfer], or 0 when there is no job (always before Android 14). */
fun beginBackgroundTransfer(context: Context, title: String): Int =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
    BackgroundTransferJob.begin(context.applicationContext, title)
  } else {
    0
  }

fun endBackgroundTransfer(context: Context, id: Int) {
  if (id != 0 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
    BackgroundTransferJob.end(context.applicationContext, id)
  }
}
