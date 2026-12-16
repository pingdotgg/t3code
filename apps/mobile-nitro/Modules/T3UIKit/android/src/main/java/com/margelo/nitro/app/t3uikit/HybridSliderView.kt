package com.margelo.nitro.app.t3uikit

import android.content.res.ColorStateList
import android.graphics.Color
import android.view.HapticFeedbackConstants
import androidx.core.view.ViewCompat
import com.google.android.material.slider.LabelFormatter
import com.google.android.material.slider.Slider
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

class HybridSliderView
private constructor(
  private val slider: Slider,
  override val nativeState: ViewState = ViewState(slider),
) : HybridSliderViewSpec(), NativeView, ViewOperations by nativeState, Slider.OnSliderTouchListener {
  override var min = 0.0
  override var max = 1.0
  override var step = 1.0
  override var value = 0.0
  override var label = ""
  override var valueLabel = ""
  override var tint = ""
    set(value) {
      field = value
      val colors = ColorStateList.valueOf(Color.parseColor(value))
      slider.trackActiveTintList = colors
      slider.thumbTintList = colors
    }

  private var tracking = false
  private var onChange: Callback<(Double) -> Unit>? = null

  init {
    nativeState.bind(this)
    slider.labelBehavior = LabelFormatter.LABEL_GONE
    slider.addOnSliderTouchListener(this)
    slider.addOnChangeListener { _, _, fromUser ->
      if (fromUser && !tracking) commit()
    }
  }

  override fun setOnChange(listener: Callback<(Double) -> Unit>?) {
    onChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    slider.valueFrom = min.toFloat()
    slider.valueTo = max.toFloat()
    slider.stepSize = step.toFloat()
    if (!tracking) slider.value = value.toFloat()
    slider.contentDescription = label
    ViewCompat.setStateDescription(slider, valueLabel)
  }

  override fun onStartTrackingTouch(slider: Slider) {
    tracking = true
  }

  override fun onStopTrackingTouch(slider: Slider) {
    tracking = false
    commit()
  }

  private fun commit() {
    // Material clamps ACTION_SET_PROGRESS to the range but skips the drag's step rounding.
    val next = (min + ((slider.value - min) / step).roundToInt() * step).coerceIn(min, max)
    if (slider.value != next.toFloat()) slider.value = next.toFloat()
    if (next == value) return
    value = next
    slider.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
    onChange?.callAndForget(next)
  }

  companion object : HybridSliderViewSpec.Companion {
    override fun constructor() = HybridSliderView(Slider(AndroidHost.context))
  }
}
