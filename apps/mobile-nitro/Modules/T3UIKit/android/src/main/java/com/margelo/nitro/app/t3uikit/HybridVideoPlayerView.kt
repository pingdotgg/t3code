package com.margelo.nitro.app.t3uikit

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.PixelCopy
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.VideoView
import androidx.core.content.FileProvider
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class HybridVideoPlayerView
private constructor(
  private val root: FrameLayout,
  private val videoView: ResumableVideoView,
  override val nativeState: ViewState,
) : HybridVideoPlayerViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaPlayer: MediaPlayer? = null
  private var loadedUrl = ""
  private var controllerAttached: Boolean? = null
  private var onReadyListener: Callback<(width: Double, height: Double, durationSec: Double) -> Unit>? = null
  private var onErrorListener: Callback<(message: String) -> Unit>? = null

  override var url: String = ""
  override var autoplay: Boolean = false
  override var muted: Boolean = false
    set(value) {
      field = value
      applyVolume()
    }
  override var loop: Boolean = false
    set(value) {
      field = value
      mediaPlayer?.isLooping = value
    }
  override var showsControls: Boolean = true
    set(value) {
      field = value
      updateController()
    }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    updateController()
    if (url != loadedUrl) {
      loadedUrl = url
      loadVideo(url)
    }
  }

  override fun play() {
    mainHandler.post { videoView.start() }
  }

  override fun pause() {
    mainHandler.post { if (videoView.isPlaying) videoView.pause() }
  }

  private val frameCopyGeneration = AtomicInteger()

  override fun cancelVideoFrameCopy() {
    frameCopyGeneration.incrementAndGet()
  }

  override fun copyVideoFrame(): Promise<Unit> {
    val generation = frameCopyGeneration.get()
    return Promise.async {
      val context = videoView.context
      val frame = withContext(Dispatchers.Main) {
        val size = videoView.holder.surfaceFrame
        val bitmap = Bitmap.createBitmap(size.width(), size.height(), Bitmap.Config.ARGB_8888)
        val result = suspendCoroutine<Int> { continuation ->
          PixelCopy.request(videoView, bitmap, { continuation.resume(it) }, mainHandler)
        }
        check(result == PixelCopy.SUCCESS)
        bitmap
      }
      val file = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "t3code/video-frames").apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - 86_400_000L
        dir.listFiles()?.filter { it.lastModified() < cutoff }?.forEach { it.delete() }
        val png = File.createTempFile("frame-", ".png", dir)
        try {
          png.outputStream().use { check(frame.compress(Bitmap.CompressFormat.PNG, 100, it)) }
        } finally {
          frame.recycle()
        }
        png
      }
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
      val clipboard = checkNotNull(context.getSystemService(ClipboardManager::class.java))
      withContext(Dispatchers.Main) {
        if (frameCopyGeneration.get() == generation) {
          clipboard.setPrimaryClip(ClipData.newUri(context.contentResolver, file.name, uri))
        }
      }
    }
  }

  override fun setOnReady(
    listener: Callback<(width: Double, height: Double, durationSec: Double) -> Unit>?,
  ) {
    onReadyListener = listener
  }

  override fun setOnError(listener: Callback<(message: String) -> Unit>?) {
    onErrorListener = listener
  }

  private fun applyVolume() {
    val v = if (muted) 0f else 1f
    runCatching { mediaPlayer?.setVolume(v, v) }
  }

  private fun updateController() {
    if (controllerAttached == showsControls) return
    controllerAttached = showsControls
    if (showsControls) {
      val controller = MediaController(videoView.context)
      controller.setAnchorView(videoView)
      videoView.setMediaController(controller)
    } else {
      videoView.setMediaController(null)
    }
  }

  private fun loadVideo(urlString: String) {
    videoView.stopPlayback()
    videoView.resetResume()
    mediaPlayer = null
    if (urlString.isBlank()) return
    videoView.setOnPreparedListener { mp ->
      mediaPlayer = mp
      mp.isLooping = loop
      applyVolume()
      val duration = if (mp.duration > 0) mp.duration / 1000.0 else 0.0
      onReadyListener?.callAndForget(
        mp.videoWidth.toDouble(),
        mp.videoHeight.toDouble(),
        duration,
      )
      val resumeAt = videoView.takeResumePosition()
      when {
        resumeAt != null -> videoView.seekTo(maxOf(resumeAt, 1))
        autoplay -> videoView.start()
        else -> videoView.seekTo(1)
      }
    }
    videoView.setOnErrorListener { _, what, extra ->
      onErrorListener?.callAndForget("Could not play video ($what/$extra).")
      true
    }
    videoView.setVideoURI(Uri.parse(urlString))
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridVideoPlayerViewSpec.Companion {
    override fun constructor(): HybridVideoPlayerView {
      val context = AndroidHost.context
      val root = FrameLayout(context).apply { setBackgroundColor(Color.BLACK) }
      val videoView = ResumableVideoView(context)
      root.addView(
        videoView,
        FrameLayout.LayoutParams(
          FrameLayout.LayoutParams.MATCH_PARENT,
          FrameLayout.LayoutParams.MATCH_PARENT,
          Gravity.CENTER,
        ),
      )
      return HybridVideoPlayerView(root, videoView, ViewState(root))
    }
  }
}

/**
 * VideoView releases its player when its surface goes away (the app is hidden) and prepares the clip
 * again from the start when the surface returns. Keep where playback stood, stay paused, and skip the
 * audio focus request that reopening makes until the user plays again.
 */
private class ResumableVideoView(context: Context) : VideoView(context) {
  private var resumeAt: Int? = null
  private var focusDeferred = false
  // The same instance VideoView uses, so a null listener names the same focus owner.
  private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  override fun onWindowVisibilityChanged(visibility: Int) {
    val hiding = visibility != VISIBLE && resumeAt == null
    if (hiding) resumeAt = currentPosition
    super.onWindowVisibilityChanged(visibility)
    if (hiding) {
      // Release only abandons focus while the request type is set, so give it up ourselves.
      focusDeferred = true
      setAudioFocusRequest(AudioManager.AUDIOFOCUS_NONE)
      @Suppress("DEPRECATION") audioManager.abandonAudioFocus(null)
    }
  }

  fun takeResumePosition(): Int? = resumeAt.also { resumeAt = null }

  fun resetResume() {
    resumeAt = null
    restoreAudioFocusRequest()
  }

  override fun start() {
    if (focusDeferred) {
      restoreAudioFocusRequest()
      @Suppress("DEPRECATION")
      audioManager.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
    }
    super.start()
  }

  private fun restoreAudioFocusRequest() {
    if (!focusDeferred) return
    focusDeferred = false
    setAudioFocusRequest(AudioManager.AUDIOFOCUS_GAIN)
  }
}
