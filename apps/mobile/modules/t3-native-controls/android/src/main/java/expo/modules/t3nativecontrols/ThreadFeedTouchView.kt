package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Rect
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.HorizontalScrollView
import com.facebook.react.uimanager.PointerEvents
import com.facebook.react.uimanager.ReactPointerEventsView
import com.facebook.react.uimanager.events.NativeGestureUtil
import com.facebook.react.views.scroll.ReactHorizontalScrollView
import com.facebook.react.views.scroll.ReactScrollView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlin.math.max

class ThreadFeedTouchView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private enum class Axis { PENDING, HORIZONTAL, VERTICAL }

  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private val bounds = Rect()
  private val screenLoc = IntArray(2)
  private var feed: ReactScrollView? = null
  private var pointerId = 0
  private var downX = 0f
  private var downY = 0f
  private var axis = Axis.PENDING
  private var pointerChanged = false
  private var lockingFeed = false
  private var childLocked = false

  private fun lockFeed(activeFeed: ReactScrollView) {
    lockingFeed = true
    try {
      activeFeed.requestDisallowInterceptTouchEvent(true)
    } finally {
      lockingFeed = false
    }
  }

  override fun requestDisallowInterceptTouchEvent(disallow: Boolean) {
    val activeFeed = feed
    if (activeFeed != null && !lockingFeed) childLocked = disallow
    if (!disallow && activeFeed != null && axis != Axis.VERTICAL) {
      lockFeed(activeFeed)
    } else {
      super.requestDisallowInterceptTouchEvent(disallow)
    }
  }

  private fun releaseFeed(activeFeed: ReactScrollView, event: MotionEvent) {
    axis = Axis.VERTICAL
    if (childLocked) return
    activeFeed.requestDisallowInterceptTouchEvent(false)
    if (pointerChanged && !event.ends() && event.pointerCount == 1) {
      val down = MotionEvent.obtain(event)
      try {
        down.action = MotionEvent.ACTION_DOWN
        down.offsetLocation(downX - event.x, downY - event.y)
        activeFeed.onInterceptTouchEvent(down)
      } finally {
        down.recycle()
      }
    }
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean =
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      onDown(event)
    } else {
      feed?.let { onGesture(it, event) } ?: super.dispatchTouchEvent(event)
    }

  override fun onDetachedFromWindow() {
    if (axis == Axis.HORIZONTAL) {
      val now = SystemClock.uptimeMillis()
      val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, 0f, 0f, 0)
      try {
        finish(cancel)
      } finally {
        cancel.recycle()
      }
    } else {
      reset()
    }
    super.onDetachedFromWindow()
  }

  private fun onDown(event: MotionEvent): Boolean {
    finish(event)
    rootView.getLocationOnScreen(screenLoc)
    val x = (event.rawX - screenLoc[0]).toInt()
    val y = (event.rawY - screenLoc[1]).toInt()
    val activeFeed = findFeedForScroller(this, null, x, y) ?: return super.dispatchTouchEvent(event)
    feed = activeFeed
    // Stop an active fling so the feed doesn't intercept DOWN before the table sees it.
    activeFeed.abortAnimation()
    return super.dispatchTouchEvent(event).also { handled ->
      if (handled) {
        savePointer(event, 0)
        lockFeed(activeFeed)
      } else {
        reset()
      }
    }
  }

  private fun onGesture(activeFeed: ReactScrollView, event: MotionEvent): Boolean {
    val curAxis = axis
    if (event.ends()) finish(event)
    if (curAxis != Axis.PENDING) return super.dispatchTouchEvent(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_POINTER_UP -> if (event.getPointerId(event.actionIndex) == pointerId) {
        savePointer(event, if (event.actionIndex == 0) 1 else 0)
        pointerChanged = true
      }
      MotionEvent.ACTION_MOVE -> {
        val i = event.findPointerIndex(pointerId)
        if (i >= 0) resolveMove(activeFeed, event, event.getX(i) - downX, event.getY(i) - downY)
      }
    }
    return super.dispatchTouchEvent(event)
  }

  private fun resolveMove(activeFeed: ReactScrollView, event: MotionEvent, dx: Float, dy: Float) {
    if (max(abs(dx), abs(dy)) <= slop) return
    if (abs(dy) >= abs(dx) || childLocked) {
      releaseFeed(activeFeed, event)
    } else {
      axis = Axis.HORIZONTAL
      NativeGestureUtil.notifyNativeGestureStarted(this, event)
    }
  }

  private fun isHitAt(view: View, x: Int, y: Int): Boolean {
    val pe = (view as? ReactPointerEventsView)?.pointerEvents ?: PointerEvents.AUTO
    return view.visibility == View.VISIBLE &&
      view.alpha > 0 &&
      PointerEvents.canChildrenBeTouchTarget(pe) &&
      view.getGlobalVisibleRect(bounds) &&
      bounds.contains(x, y)
  }

  private fun findFeedForScroller(
    view: ViewGroup,
    parentFeed: ReactScrollView?,
    x: Int,
    y: Int
  ): ReactScrollView? {
    if (!isHitAt(view, x, y)) return null
    val activeFeed = parentFeed ?: view as? ReactScrollView
    return when {
      (view is ReactScrollView && parentFeed != null) || view is ReactHorizontalScrollView -> null
      view is HorizontalScrollView ->
        activeFeed?.takeIf { view.canScrollHorizontally(-1) || view.canScrollHorizontally(1) }
      else -> (view.childCount - 1 downTo 0).firstNotNullOfOrNull {
        (view.getChildAt(it) as? ViewGroup)?.let { child ->
          findFeedForScroller(child, activeFeed, x, y)
        }
      }
    }
  }

  private fun savePointer(event: MotionEvent, index: Int) {
    pointerId = event.getPointerId(index)
    downX = event.getX(index)
    downY = event.getY(index)
  }

  private fun finish(event: MotionEvent) {
    if (axis == Axis.HORIZONTAL) NativeGestureUtil.notifyNativeGestureEnded(this, event)
    reset()
  }

  private fun reset() {
    feed = null
    axis = Axis.PENDING
    pointerChanged = false
    childLocked = false
  }

  private fun MotionEvent.ends() =
    actionMasked == MotionEvent.ACTION_UP || actionMasked == MotionEvent.ACTION_CANCEL
}
