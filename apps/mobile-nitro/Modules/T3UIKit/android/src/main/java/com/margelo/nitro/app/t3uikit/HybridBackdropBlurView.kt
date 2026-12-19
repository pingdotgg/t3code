package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridListView
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridBackdropBlurView
private constructor(
  private val host: BackdropBlurHostView,
  override val nativeState: ViewState,
) : HybridBackdropBlurViewSpec(), NativeView, ViewOperations by nativeState {
  override var blurRadius: Double = 0.0
    set(value) {
      field = value
      host.blurRadiusPx = (value * host.resources.displayMetrics.density).toFloat()
    }

  override var tintColor: Double = 0.0
    set(value) {
      field = value
      host.tintArgb = rgbaToArgb(value)
    }

  override var backdropColor: Double = 0.0
    set(value) {
      field = value
      host.backdropArgb = rgbaToArgb(value)
    }

  init {
    nativeState.bind(this)
  }

  companion object : HybridBackdropBlurViewSpec.Companion {
    override fun constructor(): HybridBackdropBlurView {
      val host = BackdropBlurHostView(AndroidHost.context)
      return HybridBackdropBlurView(host, ViewState(host))
    }

    private fun rgbaToArgb(rgba: Double): Int {
      val value = rgba.toLong() and 0xFFFFFFFFL
      return (((value and 0xFF) shl 24) or (value ushr 8)).toInt()
    }
  }
}

/**
 * Records the List behind it into a RenderNode with a blur effect, offset so the List lines up
 * with what this view covers, and draws that under its children. The List's own RenderNodes are
 * reused, so a frame costs one recording and the GPU blur. It redraws when the List changes or
 * this view moves against it (the composer riding the keyboard).
 */
private class BackdropBlurHostView(context: Context) : NitroViewGroup(context) {
  private val backdrop = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) RenderNode("T3BackdropBlur") else null
  private val ownLocation = IntArray(2)
  private val sourceLocation = IntArray(2)
  private var source: View? = null
  private var offsetX = Int.MIN_VALUE
  private var offsetY = Int.MIN_VALUE

  var blurRadiusPx = 0f
    set(value) {
      if (field == value) return
      field = value
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        backdrop?.setRenderEffect(
          if (value > 0f) RenderEffect.createBlurEffect(value, value, Shader.TileMode.CLAMP) else null,
        )
      }
      invalidate()
    }

  var tintArgb = Color.TRANSPARENT
    set(value) {
      if (field == value) return
      field = value
      invalidate()
    }

  var backdropArgb = Color.TRANSPARENT
    set(value) {
      if (field == value) return
      field = value
      invalidate()
    }

  private val preDrawListener =
    ViewTreeObserver.OnPreDrawListener {
      val list = source?.takeIf { it.isAttachedToWindow } ?: findSource().also { source = it }
      if (list != null) {
        getLocationInWindow(ownLocation)
        list.getLocationInWindow(sourceLocation)
        val x = sourceLocation[0] - ownLocation[0]
        val y = sourceLocation[1] - ownLocation[1]
        if (list.isDirty || x != offsetX || y != offsetY) invalidate()
      }
      true
    }

  init {
    setWillNotDraw(false)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    source = null
    viewTreeObserver.addOnPreDrawListener(preDrawListener)
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnPreDrawListener(preDrawListener)
    source = null
    super.onDetachedFromWindow()
  }

  // The nearest List drawn beside one of this view's ancestors, never one this view is inside.
  private fun findSource(): View? {
    var branch: View = this
    var parent = branch.parent as? ViewGroup
    while (parent != null) {
      for (i in 0 until parent.childCount) {
        val child = parent.getChildAt(i)
        if (child !== branch && child is HybridListView.ListViewShell && child.visibility == View.VISIBLE) {
          return child
        }
      }
      branch = parent
      parent = parent.parent as? ViewGroup
    }
    return null
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val node = backdrop
    val list = source
    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && node != null && list != null &&
      canvas.isHardwareAccelerated && width > 0 && height > 0
    ) {
      getLocationInWindow(ownLocation)
      list.getLocationInWindow(sourceLocation)
      offsetX = sourceLocation[0] - ownLocation[0]
      offsetY = sourceLocation[1] - ownLocation[1]
      node.setPosition(0, 0, width, height)
      val recording = node.beginRecording(width, height)
      try {
        recording.drawColor(backdropArgb)
        recording.translate(offsetX.toFloat(), offsetY.toFloat())
        list.draw(recording)
      } finally {
        node.endRecording()
      }
      canvas.drawRenderNode(node)
    }
    canvas.drawColor(tintArgb)
  }
}
