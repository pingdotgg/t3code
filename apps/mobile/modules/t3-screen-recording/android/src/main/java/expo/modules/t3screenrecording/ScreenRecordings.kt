package expo.modules.t3screenrecording

import android.content.Context
import android.content.Intent
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.File

/** User-visible text comes from JS so it follows the app's translations. */
class StartOptions : Record {
  @Field var token: String = ""

  @Field var maxBytes: Double = 0.0

  @Field var channelName: String = ""

  @Field var title: String = ""

  @Field var stopLabel: String = ""
}

internal class StartRequest(
  val resultCode: Int,
  val data: Intent,
  val options: StartOptions,
  val onStarted: (Throwable?) -> Unit,
)

internal class ActiveRecording(val token: String, val startedAt: Long)

/**
 * Process-wide recording state, shared by the module and the service. A finished result stays
 * here until JS takes it, so a JS reload during or after a recording still receives it.
 */
internal object ScreenRecordings {
  @Volatile var listener: (() -> Unit)? = null

  @Volatile var service: ScreenRecordingService? = null

  @Volatile var request: StartRequest? = null

  @Volatile var active: ActiveRecording? = null
    private set

  @Volatile private var finished: Map<String, Any?>? = null

  fun directory(context: Context): File = File(context.cacheDir, "screen-recordings")

  fun state(): Map<String, Any?> {
    val current = active
    return mapOf(
      "recording" to (current != null),
      "token" to current?.token,
      "startedAt" to current?.startedAt,
    )
  }

  @Synchronized
  fun takeRequest(): StartRequest? = request.also { request = null }

  /** Removes recordings JS never took, except a finished one still waiting for it. */
  @Synchronized
  fun begin(context: Context, recording: ActiveRecording) {
    val kept = finished?.get("uri") as? String
    directory(context).listFiles()?.forEach { file ->
      if (kept == null || !kept.endsWith(file.name)) file.delete()
    }
    active = recording
    listener?.invoke()
  }

  @Synchronized
  fun finish(result: Map<String, Any?>) {
    active = null
    finished = result
    listener?.invoke()
  }

  @Synchronized
  fun cancel() {
    active = null
    listener?.invoke()
  }

  @Synchronized
  fun takeFinished(): Map<String, Any?>? = finished.also { finished = null }
}
