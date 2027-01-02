package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.RectF
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import org.json.JSONArray
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

class HybridUsageChartView
private constructor(
  private val chartView: UsageBarChartCanvasView,
  override val nativeState: ViewState,
) : HybridUsageChartViewSpec(), NativeView, ViewOperations by nativeState {
  private var appliedDataJson = ""
  private var appliedRuleColor = ""

  override var dataJson: String = ""
  override var ruleColor: String = "#888888"

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (dataJson != appliedDataJson || ruleColor != appliedRuleColor) {
      appliedDataJson = dataJson
      appliedRuleColor = ruleColor
      chartView.update(dataJson, ruleColor)
    }
  }

  override fun setOnSelectIndex(listener: Callback<(index: Double) -> Unit>?) {
    chartView.onSelectIndex = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridUsageChartViewSpec.Companion {
    override fun constructor(): HybridUsageChartView {
      val view = UsageBarChartCanvasView(AndroidHost.context)
      return HybridUsageChartView(view, ViewState(view))
    }
  }
}

private data class ChartSegment(val value: Double, val color: Int)
private data class ChartBucket(val total: Double, val segments: List<ChartSegment>)

private class UsageBarChartCanvasView(context: Context) : View(context) {
  private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val rulePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = resources.displayMetrics.density
    pathEffect = DashPathEffect(floatArrayOf(6f, 6f), 0f)
  }
  private val rect = RectF()
  private var buckets: List<ChartBucket> = emptyList()
  private var maxTotal = 0.0
  private var selectedIndex = -1
  var onSelectIndex: Callback<(index: Double) -> Unit>? = null

  fun update(dataJson: String, ruleColorHex: String) {
    rulePaint.color = parseHexColor(ruleColorHex) ?: 0xAA888888.toInt()
    val parsed = ArrayList<ChartBucket>()
    var peak = 0.0
    runCatching {
      val arr = JSONArray(dataJson)
      for (i in 0 until arr.length()) {
        val obj = arr.getJSONObject(i)
        val total = obj.optDouble("total", 0.0)
        if (total > peak) peak = total
        val segsArr = obj.optJSONArray("segments")
        val segs = ArrayList<ChartSegment>()
        if (segsArr != null) {
          for (j in 0 until segsArr.length()) {
            val s = segsArr.getJSONObject(j)
            segs.add(
              ChartSegment(
                value = s.optDouble("value", 0.0),
                color = parseHexColor(s.optString("color")) ?: Color.GRAY,
              ),
            )
          }
        }
        parsed.add(ChartBucket(total, segs))
      }
    }
    buckets = parsed
    maxTotal = peak
    if (selectedIndex >= parsed.size) selectedIndex = -1
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val count = buckets.size
    if (count == 0 || width <= 0 || height <= 0 || maxTotal <= 0.0) return

    val density = resources.displayMetrics.density
    val gap = max(1f, density)
    val slotWidth = width.toFloat() / count.toFloat()
    val barWidth = min(slotWidth, max(1f, slotWidth - gap))
    val radius = min(2f * density, barWidth * 0.5f)

    for (i in 0 until count) {
      val bucket = buckets[i]
      if (bucket.total <= 0.0) continue
      val left = i * slotWidth + (slotWidth - barWidth) * 0.5f
      val right = left + barWidth
      val dimmed = selectedIndex >= 0 && selectedIndex != i
      var bottom = height.toFloat()
      for ((segIndex, seg) in bucket.segments.withIndex()) {
        val segHeight = ((seg.value / maxTotal) * height.toDouble()).toFloat()
        if (segHeight <= 0f) continue
        val top = max(0f, bottom - segHeight)
        barPaint.color = seg.color
        barPaint.alpha = if (dimmed) 90 else 255
        rect.set(left, top, right, bottom)
        if (segIndex == bucket.segments.lastIndex) {
          canvas.drawRoundRect(rect, radius, radius, barPaint)
        } else {
          canvas.drawRect(rect, barPaint)
        }
        bottom = top
      }
    }

    if (selectedIndex in 0 until count) {
      val centerX = (selectedIndex + 0.5f) * slotWidth
      canvas.drawLine(centerX, 0f, centerX, height.toFloat(), rulePaint)
    }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (buckets.isEmpty() || width <= 0) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
        parent?.requestDisallowInterceptTouchEvent(true)
        val ratio = (event.x / width.toFloat()).coerceIn(0f, 0.9999f)
        val index = max(0, min(buckets.size - 1, floor(ratio * buckets.size).toInt()))
        if (index != selectedIndex) {
          selectedIndex = index
          performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
          invalidate()
          onSelectIndex?.callAndForget(index.toDouble())
        }
        return true
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        parent?.requestDisallowInterceptTouchEvent(false)
        if (selectedIndex != -1) {
          selectedIndex = -1
          invalidate()
          onSelectIndex?.callAndForget(-1.0)
        }
        return true
      }
    }
    return super.onTouchEvent(event)
  }

  private fun parseHexColor(raw: String?): Int? {
    if (raw.isNullOrBlank()) return null
    val text = raw.trim()
    return runCatching {
      when {
        text.length == 9 && text.startsWith("#") -> {
          val rrggbb = text.substring(1, 7)
          val aa = text.substring(7, 9)
          Color.parseColor("#$aa$rrggbb")
        }
        text.startsWith("#") -> Color.parseColor(text)
        else -> null
      }
    }.getOrNull()
  }
}
