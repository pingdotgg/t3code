package com.margelo.nitro.app.t3uikit

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import kotlin.math.max

class HybridAudioPlayer : HybridAudioPlayerSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var player: MediaPlayer? = null
  private var playbackRate: Float? = null
  private var isLoaded = false
  private var didJustFinish = false
  private var errorMessage = ""
  private var listener: Callback<(status: AudioPlayerStatus) -> Unit>? = null

  private val ticker = object : Runnable {
    override fun run() {
      emitStatus()
      if (player?.isPlaying == true) {
        mainHandler.postDelayed(this, 250L)
      }
    }
  }

  override fun load(url: String) {
    mainHandler.post {
      cleanup()
      if (url.isBlank()) return@post
      try {
        val mp = MediaPlayer().apply {
          setAudioAttributes(
            AudioAttributes.Builder()
              .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
              .setUsage(AudioAttributes.USAGE_MEDIA)
              .build(),
          )
          setDataSource(url)
          setOnPreparedListener {
            isLoaded = true
            emitStatus()
          }
          setOnCompletionListener {
            didJustFinish = true
            mainHandler.removeCallbacks(ticker)
            emitStatus()
          }
          setOnErrorListener { _, _, _ ->
            errorMessage = "This audio could not be played."
            isLoaded = false
            mainHandler.removeCallbacks(ticker)
            emitStatus()
            true
          }
          prepareAsync()
        }
        player = mp
        emitStatus()
      } catch (error: Throwable) {
        errorMessage = error.message ?: "This audio could not be played."
        emitStatus()
      }
    }
  }

  // Android starts a paused MediaPlayer when given non-zero playback parameters.
  private fun applyRate(mp: MediaPlayer) {
    val rate = playbackRate ?: return
    fun setSpeed(speed: Float) {
      mp.playbackParams = mp.playbackParams.setSpeed(speed).setPitch(1f)
    }
    runCatching { setSpeed(rate) }.onFailure {
      // A decoder can reject a speed even when the file is playable. Keep the transport usable.
      playbackRate = runCatching {
        setSpeed(1f)
        1f
      }.recoverCatching { mp.playbackParams.speed }.getOrNull()
    }
  }

  override fun setPlaybackRate(rate: Double) {
    if (rate !in 0.5..2.0) return
    mainHandler.post {
      playbackRate = rate.toFloat()
      val mp = player
      if (isLoaded && mp != null && runCatching { mp.isPlaying }.getOrDefault(false)) applyRate(mp)
      emitStatus()
    }
  }

  override fun play() {
    mainHandler.post {
      val mp = player ?: return@post
      if (!isLoaded) return@post
      didJustFinish = false
      runCatching { mp.start() }.onSuccess { applyRate(mp) }
      mainHandler.removeCallbacks(ticker)
      mainHandler.postDelayed(ticker, 250L)
      emitStatus()
    }
  }

  override fun pause() {
    mainHandler.post {
      val mp = player ?: return@post
      if (isLoaded && mp.isPlaying) {
        runCatching { mp.pause() }
      }
      mainHandler.removeCallbacks(ticker)
      emitStatus()
    }
  }

  override fun seek(seconds: Double) {
    mainHandler.post {
      val mp = player ?: return@post
      if (!isLoaded) return@post
      didJustFinish = false
      runCatching { mp.seekTo(max(0, (seconds * 1000.0).toInt())) }
      emitStatus()
    }
  }

  override fun release() {
    mainHandler.post { cleanup() }
  }

  override fun setOnStatus(listener: Callback<(status: AudioPlayerStatus) -> Unit>?) {
    mainHandler.post {
      this.listener = listener
      emitStatus()
    }
  }

  private fun emitStatus() {
    val active = listener ?: return
    val mp = player
    val playing = if (isLoaded && mp != null) runCatching { mp.isPlaying }.getOrDefault(false) else false
    val current = if (isLoaded && mp != null) runCatching { mp.currentPosition / 1000.0 }.getOrDefault(0.0) else 0.0
    val duration = if (isLoaded && mp != null) runCatching { max(0, mp.duration) / 1000.0 }.getOrDefault(0.0) else 0.0
    active.callAndForget(
      AudioPlayerStatus(
        isLoaded = isLoaded,
        playing = playing,
        playbackRate = (playbackRate ?: 1f).toDouble(),
        currentTime = current,
        duration = duration,
        didJustFinish = didJustFinish,
        error = errorMessage,
      ),
    )
  }

  private fun cleanup() {
    mainHandler.removeCallbacks(ticker)
    runCatching { player?.stop() }
    runCatching { player?.release() }
    player = null
    isLoaded = false
    didJustFinish = false
    errorMessage = ""
  }

  companion object : HybridAudioPlayerSpec.Companion {
    override fun constructor() = HybridAudioPlayer()
  }
}
