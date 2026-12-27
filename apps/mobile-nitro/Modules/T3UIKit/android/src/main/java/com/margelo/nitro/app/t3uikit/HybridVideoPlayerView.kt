package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Color
import android.view.LayoutInflater
import android.view.View
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.ListScrollActivity
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import com.margelo.nitroui.runtime.R

class HybridVideoPlayerView
private constructor(
  private val host: VideoPlayerHostView,
  override val nativeState: ViewState,
) : HybridVideoPlayerViewSpec(), NativeView, ViewOperations by nativeState {
  override var url: String = ""
  override var autoplay: Boolean = false
  override var muted: Boolean by host::muted
  override var loop: Boolean by host::loop
  override var showsControls: Boolean by host::showsControls

  private var loadedUrl = ""

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (url != loadedUrl) {
      loadedUrl = url
      host.load(url, autoplay)
    }
  }

  override fun play() {
    host.post { host.setPlaying(true) }
  }

  override fun pause() {
    host.post { host.setPlaying(false) }
  }

  override fun setOnReady(
    listener: Callback<(width: Double, height: Double, durationSec: Double) -> Unit>?,
  ) {
    host.onReady = listener
  }

  override fun setOnError(listener: Callback<(message: String) -> Unit>?) {
    host.onError = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridVideoPlayerViewSpec.Companion {
    override fun constructor(): HybridVideoPlayerView {
      val host = VideoPlayerHostView(AndroidHost.context)
      return HybridVideoPlayerView(host, ViewState(host))
    }
  }
}

/**
 * Media3's PlayerView draws its controls inside the video, so they scroll with it and leave the
 * rest of the screen's touches alone. The player holds a decoder only while the view is attached.
 */
@OptIn(UnstableApi::class)
private class VideoPlayerHostView(context: Context) : FrameLayout(context), Player.Listener {
  private val playerView =
    LayoutInflater.from(context).inflate(R.layout.t3_video_player, this, false) as PlayerView
  private var player: ExoPlayer? = null
  private var attached = false
  private var url = ""
  private var playWhenReady = false
  private var positionMs = 0L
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
      player?.let(::applyLoop)
    }
  var showsControls = true
    set(value) {
      field = value
      playerView.useController = value
    }

  init {
    setBackgroundColor(Color.BLACK)
    addView(playerView)
  }

  fun load(url: String, autoplay: Boolean) {
    release()
    this.url = url
    playWhenReady = autoplay
    positionMs = 0L
    if (attached) open()
  }

  fun setPlaying(playing: Boolean) {
    playWhenReady = playing
    // Play also starts a finished video over.
    if (playing) Util.handlePlayButtonAction(player) else player?.pause()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    if (playWhenReady) open() else ListScrollActivity.whenIdle(::settle)
  }

  override fun onDetachedFromWindow() {
    attached = false
    setPlaying(false)
    ListScrollActivity.whenIdle(::settle)
    super.onDetachedFromWindow()
  }

  /** Building and releasing a player block the main thread, so a scrolling list does neither. */
  private fun settle() = if (attached) open() else release()

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != View.VISIBLE) player?.pause()
  }

  private fun open() {
    if (player != null || url.isBlank()) return
    // VideoView followed a redirect from http to https; Media3 refuses one unless told to.
    val http = DefaultHttpDataSource.Factory().setAllowCrossProtocolRedirects(true)
    val next =
      ExoPlayer.Builder(context)
        .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(context, http)))
        .build()
    player = next
    reportedReady = false
    applyAudio(next)
    applyLoop(next)
    next.addListener(this)
    try {
      next.setMediaItem(MediaItem.fromUri(url), positionMs)
    } catch (_: RuntimeException) {
      // Media3 throws here for a streaming format it has no module for, such as DASH.
      release()
      // Posted: on first mount, React attaches the error listener after this view.
      post { reportError(PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED) }
      return
    }
    // A url that resolves while the app is hidden must not start playing there.
    next.playWhenReady = playWhenReady && windowVisibility == View.VISIBLE
    next.prepare()
    // Attached last: the view pins its controls over a player that is not set to play yet.
    playerView.player = next
  }

  private fun release() {
    val current = player ?: return
    player = null
    playWhenReady = false
    positionMs = if (current.playbackState == Player.STATE_ENDED) 0L else current.currentPosition
    current.removeListener(this)
    playerView.player = null
    playerView.keepScreenOn = false
    current.release()
  }

  private fun applyAudio(player: ExoPlayer) {
    player.volume = if (muted) 0f else 1f
    // VideoView took audio focus for a video with sound; Media3 does only when asked.
    player.setAudioAttributes(MOVIE_AUDIO, !muted)
  }

  private fun applyLoop(player: ExoPlayer) {
    player.repeatMode = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
  }

  override fun onPlaybackStateChanged(playbackState: Int) = reportReady()

  // The size can arrive after the player is ready.
  override fun onVideoSizeChanged(videoSize: VideoSize) = reportReady()

  override fun onIsPlayingChanged(isPlaying: Boolean) {
    playerView.keepScreenOn = isPlaying
  }

  override fun onPlayerError(error: PlaybackException) = reportError(error.errorCode)

  private fun reportError(code: Int) {
    onError?.callAndForget("Could not play video (${PlaybackException.getErrorCodeName(code)}).")
  }

  private fun reportReady() {
    val current = player ?: return
    if (reportedReady || current.playbackState != Player.STATE_READY) return
    val size = current.videoSize
    val duration = current.duration
    reportedReady = size.width > 0
    onReady?.callAndForget(
      size.width * size.pixelWidthHeightRatio.toDouble(),
      size.height.toDouble(),
      if (duration == C.TIME_UNSET) 0.0 else duration / 1000.0,
    )
  }

  private companion object {
    val MOVIE_AUDIO: AudioAttributes =
      AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
        .build()
  }
}
