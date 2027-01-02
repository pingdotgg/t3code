package com.margelo.nitro.app.t3uikit

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.SurfaceView
import androidx.annotation.OptIn
import androidx.core.content.FileProvider
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.ListScrollActivity
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@OptIn(UnstableApi::class)
class HybridVideoPlayerView
private constructor(
  private val videoView: VideoPlayer,
  override val nativeState: ViewState,
) : HybridVideoPlayerViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  override var url: String = ""
  override var autoplay: Boolean = false
  override var muted: Boolean by videoView::muted
  override var loop: Boolean by videoView::loop
  override var showsControls: Boolean
    get() = videoView.useController
    set(value) { videoView.useController = value }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    videoView.load(url, autoplay)
  }

  override fun play() {
    mainHandler.post { videoView.setPlaying(true) }
  }

  override fun pause() {
    mainHandler.post { videoView.setPlaying(false) }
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
        // Copy only the decoded picture, excluding the controls and letterboxing.
        val surface = checkNotNull(videoView.videoSurfaceView as? SurfaceView)
        val size = surface.holder.surfaceFrame
        check(surface.holder.surface.isValid && !size.isEmpty)
        val bitmap = Bitmap.createBitmap(size.width(), size.height(), Bitmap.Config.ARGB_8888)
        try {
          val result = suspendCoroutine<Int> { continuation ->
            PixelCopy.request(surface, bitmap, { continuation.resume(it) }, mainHandler)
          }
          check(result == PixelCopy.SUCCESS)
          bitmap
        } catch (error: Exception) {
          bitmap.recycle()
          throw error
        }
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
    videoView.onReady = listener
  }

  override fun setOnError(listener: Callback<(message: String) -> Unit>?) {
    videoView.onError = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridVideoPlayerViewSpec.Companion {
    override fun constructor(): HybridVideoPlayerView {
      val view = VideoPlayer(AndroidHost.context)
      return HybridVideoPlayerView(view, ViewState(view))
    }
  }
}

@OptIn(UnstableApi::class)
private class VideoPlayer(context: Context) : PlayerView(context), Player.Listener {
  private var url = ""
  private var positionMs = 0L
  private var playOnOpen = false
  private var attached = false
  private var shown = false
  private var reportedReady = false

  var onReady: Callback<(width: Double, height: Double, durationSec: Double) -> Unit>? = null
  var onError: Callback<(message: String) -> Unit>? = null
  var muted = false
    set(value) {
      field = value
      player?.let(::applyAudio)
    }
  var loop = false
    set(value) {
      field = value
      player?.repeatMode = repeatMode
    }
  private val repeatMode get() = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF

  init {
    setBackgroundColor(Color.BLACK)
    setShowPreviousButton(false)
    setShowNextButton(false)
    setTimeBarScrubbingEnabled(true)
  }

  fun load(url: String, autoplay: Boolean) {
    if (this.url == url) return
    release()
    this.url = url
    positionMs = 0L
    playOnOpen = autoplay
    if (attached) ListScrollActivity.whenIdle(::syncPlayer)
  }

  fun setPlaying(playing: Boolean) {
    playOnOpen = playing && shown
    if (playOnOpen) Util.handlePlayButtonAction(player) else player?.pause()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    ListScrollActivity.whenIdle(::syncPlayer)
  }

  override fun onDetachedFromWindow() {
    attached = false
    setPlaying(false)
    ListScrollActivity.whenIdle(::syncPlayer)
    super.onDetachedFromWindow()
  }

  // Navigation hides a covered screen inside a window that stays visible.
  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    shown = isVisible
    if (!isVisible) {
      player?.pause()
    } else if (attached && player == null) {
      ListScrollActivity.whenIdle(::syncPlayer)
    }
  }

  // A list may reattach the same row during a fling. Keep decoder setup and teardown out of it.
  private fun syncPlayer() {
    if (!attached) return release()
    if (player != null || url.isBlank() || !shown) return
    // Media3 refuses HTTP-to-HTTPS redirects by default, which links in messages rely on.
    val http = DefaultHttpDataSource.Factory().setAllowCrossProtocolRedirects(true)
    val next = ExoPlayer.Builder(context)
      .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(context, http)))
      .setHandleAudioBecomingNoisy(true)
      .build()
    try {
      next.setMediaItem(MediaItem.fromUri(url), positionMs)
    } catch (_: IllegalStateException) {
      // Media3 rejects unsupported stream types synchronously, before React installs the ref.
      next.release()
      val failedUrl = url
      post {
        if (url == failedUrl) reportError(PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED)
      }
      return
    }
    reportedReady = false
    applyAudio(next)
    next.repeatMode = repeatMode
    next.addListener(this)
    next.playWhenReady = playOnOpen
    next.prepare()
    player = next
    showController()
  }

  private fun release() {
    val current = player ?: return
    positionMs = if (current.playbackState == Player.STATE_ENDED) 0L else current.currentPosition
    current.removeListener(this)
    player = null
    keepScreenOn = false
    current.release()
  }

  private fun applyAudio(player: Player) {
    player.volume = if (muted) 0f else 1f
    player.setAudioAttributes(AudioAttributes.DEFAULT, !muted)
  }

  override fun onIsPlayingChanged(isPlaying: Boolean) {
    keepScreenOn = isPlaying
  }

  override fun onPlayerError(error: PlaybackException) = reportError(error.errorCode)

  private fun reportError(code: Int) {
    onError?.callAndForget("Could not play video (${PlaybackException.getErrorCodeName(code)}).")
  }

  override fun onEvents(player: Player, events: Player.Events) {
    if (reportedReady || player.playbackState != Player.STATE_READY) return
    val size = player.videoSize
    if ((size.width == 0 || size.height == 0) && player.currentTracks.isTypeSelected(C.TRACK_TYPE_VIDEO)) return
    reportedReady = true
    onReady?.callAndForget(
      size.width * size.pixelWidthHeightRatio.toDouble(),
      size.height.toDouble(),
      player.duration.coerceAtLeast(0L) / 1000.0,
    )
  }
}
