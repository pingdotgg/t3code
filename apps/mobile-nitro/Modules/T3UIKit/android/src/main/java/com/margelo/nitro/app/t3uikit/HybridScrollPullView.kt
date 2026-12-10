package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.max

class HybridScrollPullView
private constructor(
  private val host: ScrollPullHostView,
  override val nativeState: ViewState,
) : HybridScrollPullViewSpec(), NativeView, ViewOperations by nativeState {
  override var enabled: Boolean
    get() = host.pullEnabled
    set(value) {
      host.pullEnabled = value
    }

  override fun setOnPull(listener: Callback<(distance: Double, dx: Double, dy: Double) -> Unit>?) {
    host.onPull = listener
  }

  override fun setOnPullEnd(listener: Callback<(released: Boolean) -> Unit>?) {
    host.onPullEnd = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridScrollPullViewSpec.Companion {
    override fun constructor(): HybridScrollPullView {
      val host = ScrollPullHostView(AndroidHost.context)
      return HybridScrollPullView(host, ViewState(host))
    }
  }
}

/**
 * apps/mobile's T3ScrollPullView for the List's RecyclerView: watches touches on their way down and
 * reports the upward travel the list could not scroll at its end. Touches pass through untouched.
 */
private class ScrollPullHostView(context: Context) : NitroViewGroup(context) {
  var pullEnabled = false
    set(value) {
      field = value
      if (!value) end(released = false)
    }
  var onPull: Callback<(distance: Double, dx: Double, dy: Double) -> Unit>? = null
  var onPullEnd: Callback<(released: Boolean) -> Unit>? = null

  private val density = context.resources.displayMetrics.density
  private var list: RecyclerView? = null
  private var ignoringDrag = false
  private var multiTouch = false
  private var lastY: Float? = null
  private var pull = 0f
  private var pullStartX: Float? = null
  private var pullStartY = 0f
  private var swing = 0f
  private var lift = 0f
  private var pulling = false

  override fun onDetachedFromWindow() {
    end(released = false)
    list = null
    super.onDetachedFromWindow()
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      list = findList(this)
      ignoringDrag = !pullEnabled || keyboardVisible()
      multiTouch = false
      lastY = null
    }
    val target = list
    val offsetBefore = target?.computeVerticalScrollOffset() ?: 0
    val handled = super.dispatchTouchEvent(event)
    if (target != null && !ignoringDrag) track(target, event, offsetBefore)
    return handled
  }

  private fun keyboardVisible(): Boolean =
    ViewCompat.getRootWindowInsets(this)?.isVisible(WindowInsetsCompat.Type.ime()) == true

  private fun track(target: RecyclerView, event: MotionEvent, offsetBefore: Int) {
    when (event.actionMasked) {
      MotionEvent.ACTION_MOVE -> {
        if (multiTouch || target.scrollState != RecyclerView.SCROLL_STATE_DRAGGING) {
          lastY = null
          return
        }
        trackMove(target, event, offsetBefore)
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        end(released = false)
        multiTouch = true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        val atEnd = !target.canScrollVertically(1)
        end(released = event.actionMasked == MotionEvent.ACTION_UP && atEnd)
        multiTouch = false
      }
    }
  }

  private fun trackMove(target: RecyclerView, event: MotionEvent, offsetBefore: Int) {
    val y = event.y
    val previous = lastY ?: y
    lastY = y
    // At the end, the list's stretch takes the travel it could not scroll and gives it back before
    // scrolling again, so the unscrolled travel is the pull.
    val scrolled = target.computeVerticalScrollOffset() - offsetBefore
    val unscrolled = (previous - y - scrolled) / density
    val next = if (target.canScrollVertically(1)) 0f else max(0f, pull + unscrolled)
    update(next, event.x, y)
  }

  private fun update(next: Float, x: Float, y: Float) {
    if (next <= 0f) {
      pullStartX = null
    } else if (pullStartX == null) {
      pullStartX = x
      pullStartY = y
    }
    val startX = pullStartX
    val nextSwing = startX?.let { (x - it) / density } ?: 0f
    val nextLift = if (startX != null) (pullStartY - y) / density else 0f
    val fingerMoved = nextSwing != swing || nextLift != lift
    if (next == pull && (next == 0f || !fingerMoved)) return
    pull = next
    swing = nextSwing
    lift = nextLift
    pulling = true
    runCatching { onPull?.callSync(next.toDouble(), nextSwing.toDouble(), nextLift.toDouble()) }
  }

  private fun end(released: Boolean) {
    if (pulling) runCatching { onPullEnd?.callSync(released) }
    pulling = false
    pull = 0f
    pullStartX = null
    swing = 0f
    lift = 0f
    lastY = null
  }

  private fun findList(view: View): RecyclerView? = when (view) {
    is RecyclerView -> view
    is ViewGroup -> (0 until view.childCount).firstNotNullOfOrNull { findList(view.getChildAt(it)) }
    else -> null
  }
}
