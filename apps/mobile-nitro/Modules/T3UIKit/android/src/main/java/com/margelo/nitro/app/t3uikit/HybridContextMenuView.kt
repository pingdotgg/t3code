package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.HapticFeedbackConstants
import android.view.Menu
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.widget.PopupMenu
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
    val popup = PopupMenu(host.context, host)
    val byId = HashMap<String, Int>(entries.size)
    entries.forEachIndexed { idx, entry -> byId[entry.id] = idx }
    val childrenByParent = entries.groupBy { it.parent }

    fun populate(menu: Menu, parentId: String) {
      val group = childrenByParent[parentId] ?: return
      for (entry in group) {
        val idx = byId[entry.id] ?: continue
        val label: CharSequence = if (entry.destructive) {
          SpannableString(entry.title).apply {
            setSpan(ForegroundColorSpan(0xFFDC2626.toInt()), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
        } else {
          entry.title
        }
        val hasChildren = !childrenByParent[entry.id].isNullOrEmpty()
        if (hasChildren) {
          val sub = menu.addSubMenu(Menu.NONE, idx, idx, label)
          populate(sub, entry.id)
        } else {
          val item = menu.add(Menu.NONE, idx, idx, label)
          item.isEnabled = !entry.disabled
          if (entry.on) {
            item.isCheckable = true
            item.isChecked = true
          }
        }
      }
    }

    populate(popup.menu, "")
    popup.setOnMenuItemClickListener { chosen ->
      val selected = entries.getOrNull(chosen.itemId) ?: return@setOnMenuItemClickListener false
      if (!childrenByParent[selected.id].isNullOrEmpty()) return@setOnMenuItemClickListener false
      onSelectListener?.callAndForget(selected.id)
      true
    }
    host.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    popup.show()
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
  private val triggerLongPress = Runnable {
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
        downX = event.x
        downY = event.y
        handler.removeCallbacks(triggerLongPress)
        handler.postDelayed(triggerLongPress, longPressTimeout)
      }
      MotionEvent.ACTION_MOVE -> {
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
          handler.removeCallbacks(triggerLongPress)
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        handler.removeCallbacks(triggerLongPress)
        if (longPressed) {
          longPressed = false
          return true
        }
      }
    }
    return super.dispatchTouchEvent(event)
  }

  override fun onDetachedFromWindow() {
    handler.removeCallbacks(triggerLongPress)
    super.onDetachedFromWindow()
  }
}
