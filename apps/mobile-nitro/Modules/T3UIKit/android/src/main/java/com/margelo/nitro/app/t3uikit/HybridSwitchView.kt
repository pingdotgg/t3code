package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.ColorStateList
import android.view.ContextThemeWrapper
import android.view.MotionEvent
import android.view.ViewGroup
import com.google.android.material.materialswitch.MaterialSwitch
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridSwitchView
private constructor(
  override val nativeState: ViewState,
  private val host: SwitchHost,
) : HybridSwitchViewSpec(), NativeView, ViewOperations by nativeState {
  private val control = host.control
  private var onChange: Callback<(value: Boolean) -> Unit>? = null
  private var isShowing = false
  private var colorsDirty = true

  override var value: Boolean = false
    set(value) {
      field = value
      if (control.isChecked == value) return
      isShowing = true
      // Animates by itself once it is on screen.
      control.isChecked = value
      isShowing = false
      if (!control.isLaidOut) control.jumpDrawablesToCurrentState()
    }

  override var disabled: Boolean = false
    set(value) {
      field = value
      control.isEnabled = !value
      // Keeps its colors, as Material's disabled ones vanish on dark cards.
      host.alpha = if (value) DISABLED_ALPHA else 1f
    }

  // Without them the switch is part of its row for TalkBack, which reads its state along with it.
  override var handlesTouches: Boolean = true
    set(value) {
      field = value
      host.handlesTouches = value
      control.isClickable = value
      control.isFocusable = value
    }

  override var accessibilityTitle: String = ""
    set(value) {
      field = value
      control.contentDescription = value.ifEmpty { null }
    }

  override var trackColor: String = ""
    set(value) {
      field = value
      colorsDirty = true
    }

  override var thumbColor: String = ""
    set(value) {
      field = value
      colorsDirty = true
    }

  override var offTrackColor: String = ""
    set(value) {
      field = value
      colorsDirty = true
    }

  override var offThumbColor: String = ""
    set(value) {
      field = value
      colorsDirty = true
    }

  override var appearance: String = ""

  init {
    nativeState.bind(this)
    control.setOnCheckedChangeListener { _, isChecked ->
      if (!isShowing) onChange?.callAndForget(isChecked)
    }
  }

  override fun setOnChange(listener: Callback<(value: Boolean) -> Unit>?) {
    onChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!colorsDirty) return
    colorsDirty = false
    val track = parseCssColor(trackColor) ?: return
    val thumb = parseCssColor(thumbColor) ?: return
    val offTrack = parseCssColor(offTrackColor) ?: return
    val offThumb = parseCssColor(offThumbColor) ?: return
    control.trackTintList = checkable(track, offTrack)
    control.trackDecorationTintList = checkable(track, offThumb)
    control.thumbTintList = checkable(thumb, offThumb)
  }

  private fun checkable(on: Int, off: Int) =
    ColorStateList(arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(on, off))

  /** Centers the switch at its own size, which can be a little taller than the frame. */
  class SwitchHost(context: Context) : ViewGroup(context) {
    val control =
      MaterialSwitch(ContextThemeWrapper(context, com.google.android.material.R.style.Theme_Material3_DayNight))
    var handlesTouches = true

    init {
      clipChildren = false
      control.minimumHeight = 0
      control.minHeight = 0
      control.minWidth = 0
      control.setPadding(0, 0, 0, 0)
      addView(control)
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean =
      handlesTouches && super.dispatchTouchEvent(event)

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
      val natural = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
      control.measure(natural, natural)
      setMeasuredDimension(
        resolveSize(control.measuredWidth, widthMeasureSpec),
        resolveSize(control.measuredHeight, heightMeasureSpec),
      )
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
      val x = (r - l - control.measuredWidth) / 2
      val y = (b - t - control.measuredHeight) / 2
      control.layout(x, y, x + control.measuredWidth, y + control.measuredHeight)
    }
  }

  companion object : HybridSwitchViewSpec.Companion {
    private const val DISABLED_ALPHA = 0.5f

    override fun constructor(): HybridSwitchView {
      val host = SwitchHost(AndroidHost.context)
      return HybridSwitchView(ViewState(host), host)
    }
  }
}
