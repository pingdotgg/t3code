package expo.modules.t3nativecontrols

import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.ScrollView
import androidx.core.widget.NestedScrollView
import com.facebook.react.views.scroll.ReactScrollViewHelper
import com.facebook.react.views.scroll.ScrollEventType
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.max
import kotlin.math.min

class T3ScrollPullModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3ScrollPull")

    View(T3ScrollPullView::class) {
      Events("onPull", "onPullEnd")
    }
  }
}

/** Reports a drag's pull past the end and the finger's travel; touches pass through. */
class T3ScrollPullView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onPull by EventDispatcher()
  private val onPullEnd by EventDispatcher()
  private var scrollView: ViewGroup? = null
  private var dragging = false
  private var lastY: Int? = null
  private var pull = 0
  private var pullStartX: Float? = null
  private var pullStartY = 0f
  private var swing = 0f
  private var lift = 0f
  private var pulling = false
  private var multiTouch = false
  private var velocityTracker: VelocityTracker? = null
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var staticDownY: Int? = null

  private val scrollListener = object : ReactScrollViewHelper.ScrollListener {
    override fun onScroll(
      scrollView: ViewGroup?,
      scrollEventType: ScrollEventType?,
      xVelocity: Float,
      yVelocity: Float
    ) {
      if (scrollView == null || scrollView !== this@T3ScrollPullView.scrollView) return
      if (scrollEventType == ScrollEventType.BEGIN_DRAG) {
        dragging = true
        lastY = null
      } else if (scrollEventType == ScrollEventType.END_DRAG) {
        dragging = false
      }
    }

    override fun onLayout(scrollView: ViewGroup?) = Unit
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    ReactScrollViewHelper.addScrollListener(scrollListener)
  }

  override fun onDetachedFromWindow() {
    ReactScrollViewHelper.removeScrollListener(scrollListener)
    velocityTracker?.recycle()
    velocityTracker = null
    end(released = false)
    dragging = false
    scrollView = null
    super.onDetachedFromWindow()
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      velocityTracker = (velocityTracker ?: VelocityTracker.obtain()).apply { clear() }
      scrollView = findScrollView(this)
      // A feed shorter than its viewport never starts a ScrollView drag, so an unclaimed upward
      // drag past the touch slop pulls instead.
      staticDownY = scrollView
        ?.takeUnless { it.canScrollVertically(1) || it.canScrollVertically(-1) }
        ?.let { event.y.toInt() }
    }
    velocityTracker?.addMovement(event)
    val target = scrollView
    val scrollYBefore = target?.scrollY ?: 0
    val handled = super.dispatchTouchEvent(event)
    if (target != null) track(target, event, scrollYBefore)
    return handled
  }

  override fun requestDisallowInterceptTouchEvent(disallowIntercept: Boolean) {
    if (disallowIntercept && staticDownY != null) {
      staticDownY = null
      dragging = false
      end(released = false)
    }
    super.requestDisallowInterceptTouchEvent(disallowIntercept)
  }

  private fun track(target: ViewGroup, event: MotionEvent, scrollYBefore: Int) {
    val downY = staticDownY
    if (downY != null && !dragging && downY - event.y.toInt() > touchSlop) {
      dragging = true
      lastY = event.y.toInt()
    }
    when (event.actionMasked) {
      MotionEvent.ACTION_MOVE -> if (dragging && !multiTouch) {
        trackMove(target, event, scrollYBefore)
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        end(released = false)
        multiTouch = true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        val atEnd = !target.canScrollVertically(1)
        end(released = event.actionMasked == MotionEvent.ACTION_UP && atEnd)
        dragging = false
        multiTouch = false
        staticDownY = null
      }
    }
  }

  private fun trackMove(target: ViewGroup, event: MotionEvent, scrollYBefore: Int) {
    val y = event.y.toInt()
    val previous = lastY ?: y
    lastY = y
    // A stretch at the end takes the travel ScrollView could not scroll, and gives it back
    // before scrolling again, so the unscrolled travel is the pull.
    var scrolled = target.scrollY - scrollYBefore
    if (pull > 0 && scrolled < 0 && target.overScrollMode == View.OVER_SCROLL_NEVER) {
      val held = min(pull, -scrolled)
      target.scrollBy(0, held)
      scrolled += held
    }
    val unscrolled = previous - y - scrolled
    val next = if (target.canScrollVertically(1)) 0 else max(0, pull + unscrolled)
    update(next, event.x, event.y)
  }

  private fun update(next: Int, x: Float, y: Float) {
    val density = resources.displayMetrics.density
    if (next <= 0) {
      pullStartX = null
    } else if (pullStartX == null) {
      pullStartX = x
      pullStartY = y
    }
    val startX = pullStartX
    val nextSwing = startX?.let { (x - it) / density } ?: 0f
    val nextLift = if (startX != null) (pullStartY - y) / density else 0f
    val fingerMoved = nextSwing != swing || nextLift != lift
    if (next == pull && (next == 0 || !fingerMoved)) return
    pull = next
    swing = nextSwing
    lift = nextLift
    pulling = true
    onPull(mapOf("distance" to next / density, "dx" to nextSwing, "dy" to nextLift))
  }

  private fun end(released: Boolean) {
    if (pulling) onPullEnd(mapOf("released" to released, "velocity" to fingerVelocity()))
    pulling = false
    pull = 0
    pullStartX = null
    swing = 0f
    lift = 0f
    lastY = null
  }

  private fun fingerVelocity(): Float {
    val tracker = velocityTracker ?: return 0f
    tracker.computeCurrentVelocity(1)
    return tracker.yVelocity / resources.displayMetrics.density
  }

  private fun findScrollView(view: View): ViewGroup? = when (view) {
    is ScrollView, is NestedScrollView -> view as ViewGroup
    is ViewGroup -> (0 until view.childCount).firstNotNullOfOrNull {
      findScrollView(view.getChildAt(it))
    }
    else -> null
  }
}
