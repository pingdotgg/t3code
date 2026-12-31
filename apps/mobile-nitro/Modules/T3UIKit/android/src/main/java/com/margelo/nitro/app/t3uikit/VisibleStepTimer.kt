package com.margelo.nitro.app.t3uikit

import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.ViewTreeObserver

/**
 * Steps a loading animation on the main looper instead of per frame, and only while [view] can be
 * seen. Steps must stay at least 100 ms apart: below that Android counts the view as frequently
 * updating and votes for a high refresh rate. [onStep] returns the delay to the next step.
 */
internal class VisibleStepTimer(
  private val view: View,
  private val firstStepMs: Long,
  private val onRunningChanged: (Boolean) -> Unit,
  private val onStep: () -> Long,
) {
  private val handler = Handler(Looper.getMainLooper())
  private val visibleRect = Rect()
  // isAttachedToWindow is still true while the view detaches, so track it ourselves.
  private var attached = view.isAttachedToWindow
  private var running = false
  private var watched: ViewTreeObserver? = null

  var enabled = true
    set(value) {
      if (field == value) return
      field = value
      update()
    }

  private val advance =
    object : Runnable {
      override fun run() {
        update()
        if (running) handler.postDelayed(this, onStep())
      }
    }

  // The window only pre-draws when something else made it draw, so waiting here adds no frames.
  private val wake =
    ViewTreeObserver.OnPreDrawListener {
      update()
      true
    }

  init {
    view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          attached = true
          update()
        }

        override fun onViewDetachedFromWindow(v: View) {
          attached = false
          update()
        }
      },
    )
    update()
  }

  fun update() {
    val next = enabled && canBeSeen()
    watch(enabled && attached && !next)
    if (next == running) return
    running = next
    handler.removeCallbacks(advance)
    onRunningChanged(next)
    if (next) handler.postDelayed(advance, firstStepMs)
  }

  private fun watch(on: Boolean) {
    if (on == (watched != null)) return
    if (on) {
      watched = view.viewTreeObserver.also { it.addOnPreDrawListener(wake) }
    } else {
      watched?.takeIf { it.isAlive }?.removeOnPreDrawListener(wake)
      watched = null
    }
  }

  private fun canBeSeen(): Boolean {
    if (!attached || view.windowVisibility != View.VISIBLE) return false
    val resolver = view.context.contentResolver
    if (Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f) {
      return false
    }
    // Hidden panes are hidden with opacity 0, which isShown does not see.
    var current: View? = view
    while (current != null) {
      if (current.visibility != View.VISIBLE || current.alpha <= 0f) return false
      current = current.parent as? View
    }
    return view.getGlobalVisibleRect(visibleRect)
  }
}
