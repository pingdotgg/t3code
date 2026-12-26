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
  // Before first playback, NuPlayer can skip a seek to zero on audio-only files and keep
  // the previous offset. Send only the final position to MediaPlayer. Null means playback has begun.
  private var initialPositionMs: Int? = 0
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

  override fun play() {
    mainHandler.post {
      val mp = player ?: return@post
      if (!isLoaded) return@post
      didJustFinish = false
      val start = initialPositionMs ?: 0
      if (start > 0) runCatching { mp.seekTo(start) }
      runCatching { mp.start() }.onSuccess { initialPositionMs = null }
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
      val target = max(0, (seconds * 1000.0).toInt())
      if (initialPositionMs != null) {
        initialPositionMs = target
      } else {
        runCatching { mp.seekTo(target) }
      }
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
    val current = if (isLoaded && mp != null) {
      runCatching { (initialPositionMs ?: mp.currentPosition) / 1000.0 }.getOrDefault(0.0)
    } else 0.0
    val duration = if (isLoaded && mp != null) runCatching { max(0, mp.duration) / 1000.0 }.getOrDefault(0.0) else 0.0
    active.callAndForget(
      AudioPlayerStatus(
        isLoaded = isLoaded,
        playing = playing,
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
    initialPositionMs = 0
    isLoaded = false
    didJustFinish = false
    errorMessage = ""
  }

  companion object : HybridAudioPlayerSpec.Companion {
    override fun constructor() = HybridAudioPlayer()
  }
}
