package expo.modules.t3voicetranscription

import android.content.Context
import android.net.Uri
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONException
import org.json.JSONObject

private const val KEY_AUDIO = "audio"
private const val KEY_META = "meta"
private const val KEY_ENDPOINT = "endpoint"
private const val KEY_PATH = "path"
private const val CONNECT_TIMEOUT_MS = 30_000
private const val READ_TIMEOUT_MS = 120_000
private const val PROBE_TIMEOUT_MS = 10_000
private const val NEWLINE = 10
private const val FOREGROUND_NOTIFICATION_ID = 0x7601

/** Scheduled by the system, so an upload continues after the app is closed or killed. */
class VoiceUploadWorker(context: Context, parameters: WorkerParameters) :
  CoroutineWorker(context, parameters) {
  override suspend fun doWork(): Result =
    withContext(Dispatchers.IO) {
      val audio = File(requireNotNull(inputData.getString(KEY_AUDIO)))
      val meta = File(requireNotNull(inputData.getString(KEY_META)))
      // The outbox removes both files once the job is finished, which also ends stale work.
      if (!audio.exists() || !meta.exists()) return@withContext Result.success()
      // Work from an app before the T3 proxy; the outbox schedules the upload again.
      val endpoint = inputData.getString(KEY_ENDPOINT) ?: return@withContext Result.failure()
      try {
        if (upload(audio, meta, File(requireNotNull(Uri.parse(endpoint).path)))) {
          Result.success()
        } else {
          Result.retry()
        }
      } catch (_: IOException) {
        Result.retry()
      }
    }

  /** Expedited work runs as a foreground service before Android 12, which needs a notification. */
  override suspend fun getForegroundInfo(): ForegroundInfo =
    ForegroundInfo(
      FOREGROUND_NOTIFICATION_ID,
      voiceDeliveryNotification(
        applicationContext,
        "Sending voice message",
        "Uploading the recording"
      )
    )

  /**
   * A rejected upload retries too: the audio must stay deliverable until it is on the server.
   * The base URL is read per attempt, since the app renews it whenever it reconnects to T3.
   * The live preview streamed most of the recording already, so only the rest is sent when the
   * service still holds it; its hash check sends the whole file again on any doubt.
   */
  @Suppress("ReturnCount") // An endpoint the app has not written yet ends the attempt as a retry.
  private fun upload(audio: File, meta: File, endpoint: File): Boolean {
    if (!endpoint.exists()) return false
    val base = endpoint.readText().trim()
    if (base.isEmpty()) return false
    val path = requireNotNull(inputData.getString(KEY_PATH))
    val size = audio.length()
    val sha256 = sha256Hex(audio)
    val streamed = streamedBytes(base + path.replaceFirst("/v1/jobs/", "/v1/live/"))
    if (streamed in 1..size) {
      val status = put(base + path, audio, meta, streamed, size, sha256)
      if (status != HttpURLConnection.HTTP_CONFLICT) return status in 200..299
    }
    return put(base + path, audio, meta, 0, size, sha256) in 200..299
  }

  /** Zero when the service has no preview of it, including services from before resuming. */
  private fun streamedBytes(url: String): Long {
    val connection = URL(url).openConnection() as HttpURLConnection
    return try {
      connection.connectTimeout = PROBE_TIMEOUT_MS
      connection.readTimeout = PROBE_TIMEOUT_MS
      if (connection.responseCode != HttpURLConnection.HTTP_OK) return 0
      JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
        .optLong("received", 0)
    } catch (_: IOException) {
      0
    } catch (_: JSONException) {
      0
    } finally {
      connection.disconnect()
    }
  }

  @Suppress("LongParameterList") // The target, both files and the byte range of one PUT.
  private fun put(
    url: String,
    audio: File,
    meta: File,
    from: Long,
    size: Long,
    sha256: String
  ): Int {
    val metaBytes = meta.readBytes()
    val connection =
      URL("$url?from=$from&size=$size&sha256=$sha256").openConnection() as HttpURLConnection
    try {
      connection.requestMethod = "PUT"
      connection.doOutput = true
      connection.connectTimeout = CONNECT_TIMEOUT_MS
      connection.readTimeout = READ_TIMEOUT_MS
      connection.setRequestProperty("Content-Type", "application/octet-stream")
      connection.setFixedLengthStreamingMode(metaBytes.size + 1L + size - from)
      connection.outputStream.use { output ->
        output.write(metaBytes)
        output.write(NEWLINE)
        FileInputStream(audio).use { input ->
          input.channel.position(from)
          input.copyTo(output)
        }
      }
      return connection.responseCode
    } finally {
      connection.disconnect()
    }
  }

  companion object {
    @Suppress("LongParameterList") // Mirrors enqueueUpload from JS.
    fun enqueue(
      context: Context,
      id: String,
      audioUri: String,
      metaUri: String,
      endpointUri: String,
      path: String
    ) {
      val request =
        OneTimeWorkRequestBuilder<VoiceUploadWorker>()
          .setConstraints(
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
          )
          // Starts now even with the app put away; without quota it still runs as soon as allowed.
          .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
          .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
          .setInputData(
            workDataOf(
              KEY_AUDIO to requireNotNull(Uri.parse(audioUri).path),
              KEY_META to requireNotNull(Uri.parse(metaUri).path),
              KEY_ENDPOINT to endpointUri,
              KEY_PATH to path
            )
          )
          .build()
      val workManager = WorkManager.getInstance(context)
      val name = "voice-upload-$id"
      val existing = workManager.getWorkInfosForUniqueWork(name)
      existing.addListener(
        {
          // A retry would sit out its backoff after a reconnect; only a running upload is kept.
          val running =
            runCatching { existing.get() }.getOrNull().orEmpty().any {
              it.state == WorkInfo.State.RUNNING
            }
          val policy = if (running) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.REPLACE
          workManager.enqueueUniqueWork(name, policy, request)
        },
        Runnable::run
      )
    }
  }
}

private fun sha256Hex(file: File): String {
  val digest = MessageDigest.getInstance("SHA-256")
  FileInputStream(file).use { input ->
    val buffer = ByteArray(64 * 1024)
    while (true) {
      val count = input.read(buffer)
      if (count < 0) break
      digest.update(buffer, 0, count)
    }
  }
  return digest.digest().joinToString("") { "%02x".format(it) }
}
