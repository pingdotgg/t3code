package com.margelo.nitro.app.t3uikit

import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import kotlin.math.hypot

internal class MenuButtonDrag(
  private val button: View,
  private val listener: Callback<(GestureRecognizerState, Double, Double) -> Unit>,
) : View.OnTouchListener {
  private val slop = ViewConfiguration.get(button.context).scaledTouchSlop
  private val density = button.resources.displayMetrics.density.toDouble()
  private var startX = 0f
  private var startY = 0f
  private var dragging = false

  private val begin = Runnable {
    if (!button.isAttachedToWindow) return@Runnable
    button.parent.requestDisallowInterceptTouchEvent(true)
    button.isPressed = false
    dragging = true
    listener.callAndForget(GestureRecognizerState.BEGAN, 0.0, 0.0)
  }

  fun cancel() {
    button.removeCallbacks(begin)
    button.isPressed = false
    if (dragging) {
      dragging = false
      button.parent?.requestDisallowInterceptTouchEvent(false)
      listener.callAndForget(GestureRecognizerState.CANCELLED, 0.0, 0.0)
    }
  }

  override fun onTouch(view: View, event: MotionEvent): Boolean {
    val dx = event.rawX - startX
    val dy = event.rawY - startY
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        startX = event.rawX
        startY = event.rawY
        button.isPressed = true
        button.postDelayed(begin, 300)
      }
      MotionEvent.ACTION_MOVE -> {
        if (dragging) {
          listener.callAndForget(GestureRecognizerState.CHANGED, dx / density, dy / density)
        } else if (hypot(dx, dy) > slop) cancel()
      }
      MotionEvent.ACTION_UP -> {
        button.removeCallbacks(begin)
        if (dragging) {
          dragging = false
          button.parent?.requestDisallowInterceptTouchEvent(false)
          listener.callAndForget(GestureRecognizerState.ENDED, dx / density, dy / density)
        } else if (button.isPressed) {
          button.isPressed = false
          button.performClick()
        }
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> cancel()
    }
    return true
  }
}
