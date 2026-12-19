package expo.modules.t3screenrecording

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Display
import java.io.File

private const val FRAME_RATE = 30
private const val VIDEO_BIT_RATE = 1_500_000
private const val AUDIO_BIT_RATE = 64_000
private const val AUDIO_SAMPLE_RATE = 44_100

/** Records the default display, and the microphone when [audio] is set, into [file] as H.264/AAC MP4. */
@Suppress("TooGenericExceptionCaught") // Setup releases what it acquired before rethrowing.
internal class ScreenCapture(
  context: Context,
  private val projection: MediaProjection,
  private val file: File,
  audio: Boolean,
  maxBytes: Long,
  onEnded: (reason: String) -> Unit,
) {
  private val handler = Handler(Looper.getMainLooper())
  private val recorder: MediaRecorder = newRecorder(context)
  private val callback = object : MediaProjection.Callback() {
    override fun onStop() {
      onEnded("system")
    }
  }
  private var display: VirtualDisplay? = null

  init {
    val metrics = realMetrics(context)
    val size = captureSize(metrics.widthPixels, metrics.heightPixels)
    try {
      recorder.apply {
        if (audio) setAudioSource(MediaRecorder.AudioSource.MIC)
        setVideoSource(MediaRecorder.VideoSource.SURFACE)
        setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        setOutputFile(file.absolutePath)
        setVideoEncoder(MediaRecorder.VideoEncoder.H264)
        setVideoSize(size.width, size.height)
        setVideoFrameRate(FRAME_RATE)
        setVideoEncodingBitRate(VIDEO_BIT_RATE)
        if (audio) {
          setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
          setAudioChannels(1)
          setAudioSamplingRate(AUDIO_SAMPLE_RATE)
          setAudioEncodingBitRate(AUDIO_BIT_RATE)
        }
        setMaxFileSize(recordingSizeLimit(maxBytes))
        setOnInfoListener { _, what, _ ->
          if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) handler.post { onEnded("limit") }
        }
        setOnErrorListener { _, _, _ -> handler.post { onEnded("system") } }
        prepare()
      }
      // Android 14 requires the callback before the virtual display is created.
      projection.registerCallback(callback, handler)
      display = projection.createVirtualDisplay(
        "T3ScreenRecording",
        size.width,
        size.height,
        metrics.densityDpi,
        DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
        recorder.surface,
        null,
        handler,
      )
      recorder.start()
    } catch (error: Exception) {
      release()
      file.delete()
      throw error
    }
  }

  /**
   * Finalizes the file and releases everything. Returns whether [file] is a playable recording:
   * MediaRecorder writes the MP4 index on stop, and throws there when no frame arrived.
   */
  fun finish(): Boolean {
    val usable = runCatching { recorder.stop() }.isSuccess && file.length() > 0
    release()
    if (!usable) file.delete()
    return usable
  }

  private fun release() {
    display?.release()
    display = null
    recorder.reset()
    recorder.release()
    projection.unregisterCallback(callback)
    projection.stop()
  }
}

// Deprecated, but still the size of the whole default display, which is what is captured.
@Suppress("DEPRECATION")
private fun realMetrics(context: Context): DisplayMetrics {
  val metrics = DisplayMetrics()
  context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(metrics)
  return metrics
}

private fun newRecorder(context: Context): MediaRecorder =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
    MediaRecorder(context)
  } else {
    @Suppress("DEPRECATION")
    MediaRecorder()
  }
