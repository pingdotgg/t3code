package expo.modules.t3screenrecording

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.File

internal const val ACTION_STOP_RECORDING = "expo.modules.t3screenrecording.STOP"
private const val CHANNEL_ID = "t3-screen-recording"
private const val NOTIFICATION_ID = 3774

private class Session(
  val token: String,
  val file: File,
  val maxBytes: Long,
  val startedAt: Long,
  val capture: ScreenCapture,
  val overlay: RecordingOverlay?,
)

/** Holds the screen capture in the foreground; Android requires it for MediaProjection and the microphone. */
class ScreenRecordingService : Service() {
  private var session: Session? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    ScreenRecordings.service = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val request = if (intent?.action == ACTION_STOP_RECORDING) null else ScreenRecordings.takeRequest()
    when {
      request == null -> stop("stopped")
      session != null -> request.onStarted(IllegalStateException("A screen recording is already running."))
      else -> {
        val error = runCatching { begin(request) }.exceptionOrNull()
        if (error != null) {
          ScreenRecordings.cancel()
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
          stopSelf()
        }
        request.onStarted(error)
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    stop("system")
    if (ScreenRecordings.service === this) ScreenRecordings.service = null
    super.onDestroy()
  }

  /** Finalizes the recording and hands the result to JS. Safe to call more than once. */
  fun stop(reason: String) {
    val current = session
    if (current == null) {
      stopSelf()
      return
    }
    session = null
    current.overlay?.remove()
    val usable = current.capture.finish()
    val durationMs = SystemClock.elapsedRealtime() - current.startedAt
    ScreenRecordings.finish(
      if (usable) {
        mapOf(
          "token" to current.token,
          "uri" to Uri.fromFile(current.file).toString(),
          "sizeBytes" to current.file.length().toDouble(),
          "durationMs" to durationMs.toDouble(),
          "maxBytes" to current.maxBytes.toDouble(),
          "reason" to reason,
        )
      } else {
        mapOf("token" to current.token, "error" to "empty")
      },
    )
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  private fun begin(request: StartRequest) {
    val options = request.options
    val audio = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    val startedAtWall = System.currentTimeMillis()
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(options, startedAtWall), serviceTypes(audio))
    val projection = getSystemService(MediaProjectionManager::class.java)
      .getMediaProjection(request.resultCode, request.data)
      ?: error("Screen capture is not available.")
    val directory = ScreenRecordings.directory(this).apply { mkdirs() }
    val recording = ActiveRecording(options.token, startedAtWall)
    ScreenRecordings.begin(this, recording)
    val file = File(directory, "$startedAtWall.mp4")
    val maxBytes = options.maxBytes.toLong()
    val capture = ScreenCapture(this, projection, file, audio, maxBytes, ::stop)
    val startedAt = SystemClock.elapsedRealtime()
    val overlay = if (Settings.canDrawOverlays(this)) {
      runCatching { RecordingOverlay(this, options.stopLabel, startedAt) { stop("stopped") }.apply { show() } }
        .getOrNull()
    } else {
      null
    }
    session = Session(options.token, file, maxBytes, startedAt, capture, overlay)
  }

  private fun serviceTypes(audio: Boolean): Int = when {
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && audio ->
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
    else -> 0
  }

  private fun notification(options: StartOptions, startedAtWall: Long): Notification {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel(CHANNEL_ID, options.channelName, NotificationManager.IMPORTANCE_LOW),
      )
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    val stop = PendingIntent.getService(
      this,
      1,
      Intent(this, ScreenRecordingService::class.java).setAction(ACTION_STOP_RECORDING),
      PendingIntent.FLAG_IMMUTABLE,
    )
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.drawable.t3_screen_recording_notification)
      .setContentTitle(options.title)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setWhen(startedAtWall)
      .setShowWhen(true)
      .setUsesChronometer(true)
      .setContentIntent(open)
      .addAction(R.drawable.t3_screen_recording_stop, options.stopLabel, stop)
      .build()
  }
}
