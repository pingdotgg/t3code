package com.margelo.nitro.app.t3uikit

import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

class HybridSegmentedControlView
private constructor(
  override val nativeState: ViewState,
  private val container: SegmentedLinearLayout,
) : HybridSegmentedControlViewSpec(), NativeView, ViewOperations by nativeState {

  override var labels: Array<String> = emptyArray()
    set(value) {
      if (field.contentEquals(value)) return
      field = value
      labelsDirty = true
    }

  override var selectedIndex: Double = -1.0
    set(value) {
      if (field == value) return
      field = value
      selectionDirty = true
    }

  override var apportionsSegmentWidthsByContent: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      labelsDirty = true
    }

  override var fontSize: Double = 14.0
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var trackColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var selectedColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var textColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var mutedColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var appearance: String = "light"

  private var labelsDirty = false
  private var selectionDirty = false
  private var styleDirty = true
  private var onSelectionChange: Callback<(index: Double) -> Unit>? = null

  init {
    nativeState.bind(this)
    container.onIndexSelected = { index ->
      val rounded = index.toDouble()
      if (selectedIndex != rounded) {
        selectedIndex = rounded
        updateSegmentStyles()
        onSelectionChange?.callAndForget(rounded)
      }
    }
  }

  override fun setOnSelectionChange(listener: Callback<(index: Double) -> Unit>?) {
    onSelectionChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (labelsDirty) {
      labelsDirty = false
      selectionDirty = false
      styleDirty = false
      rebuildSegments()
      return
    }
    if (styleDirty || selectionDirty) {
      styleDirty = false
      selectionDirty = false
      updateSegmentStyles()
    }
  }

  private fun dp(value: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, container.resources.displayMetrics)
      .roundToInt()

  private fun parseColor(value: String, fallback: Int): Int {
    if (value.isBlank()) return fallback
    return try {
      Color.parseColor(value.trim())
    } catch (_: IllegalArgumentException) {
      fallback
    }
  }

  private fun rebuildSegments() {
    container.removeAllViews()
    val horizontalPadding = dp(if (apportionsSegmentWidthsByContent) 10f else 6f)
    for (label in labels) {
      val item = TextView(container.context).apply {
        text = label
        gravity = Gravity.CENTER
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        setPadding(horizontalPadding, 0, horizontalPadding, 0)
      }
      val params = LinearLayout.LayoutParams(
        if (apportionsSegmentWidthsByContent) ViewGroup.LayoutParams.WRAP_CONTENT else 0,
        ViewGroup.LayoutParams.MATCH_PARENT,
        1f,
      )
      container.addView(item, params)
    }
    updateSegmentStyles()
  }

  private fun updateSegmentStyles() {
    val dark = appearance == "dark"
    val track = parseColor(
      trackColor,
      if (dark) Color.parseColor("#24FFFFFF") else Color.parseColor("#14000000"),
    )
    val selectedBg = parseColor(
      selectedColor,
      if (dark) Color.parseColor("#33FFFFFF") else Color.WHITE,
    )
    val selectedFg = parseColor(textColor, if (dark) Color.WHITE else Color.BLACK)
    val normalFg = parseColor(
      mutedColor,
      if (dark) Color.parseColor("#B8FFFFFF") else Color.parseColor("#9E000000"),
    )
    val trackRadius = dp(19f).toFloat()
    val thumbRadius = dp(16f).toFloat()
    val inset = dp(3f)
    container.setPadding(inset, inset, inset, inset)
    container.background = GradientDrawable().apply {
      setColor(track)
      cornerRadius = trackRadius
    }
    val active = selectedIndex.roundToInt()
    val sizeSp = if (fontSize > 0) fontSize.toFloat() else 14f
    for (i in 0 until container.childCount) {
      val child = container.getChildAt(i) as? TextView ?: continue
      val isSelected = i == active
      child.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
      child.setTextColor(if (isSelected) selectedFg else normalFg)
      child.setTypeface(null, if (isSelected) Typeface.BOLD else Typeface.NORMAL)
      child.background = if (isSelected) {
        GradientDrawable().apply {
          setColor(selectedBg)
          cornerRadius = thumbRadius
        }
      } else {
        null
      }
    }
  }

  private class SegmentedLinearLayout : LinearLayout(AndroidHost.context) {
    var onIndexSelected: ((Int) -> Unit)? = null

    init {
      orientation = HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
      if (childCount == 0) return false
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
          val x = event.x
          for (i in 0 until childCount) {
            val child = getChildAt(i)
            if (x >= child.left && x <= child.right) {
              onIndexSelected?.invoke(i)
              break
            }
          }
          return true
        }
      }
      return super.onTouchEvent(event)
    }
  }

  companion object : HybridSegmentedControlViewSpec.Companion {
    override fun constructor(): HybridSegmentedControlView {
      val view = SegmentedLinearLayout()
      return HybridSegmentedControlView(ViewState(view), view)
    }
  }
}
