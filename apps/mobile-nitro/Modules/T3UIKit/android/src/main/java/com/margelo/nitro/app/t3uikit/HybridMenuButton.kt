package com.margelo.nitro.app.t3uikit

import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.Button
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridMenuButton
private constructor(
  override val nativeState: ViewState,
) : HybridMenuButtonSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<NavigationFilter> = emptyArray()

  override var accessibilityTitle: String = ""
    set(value) {
      field = value
      nativeState.view.contentDescription = value.ifEmpty { null }
    }

  override var opensOnLongPress: Boolean = false

  override var resetKey: String = ""
    set(value) {
      if (field == value) return
      field = value
      openMenu?.dismiss()
    }

  override var disabled: Boolean = false
    set(value) {
      field = value
      nativeState.view.isEnabled = !value
    }

  private var onSelectListener: Callback<(id: String) -> Unit>? = null
  private var onPressListener: Callback<() -> Unit>? = null

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) {
    onSelectListener = listener
  }

  override fun setOnPress(listener: Callback<() -> Unit>?) {
    onPressListener = listener
  }

  private var openMenu: T3Menu? = null

  private fun showPopup() {
    val sections = filterMenuSections(items.toList())
    val view = nativeState.view
    // A menu over a whole row belongs to the value at the row's end.
    val gravity = if (!opensOnLongPress && view.width > view.rootView.width / 2) Gravity.END else Gravity.START
    val onDismiss = {
      openMenu = null
      feedback.open = false
    }
    openMenu =
      T3Menu.show(view, sections, gravity = gravity, onDismiss = onDismiss) { id ->
        onSelectListener?.callAndForget(id)
      } ?: return
    feedback.open = true
  }

  private val feedback = MenuTriggerFeedback(nativeState.view)
  private var longPressed = false

  init {
    nativeState.bind(this)
    val view = nativeState.view
    view.isClickable = true
    view.isLongClickable = true
    view.foreground = feedback.drawable
    view.setOnClickListener {
      if (opensOnLongPress) {
        onPressListener?.callAndForget()
      } else {
        showPopup()
      }
    }
    view.setOnLongClickListener {
      if (opensOnLongPress && items.isNotEmpty()) {
        longPressed = true
        showPopup()
        true
      } else {
        false
      }
    }
    view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(attached: View) = Unit

        override fun onViewDetachedFromWindow(detached: View) {
          openMenu?.dismiss()
        }
      },
    )
    // JavaScript shares the main thread, so a busy app can take the release before Android's
    // long-press timer. The touch's own times still tell a hold from a tap.
    view.setOnTouchListener { _, event ->
      if (event.actionMasked == MotionEvent.ACTION_DOWN) longPressed = false
      val lateHold =
        event.actionMasked == MotionEvent.ACTION_UP &&
          opensOnLongPress &&
          !longPressed &&
          event.eventTime - event.downTime >= ViewConfiguration.getLongPressTimeout() &&
          event.x in 0f..view.width.toFloat() &&
          event.y in 0f..view.height.toFloat() &&
          view.performLongClick()
      if (lateHold) {
        val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
        view.onTouchEvent(cancel)
        cancel.recycle()
      }
      lateHold
    }
  }

  companion object : HybridMenuButtonSpec.Companion {
    override fun constructor(): HybridMenuButton {
      val view =
        object : NitroViewGroup(AndroidHost.context) {
          override fun getAccessibilityClassName(): CharSequence = Button::class.java.name
        }
      return HybridMenuButton(ViewState(view))
    }
  }
}
