package com.margelo.nitro.app.t3uikit

import android.animation.ValueAnimator
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewTreeObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.margelo.nitro.renderer.AndroidHost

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
  private var wakeScheduled = false
  private val scheduledWake = Runnable {
    wakeScheduled = false
    update()
  }
  private var lifecycle: Lifecycle? = null
  // A paused activity can stay on screen behind a system prompt.
  private val onLifecycleEvent = LifecycleEventObserver { _, _ -> update() }
  private val onCoverChanged: () -> Unit = { update() }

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
      // Runs on every draw of the window while stopped, so it only books one look 100 ms later.
      if (!wakeScheduled) {
        wakeScheduled = true
        handler.postDelayed(scheduledWake, WAKE_CHECK_MS)
      }
      true
    }

  init {
    view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          attached = true
          lifecycle =
            runCatching { AndroidHost.activity }.getOrNull()?.lifecycle?.also {
              it.addObserver(onLifecycleEvent)
            }
          FullScreenCover.listeners.add(onCoverChanged)
          update()
        }

        override fun onViewDetachedFromWindow(v: View) {
          attached = false
          lifecycle?.removeObserver(onLifecycleEvent)
          lifecycle = null
          FullScreenCover.listeners.remove(onCoverChanged)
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
      handler.removeCallbacks(scheduledWake)
      wakeScheduled = false
    }
  }

  private fun canBeSeen(): Boolean {
    if (!attached || view.windowVisibility != View.VISIBLE) return false
    if (!ValueAnimator.areAnimatorsEnabled()) return false
    if (lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) == false) return false
    if (FullScreenCover.covers(view)) return false
    // Hidden panes are hidden with opacity 0, which isShown does not see.
    var current: View? = view
    while (current != null) {
      if (current.visibility != View.VISIBLE || current.alpha <= 0f) return false
      current = current.parent as? View
    }
    return view.getGlobalVisibleRect(visibleRect)
  }

  private companion object {
    const val WAKE_CHECK_MS = 100L
  }
}

/**
 * Full-screen dialogs open in a window of their own, so a view under one is still attached, shown
 * and unclipped in the activity's window. They count themselves here.
 */
internal object FullScreenCover {
  val listeners = LinkedHashSet<() -> Unit>()
  private var count = 0

  fun changeBy(delta: Int) {
    count += delta
    listeners.toList().forEach { it() }
  }

  fun covers(view: View): Boolean =
    count > 0 && view.rootView === runCatching { AndroidHost.activity }.getOrNull()?.window?.decorView
}
