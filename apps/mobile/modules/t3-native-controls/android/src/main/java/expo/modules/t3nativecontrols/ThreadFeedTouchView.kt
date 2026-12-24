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
import kotlin.math.roundToInt

class ThreadFeedTouchView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private enum class Axis { PENDING, HORIZONTAL, VERTICAL }

  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private val gutter = (24 * resources.displayMetrics.density).roundToInt()
  private val bounds = Rect()
  private val selfLoc = IntArray(2)
  private val targetLoc = IntArray(2)
  private var feed: ReactScrollView? = null
  private var gutterTarget: HorizontalScrollView? = null
  private var gutterLost = false
  private var gutterDist = Int.MAX_VALUE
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
    if (pointerChanged && !event.ends()) {
      send(event, MotionEvent.ACTION_DOWN, activeFeed, true) {
        activeFeed.onInterceptTouchEvent(it)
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
    rootView.getLocationOnScreen(selfLoc)
    val x = (event.rawX - selfLoc[0]).toInt()
    val y = (event.rawY - selfLoc[1]).toInt()
    findScroller(this, null, x, y, true)
    val activeFeed = feed ?: return super.dispatchTouchEvent(event)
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
    var target = gutterTarget
    if (target != null && !isAvailable(target)) {
      gutterTarget = null
      if (axis != Axis.HORIZONTAL) {
        releaseFeed(activeFeed, event)
        reset()
        return super.dispatchTouchEvent(event)
      }
      gutterLost = true
      if (target.isAttachedToWindow) {
        send(event, MotionEvent.ACTION_CANCEL, target) {
          target.onTouchEvent(it)
        }
      }
      target = null
    }
    val curAxis = axis
    val lost = gutterLost
    if (event.ends()) finish(event)
    return when {
      curAxis == Axis.PENDING -> onPending(activeFeed, target, event)
      curAxis == Axis.HORIZONTAL && lost -> true
      curAxis == Axis.HORIZONTAL && target != null -> sendGutter(target, event)
      else -> super.dispatchTouchEvent(event)
    }
  }

  private fun onPending(
    activeFeed: ReactScrollView,
    target: HorizontalScrollView?,
    event: MotionEvent
  ): Boolean =
    when (event.actionMasked) {
      MotionEvent.ACTION_POINTER_UP -> {
        if (event.getPointerId(event.actionIndex) == pointerId) {
          savePointer(event, if (event.actionIndex == 0) 1 else 0)
          pointerChanged = true
        }
        super.dispatchTouchEvent(event)
      }
      MotionEvent.ACTION_MOVE -> resolveMove(activeFeed, target, event)
      else -> super.dispatchTouchEvent(event)
    }

  private fun resolveMove(
    activeFeed: ReactScrollView,
    target: HorizontalScrollView?,
    event: MotionEvent
  ): Boolean {
    val i = event.findPointerIndex(pointerId)
    if (i < 0) return super.dispatchTouchEvent(event)
    val dx = event.getX(i) - downX
    val dy = event.getY(i) - downY
    val canScroll = target?.canScrollHorizontally(if (dx > 0) -1 else 1) != false
    return when {
      max(abs(dx), abs(dy)) <= slop -> target != null || super.dispatchTouchEvent(event)
      abs(dy) >= abs(dx) || !canScroll || childLocked -> {
        releaseFeed(activeFeed, event)
        super.dispatchTouchEvent(event)
      }
      else -> {
        axis = Axis.HORIZONTAL
        NativeGestureUtil.notifyNativeGestureStarted(this, event)
        if (target == null) {
          super.dispatchTouchEvent(event)
        } else {
          send(event, MotionEvent.ACTION_CANCEL, null) { super.dispatchTouchEvent(it) }
          send(event, MotionEvent.ACTION_DOWN, target, true) { target.onTouchEvent(it) }
          sendGutter(target, event)
        }
      }
    }
  }

  private fun sendGutter(target: HorizontalScrollView, event: MotionEvent): Boolean {
    val action = if (event.ends()) event.actionMasked else MotionEvent.ACTION_MOVE
    var handled = false
    send(event, action, target) { handled = target.onTouchEvent(it) }
    return handled
  }

  private inline fun send(
    event: MotionEvent,
    action: Int,
    target: View?,
    atDown: Boolean = false,
    dispatch: (MotionEvent) -> Unit
  ) {
    val i = event.findPointerIndex(pointerId).coerceAtLeast(0)
    val x = if (atDown) downX else event.getX(i)
    val y = if (atDown) downY else event.getY(i)
    val copy = when {
      action == MotionEvent.ACTION_CANCEL ->
        MotionEvent.obtain(event).also { it.action = MotionEvent.ACTION_CANCEL }
      action == MotionEvent.ACTION_DOWN && target === feed && event.pointerCount == 1 ->
        MotionEvent.obtain(event).also {
          it.action = MotionEvent.ACTION_DOWN
          it.offsetLocation(x - event.x, y - event.y)
        }
      else -> MotionEvent.obtain(event.downTime, event.eventTime, action, x, y, event.metaState)
    }
    try {
      if (target != null) {
        getLocationOnScreen(selfLoc)
        target.getLocationOnScreen(targetLoc)
        copy.offsetLocation(
          (selfLoc[0] - targetLoc[0]).toFloat(),
          (selfLoc[1] - targetLoc[1]).toFloat()
        )
      }
      dispatch(copy)
    } finally {
      copy.recycle()
    }
  }

  private fun isAvailable(target: HorizontalScrollView): Boolean {
    if (!target.isAttachedToWindow || !target.isShown || alpha <= 0) return false
    var v: View? = target
    while (v != null && v !== this && v.alpha > 0) v = v.parent as? View
    return v === this
  }

  private fun isTouchableAtY(view: View, y: Int): Boolean {
    val pe = (view as? ReactPointerEventsView)?.pointerEvents ?: PointerEvents.AUTO
    return view.visibility == View.VISIBLE && view.alpha > 0 &&
      PointerEvents.canChildrenBeTouchTarget(pe) &&
      view.getGlobalVisibleRect(bounds) && y in bounds.top until bounds.bottom
  }

  private fun findScroller(
    view: ViewGroup,
    parentFeed: ReactScrollView?,
    x: Int,
    y: Int,
    direct: Boolean
  ): Boolean {
    if (!isTouchableAtY(view, y)) return false
    val hit = direct && x in bounds.left until bounds.right
    val activeFeed = parentFeed ?: view as? ReactScrollView
    return when {
      parentFeed == null && !hit -> false
      (view is ReactScrollView && parentFeed != null) || view is ReactHorizontalScrollView -> false
      view is HorizontalScrollView -> activeFeed != null && consider(activeFeed, view, x, hit)
      else -> (view.childCount - 1 downTo 0).any {
        val child = view.getChildAt(it)
        child is ViewGroup && findScroller(child, activeFeed, x, y, hit)
      }
    }
  }

  private fun consider(
    activeFeed: ReactScrollView,
    target: HorizontalScrollView,
    x: Int,
    direct: Boolean
  ): Boolean {
    if (!target.canScrollHorizontally(-1) && !target.canScrollHorizontally(1)) return false
    val dist = maxOf(bounds.left - x, x - bounds.right + 1, 0)
    if (direct || (dist <= gutter && dist < gutterDist)) {
      feed = activeFeed
      gutterTarget = if (direct) null else target
      gutterDist = dist
    }
    return direct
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
    gutterTarget = null
    gutterLost = false
    gutterDist = Int.MAX_VALUE
    axis = Axis.PENDING
    pointerChanged = false
    childLocked = false
  }

  private fun MotionEvent.ends() =
    actionMasked == MotionEvent.ACTION_UP || actionMasked == MotionEvent.ACTION_CANCEL
}
