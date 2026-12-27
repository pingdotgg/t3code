package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Color
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.FocusFinder
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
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
  private val videoView: VideoView,
  override val nativeState: ViewState,
) : HybridVideoPlayerViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaPlayer: MediaPlayer? = null
  private var loadedUrl = ""
  private var controller: InlineMediaController? = null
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
    if ((controller != null) == showsControls) return
    controller?.let(root::removeView)
    controller = if (showsControls) InlineMediaController(root.context) else null
    controller?.let {
      root.addView(
        it,
        FrameLayout.LayoutParams(
          FrameLayout.LayoutParams.MATCH_PARENT,
          FrameLayout.LayoutParams.WRAP_CONTENT,
          Gravity.BOTTOM,
        ),
      )
    }
    videoView.setMediaController(controller)
  }

  private fun loadVideo(urlString: String) {
    videoView.stopPlayback()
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
      if (autoplay) videoView.start() else videoView.seekTo(1)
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
      val videoView = VideoView(context)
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
 * Android's playback controls as a child of the video, so they scroll with it. MediaController's own
 * window still opens, with only a key target in it: Back and the time updates depend on that window.
 */
private class InlineMediaController(context: Context) : MediaController(context) {
  private var focusBefore: View? = null

  init {
    val window = parent as ViewGroup
    window.removeView(this)
    val keyTarget = View(context)
    keyTarget.isFocusableInTouchMode = true
    keyTarget.setOnKeyListener { _, _, event -> dispatchKeyEvent(event) || moveFocus(event) }
    // A view without a size cannot take focus.
    window.addView(keyTarget, 1, 1)
    keyTarget.requestFocus()
    visibility = View.INVISIBLE
  }

  override fun show(timeout: Int) {
    if (!isShowing) focusBefore = rootView.findFocus()
    // Visible first: MediaController focuses its pause button when a keyboard is in use.
    visibility = View.VISIBLE
    super.show(timeout)
  }

  override fun hide() {
    super.hide()
    if (hasFocus()) focusBefore?.requestFocus()
    focusBefore = null
    visibility = View.INVISIBLE
  }

  // Android looks for the next focus only in the window that got the key, which has no controls in it.
  private fun moveFocus(event: KeyEvent): Boolean {
    if (event.action != KeyEvent.ACTION_DOWN) return false
    val direction =
      when (event.keyCode) {
        KeyEvent.KEYCODE_TAB -> if (event.isShiftPressed) View.FOCUS_BACKWARD else View.FOCUS_FORWARD
        KeyEvent.KEYCODE_DPAD_LEFT -> View.FOCUS_LEFT
        KeyEvent.KEYCODE_DPAD_RIGHT -> View.FOCUS_RIGHT
        KeyEvent.KEYCODE_DPAD_UP -> View.FOCUS_UP
        KeyEvent.KEYCODE_DPAD_DOWN -> View.FOCUS_DOWN
        else -> return false
      }
    // After a tap no control has focus yet, so the first key goes to the first one.
    if (focusedChild == null) return requestFocusFromTouch()
    val next = FocusFinder.getInstance().findNextFocus(this, findFocus(), direction)
    return next?.requestFocus(direction) == true
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      // Ends the hold menu's wait, then lets the thread scroll from here again.
      parent.requestDisallowInterceptTouchEvent(true)
      parent.requestDisallowInterceptTouchEvent(false)
    }
    return super.dispatchTouchEvent(event)
  }
}
