package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ViewConfiguration
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs

class HybridContextMenuView
private constructor(
  private val host: ContextMenuHostView,
  override val nativeState: ViewState,
) : HybridContextMenuViewSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<MenuItem> = emptyArray()
  override var menuTitle: String = ""

  private var itemProvider: Callback<() -> Array<MenuItem>>? = null
  private var onSelectListener: Callback<(id: String) -> Unit>? = null

  override fun setItemProvider(provider: Callback<() -> Array<MenuItem>>?) {
    itemProvider = provider
  }

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) {
    onSelectListener = listener
  }

  private fun resolveItems(): Array<MenuItem> {
    val provider = itemProvider
    return if (provider != null) {
      runCatching { provider.callSync() }.getOrDefault(emptyArray())
    } else {
      items
    }
  }

  private fun showContextMenu(): Boolean {
    val entries = resolveItems()
    if (entries.isEmpty()) return false
    val sections = contextMenuSections(entries.toList())
    T3Menu.show(host, sections, title = menuTitle) { id -> onSelectListener?.callAndForget(id) }
      ?: return false
    host.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    return true
  }

  init {
    nativeState.bind(this)
    host.onLongPress = ::showContextMenu
  }

  companion object : HybridContextMenuViewSpec.Companion {
    override fun constructor(): HybridContextMenuView {
      val host = ContextMenuHostView(AndroidHost.context)
      return HybridContextMenuView(host, ViewState(host))
    }
  }
}

private class ContextMenuHostView(context: Context) : NitroViewGroup(context) {
  var onLongPress: (() -> Boolean)? = null
  private val handler = Handler(Looper.getMainLooper())
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val longPressTimeout = ViewConfiguration.getLongPressTimeout().toLong()
  private var downX = 0f
  private var downY = 0f
  private var longPressed = false
  private var awaitingLongPress = false
  private val triggerLongPress = Runnable {
    awaitingLongPress = false
    if (onLongPress?.invoke() == true) {
      longPressed = true
      val now = android.os.SystemClock.uptimeMillis()
      val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, downX, downY, 0)
      super.dispatchTouchEvent(cancel)
      cancel.recycle()
    }
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        longPressed = false
        awaitingLongPress = true
        downX = event.x
        downY = event.y
        handler.removeCallbacks(triggerLongPress)
        handler.postDelayed(triggerLongPress, longPressTimeout)
      }
      MotionEvent.ACTION_MOVE -> {
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
          awaitingLongPress = false
          handler.removeCallbacks(triggerLongPress)
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        handler.removeCallbacks(triggerLongPress)
        // JavaScript shares the main thread, so a busy app can take the release before the timer.
        if (
          awaitingLongPress &&
            event.actionMasked == MotionEvent.ACTION_UP &&
            event.eventTime - event.downTime >= longPressTimeout
        ) {
          triggerLongPress.run()
        }
        awaitingLongPress = false
        if (longPressed) {
          longPressed = false
          return true
        }
      }
    }
    val handled = super.dispatchTouchEvent(event)
    // Android sends the rest of a touch only to a view that took its start. Without the release or
    // a list's cancel, a tap or a scroll over a child that takes no touches would open the menu.
    return handled || event.actionMasked == MotionEvent.ACTION_DOWN
  }

  // A child that starts a drag on touch, such as a video's scrubber, owns the hold too.
  override fun requestDisallowInterceptTouchEvent(disallowIntercept: Boolean) {
    if (disallowIntercept) {
      awaitingLongPress = false
      handler.removeCallbacks(triggerLongPress)
    }
    super.requestDisallowInterceptTouchEvent(disallowIntercept)
  }

  override fun onDetachedFromWindow() {
    handler.removeCallbacks(triggerLongPress)
    super.onDetachedFromWindow()
  }
}
