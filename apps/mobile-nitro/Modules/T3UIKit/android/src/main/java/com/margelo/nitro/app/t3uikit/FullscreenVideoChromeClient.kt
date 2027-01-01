package com.margelo.nitro.app.t3uikit

import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost

/**
 * Shows a page's full-screen video over the whole Activity. Rotating recreates the Activity, so the
 * video moves to the new one instead of leaving full screen.
 */
internal class FullscreenVideoChromeClient(private val webView: WebView) :
  WebChromeClient(), ActivityAttachment {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var videoView: View? = null
  private var videoCallback: CustomViewCallback? = null
  private var activity: FragmentActivity? = null
  private var previousBarsBehavior = 0

  private val back = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() = exit()
  }

  // Navigation stacks listen for Back again on every start, so the video does too, to stay first.
  private val lifecycle = LifecycleEventObserver { _, event ->
    if (event == Lifecycle.Event.ON_RESUME) {
      activity?.let {
        back.remove()
        it.onBackPressedDispatcher.addCallback(back)
        hideSystemBars(it)
      }
    }
  }

  init {
    AndroidHost.register(this)
    webView.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) = Unit

        override fun onViewDetachedFromWindow(v: View) {
          if (videoView == null || activity?.isChangingConfigurations != false) return
          // Views must not move during the window's detach pass.
          mainHandler.post { if (!webView.isAttachedToWindow) exit() }
        }
      },
    )
  }

  override fun onShowCustomView(view: View, callback: CustomViewCallback) {
    val current = runCatching { AndroidHost.activity }.getOrNull()
    if (videoView != null || current == null) {
      callback.onCustomViewHidden()
      return
    }
    view.setBackgroundColor(Color.BLACK)
    videoView = view
    videoCallback = callback
    enter(current)
  }

  override fun onHideCustomView() = exit()

  fun exit() {
    if (videoView == null) return
    leaveActivity()
    val callback = videoCallback
    videoView = null
    videoCallback = null
    callback?.onCustomViewHidden()
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    if (videoView == null) return
    // After the new Activity restores its screens, so the video covers them.
    mainHandler.post {
      if (runCatching { AndroidHost.activity }.getOrNull() === activity) enter(activity)
    }
  }

  override fun onActivityDetached() {
    if (activity?.isChangingConfigurations == true) leaveActivity() else exit()
  }

  private fun enter(activity: FragmentActivity) {
    val view = videoView ?: return
    if (this.activity != null) return
    this.activity = activity
    activity.findViewById<ViewGroup>(android.R.id.content).addView(
      view,
      ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    previousBarsBehavior = barsController(activity).systemBarsBehavior
    // Reports ON_RESUME right away when the Activity is already resumed.
    activity.lifecycle.addObserver(lifecycle)
  }

  private fun leaveActivity() {
    val activity = activity ?: return
    this.activity = null
    activity.lifecycle.removeObserver(lifecycle)
    back.remove()
    (videoView?.parent as? ViewGroup)?.removeView(videoView)
    val bars = barsController(activity)
    bars.systemBarsBehavior = previousBarsBehavior
    bars.show(WindowInsetsCompat.Type.systemBars())
    AndroidNavigationChrome.applyWindowChrome(activity)
  }

  private fun hideSystemBars(activity: FragmentActivity) {
    val bars = barsController(activity)
    bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    // Bars swiped in over the black video need light icons.
    bars.isAppearanceLightStatusBars = false
    bars.isAppearanceLightNavigationBars = false
    bars.hide(WindowInsetsCompat.Type.systemBars())
  }

  private fun barsController(activity: FragmentActivity) =
    WindowInsetsControllerCompat(activity.window, activity.window.decorView)
}
