package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Color
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.VideoView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridVideoPlayerView
private constructor(
  private val root: FrameLayout,
  private val videoView: ResumableVideoView,
  override val nativeState: ViewState,
) : HybridVideoPlayerViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaPlayer: MediaPlayer? = null
  private var loadedUrl = ""
  private var openedUrl = ""
  private var onReadyListener: Callback<(width: Double, height: Double, durationSec: Double) -> Unit>? = null
  private var onErrorListener: Callback<(message: String) -> Unit>? = null

  override var url: String = ""
  override var renewedUrl: String = ""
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
    } else if (videoView.resumeAt != null) {
      // Renewed while hidden or reopening: the address the player holds may have expired.
      openRenewedUrl()
    }
  }

  override fun play() {
    mainHandler.post { videoView.start() }
  }

  override fun pause() {
    mainHandler.post { if (videoView.isPlaying) videoView.pause() }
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
    videoView.resumeAt = null
    mediaPlayer = null
    openedUrl = urlString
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
      val resumeAt = videoView.resumeAt
      videoView.resumeAt = null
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

  private fun openRenewedUrl() {
    if (renewedUrl.isBlank() || renewedUrl == openedUrl) return
    openedUrl = renewedUrl
    videoView.setVideoURI(Uri.parse(renewedUrl))
  }

  init {
    nativeState.bind(this)
    videoView.onHidden = ::openRenewedUrl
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
 * VideoView releases its player when the window is hidden and opens the video again from the start
 * when it returns. This keeps where playback stood, so the reopened video can be put back there
 * paused instead of autoplaying.
 */
private class ResumableVideoView(context: Context) : VideoView(context) {
  /** Where playback stood when the window was hidden, until the reopened video is prepared. */
  var resumeAt: Int? = null

  /** Called once the player is released, when a new address no longer opens a second player. */
  var onHidden: (() -> Unit)? = null

  override fun onWindowVisibilityChanged(visibility: Int) {
    val hiding = visibility != VISIBLE && resumeAt == null
    if (hiding) resumeAt = currentPosition
    super.onWindowVisibilityChanged(visibility)
    if (hiding) onHidden?.invoke()
  }
}
