package expo.modules.t3nativecontrols

import android.app.Activity
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

class T3ImageViewerRotationView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext) {
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    openViewers++
    unlockRotation()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    if (isAttachedToWindow) unlockRotation()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    openViewers--
    val activity = appContext.currentActivity ?: return
    if (openViewers > 0 || !locksToPortrait(activity)) return
    activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    releaseAppSizeOncePortrait(activity)
  }

  private fun unlockRotation() {
    val activity = appContext.currentActivity ?: return
    if (locksToPortrait(activity)) {
      holdAppSize(activity)
      activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    } else {
      activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_FULL_USER
      setAppSize(activity, MATCH_PARENT, MATCH_PARENT)
    }
  }

  private fun locksToPortrait(activity: Activity) =
    activity.resources.configuration.smallestScreenWidthDp < TABLET_MIN_WIDTH_DP

  private fun holdAppSize(activity: Activity) {
    val app = contentView(activity).getChildAt(0) ?: return
    if (activity.isInMultiWindowMode) {
      setAppSize(activity, MATCH_PARENT, MATCH_PARENT)
    } else if (app.layoutParams.width == MATCH_PARENT && app.width in 1..app.height) {
      setAppSize(activity, app.width, app.height)
    }
  }

  private fun releaseAppSizeOncePortrait(activity: Activity) {
    val content = contentView(activity)
    if (content.width <= content.height || activity.isInMultiWindowMode) {
      setAppSize(activity, MATCH_PARENT, MATCH_PARENT)
      return
    }
    val close = ++latestClose
    val release = object : Runnable, View.OnLayoutChangeListener {
      override fun run() {
        content.removeOnLayoutChangeListener(this)
        content.removeCallbacks(this)
        if (openViewers == 0 && close == latestClose) {
          setAppSize(activity, MATCH_PARENT, MATCH_PARENT)
        }
      }

      override fun onLayoutChange(
        view: View,
        left: Int,
        top: Int,
        right: Int,
        bottom: Int,
        oldLeft: Int,
        oldTop: Int,
        oldRight: Int,
        oldBottom: Int
      ) {
        if (right - left != oldRight - oldLeft) content.post(this)
      }
    }
    content.addOnLayoutChangeListener(release)
    content.postDelayed(release, RELEASE_TIMEOUT_MS)
  }

  private fun contentView(activity: Activity): ViewGroup =
    activity.findViewById(android.R.id.content)

  private fun setAppSize(activity: Activity, width: Int, height: Int) {
    val app = contentView(activity).getChildAt(0) ?: return
    if (app.layoutParams.width == width && app.layoutParams.height == height) return
    app.layoutParams = app.layoutParams.apply {
      this.width = width
      this.height = height
    }
  }

  private companion object {
    const val TABLET_MIN_WIDTH_DP = 600
    const val RELEASE_TIMEOUT_MS = 2_000L
    var openViewers = 0
    var latestClose = 0
  }
}
