package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.view.HapticFeedbackConstants
import android.view.Gravity
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import androidx.dynamicanimation.animation.FloatValueHolder
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.lang.ref.WeakReference
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

class HybridSwipeActionsView
private constructor(
  private val hostView: SwipeActionsHostView,
  override val nativeState: ViewState,
) : HybridSwipeActionsViewSpec(), NativeView, ViewOperations by nativeState {
  override var actions: Array<SwipeAction> = emptyArray()
    set(value) {
      field = value
      hostView.setStaticActions(value)
    }

  override var hasActions: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.hasActions = value
    }

  override var compact: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.compact = value
    }

  override var actionsBackground: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.actionsBackgroundColor = parseSwipeCssColor(value)
    }

  override var labelColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.labelTextColor = parseSwipeCssColor(value) ?: 0xFF71717A.toInt()
    }

  override var resetKey: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.resetSnap()
    }

  override fun close() {
    hostView.closeAnimated()
  }

  override fun setActionProvider(provider: Callback<() -> Array<SwipeAction>>?) {
    hostView.actionProvider = provider
  }

  override fun setOnAction(listener: Callback<(id: String) -> Unit>?) {
    hostView.onAction = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridSwipeActionsViewSpec.Companion {
    override fun constructor(): HybridSwipeActionsView {
      val host = SwipeActionsHostView(AndroidHost.context)
      return HybridSwipeActionsView(host, ViewState(host))
    }
  }
}

private class SwipeActionsHostView(context: Context) : NitroViewGroup(context) {
  private val density = resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val minFlingVelocity = ViewConfiguration.get(context).scaledMinimumFlingVelocity

  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val circlePaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val glyphPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    textAlign = Paint.Align.CENTER
    typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
  }
  private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    textAlign = Paint.Align.CENTER
    textSize = 11f * density
    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
  }

  private var resolvedActions: Array<SwipeAction> = emptyArray()
  private var actionsLoaded = false
  var hasActions: Boolean = false
  var compact: Boolean = false
    set(value) {
      field = value
      if (revealPx > 0f) invalidate()
    }
  var actionsBackgroundColor: Int? = null
    set(value) {
      field = value
      if (revealPx > 0f) invalidate()
    }
  var labelTextColor: Int = 0xFF71717A.toInt()
    set(value) {
      field = value
      if (revealPx > 0f) invalidate()
    }
  var actionProvider: Callback<() -> Array<SwipeAction>>? = null
    set(value) {
      field = value
      actionsLoaded = false
    }
  var onAction: Callback<(id: String) -> Unit>? = null

  private var revealPx = 0f
  private var dismissed = false
  private var armed = false
  private var dragging = false
  private var downX = 0f
  private var downY = 0f
  private var panStartReveal = 0f
  private var velocityTracker: VelocityTracker? = null
  private var springAnim: SpringAnimation? = null

  private val slotWidthPx get() = 64f * density
  private val actionsWidthPx get() = slotWidthPx * resolvedActions.size
  private val fullSwipeThresholdPx get() = max(actionsWidthPx + 44f * density, width * 0.58f)
  // A lazy provider only swipes while the row says it has actions: a row that cannot swipe keeps
  // its provider mounted, and asking it on every drag would call into JavaScript for nothing.
  private val swipeEnabled get() =
    if (actionProvider != null) hasActions else hasActions || resolvedActions.isNotEmpty()

  fun setStaticActions(next: Array<SwipeAction>) {
    resolvedActions = next
    actionsLoaded = true
    if (next.isEmpty() && actionProvider == null) resetSnap()
    else if (revealPx > 0f) invalidate()
  }

  private fun ensureActionsLoaded() {
    if (actionsLoaded && resolvedActions.isNotEmpty()) return
    val provider = actionProvider ?: return
    val provided = runCatching { provider.callSync() }.getOrNull() ?: return
    resolvedActions = provided
    actionsLoaded = true
  }

  fun resetSnap() {
    springAnim?.cancel()
    springAnim = null
    dismissed = false
    armed = false
    dragging = false
    actionsLoaded = actionProvider == null
    setReveal(0f)
    if (openRow?.get() === this) openRow = null
  }

  fun closeAnimated() {
    dismissed = false
    armed = false
    if (openRow?.get() === this) openRow = null
    animateRevealTo(0f)
  }

  private fun setReveal(next: Float) {
    val clamped = next.coerceAtLeast(0f)
    if (revealPx == clamped) return
    revealPx = clamped
    val shift = -clamped
    for (i in 0 until childCount) {
      getChildAt(i).translationX = shift
    }
    invalidate()
  }

  private fun animateRevealTo(target: Float, onEnd: (() -> Unit)? = null) {
    springAnim?.cancel()
    if (abs(revealPx - target) < 0.5f) {
      setReveal(target)
      onEnd?.invoke()
      return
    }
    val holder = FloatValueHolder(revealPx)
    val anim = SpringAnimation(holder).apply {
      spring = SpringForce(target).apply {
        stiffness = SpringForce.STIFFNESS_MEDIUM
        dampingRatio = SpringForce.DAMPING_RATIO_NO_BOUNCY
      }
      addUpdateListener { _, value, _ -> setReveal(value) }
      addEndListener { _, _, _, _ -> onEnd?.invoke() }
    }
    springAnim = anim
    anim.start()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    springAnim?.cancel()
    if (openRow?.get() === this) openRow = null
  }

  override fun dispatchDraw(canvas: Canvas) {
    if (revealPx > 0.5f && resolvedActions.isNotEmpty()) {
      drawActionsTray(canvas)
    }
    super.dispatchDraw(canvas)
  }

  private fun drawActionsTray(canvas: Canvas) {
    val trayLeft = (width - revealPx).coerceAtLeast(0f)
    val trayRight = width.toFloat()
    val trayHeight = height.toFloat()
    actionsBackgroundColor?.let { bg ->
      bgPaint.color = bg
      canvas.drawRect(trayLeft, 0f, trayRight, trayHeight, bgPaint)
    }

    val count = resolvedActions.size
    if (count == 0) return
    val visibleWidth = trayRight - trayLeft
    val verticalInset = 2f * density
    val availableHeight = (trayHeight - verticalInset * 2f).coerceAtLeast(0f)
    val labelHeight = 14f * density
    val showLabel = !compact && availableHeight >= 36f * density + labelHeight
    val maxCircle = (if (compact) 28f else 36f) * density
    val minCircle = 22f * density
    val circleRoom = if (showLabel) availableHeight - labelHeight else availableHeight
    val circleDiameter = circleRoom.coerceIn(minCircle.coerceAtMost(availableHeight), maxCircle)
    val radius = circleDiameter / 2f

    canvas.save()
    canvas.clipRect(trayLeft, 0f, trayRight, trayHeight)
    val slotW = if (armed) visibleWidth else max(slotWidthPx, visibleWidth / count)

    for (index in 0 until count) {
      if (armed && index > 0) break
      val action = resolvedActions[index]
      val cx = if (armed) {
        trayLeft + visibleWidth / 2f
      } else {
        trayRight - (count - index - 0.5f) * slotW
      }
      val stackHeight = circleDiameter + (if (showLabel) labelHeight else 0f)
      val circleTop = max(verticalInset, (trayHeight - stackHeight) / 2f)
      val cy = circleTop + radius

      circlePaint.color = parseSwipeCssColor(action.fill) ?: 0xFF3F3F46.toInt()
      canvas.drawCircle(cx, cy, radius, circlePaint)

      glyphPaint.color = parseSwipeCssColor(action.iconColor) ?: Color.WHITE
      glyphPaint.textSize = circleDiameter * (if (compact) 13f / 28f else 15f / 36f)
      val glyph = symbolGlyph(action.systemImage, action.title)
      val glyphBaseline = cy - (glyphPaint.descent() + glyphPaint.ascent()) / 2f
      canvas.drawText(glyph, cx, glyphBaseline, glyphPaint)

      if (showLabel && action.title.isNotEmpty()) {
        labelPaint.color = labelTextColor
        val labelY = circleTop + circleDiameter + 12f * density
        canvas.drawText(action.title, cx, labelY, labelPaint)
      }
    }
    canvas.restore()
  }

  override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        springAnim?.cancel()
        downX = event.x
        downY = event.y
        panStartReveal = revealPx
        dragging = false
        // If open, intercept taps on either the revealed tray OR the shifted content so taps don't
        // accidentally trigger the underlying row click.
        if (revealPx > 0.5f) {
          return true
        }
        return false
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        val dy = event.y - downY
        if (abs(dx) > touchSlop && abs(dx) > abs(dy) * 1.15f) {
          if (dx < 0f || revealPx > 0.5f) {
            ensureActionsLoaded()
            if (resolvedActions.isNotEmpty()) {
              dragging = true
              closeOtherOpenRow()
              parent?.requestDisallowInterceptTouchEvent(true)
              return true
            }
          }
        }
      }
    }
    return false
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    if (velocityTracker == null) velocityTracker = VelocityTracker.obtain()
    velocityTracker?.addMovement(event)

    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        panStartReveal = revealPx
        dragging = false
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        val dy = event.y - downY
        if (!dragging && abs(dx) > touchSlop && abs(dx) > abs(dy)) {
          ensureActionsLoaded()
          if (resolvedActions.isNotEmpty()) {
            dragging = true
            closeOtherOpenRow()
            parent?.requestDisallowInterceptTouchEvent(true)
          }
        }
        if (dragging) {
          val raw = (panStartReveal - dx).coerceAtLeast(0f)
          val maxTray = actionsWidthPx
          val nextReveal = if (resolvedActions.firstOrNull()?.fullSwipe == "none") {
            raw.coerceAtMost(maxTray)
          } else if (raw <= maxTray) {
            raw
          } else {
            maxTray + (raw - maxTray) * 0.65f
          }
          val nowArmed = resolvedActions.isNotEmpty() &&
            resolvedActions[0].menu.isEmpty() &&
            nextReveal >= fullSwipeThresholdPx
          if (nowArmed != armed) {
            armed = nowArmed
            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
          }
          setReveal(nextReveal)
          return true
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        parent?.requestDisallowInterceptTouchEvent(false)
        val vt = velocityTracker
        vt?.computeCurrentVelocity(1000)
        val vx = vt?.xVelocity ?: 0f
        vt?.recycle()
        velocityTracker = null

        if (dragging) {
          dragging = false
          val wasArmed = armed
          armed = false
          if (event.actionMasked == MotionEvent.ACTION_UP && wasArmed && resolvedActions.isNotEmpty()) {
            val lead = resolvedActions[0]
            if (lead.fullSwipe != "dismiss") {
              closeAnimated()
              if (lead.fullSwipe == "close") onAction?.callAndForget(lead.id)
              return true
            }
            dismissed = true
            animateRevealTo(width.toFloat()) {
              onAction?.callAndForget(lead.id)
            }
          } else {
            val openTarget = actionsWidthPx
            val shouldOpen = event.actionMasked == MotionEvent.ACTION_UP &&
              openTarget > 0f &&
              (revealPx > openTarget * 0.45f || (vx < -minFlingVelocity && revealPx > openTarget * 0.2f))
            if (shouldOpen) {
              openRow = WeakReference(this)
              animateRevealTo(openTarget)
            } else {
              closeAnimated()
            }
          }
          return true
        } else if (event.actionMasked == MotionEvent.ACTION_UP && revealPx > 0.5f) {
          val trayLeft = width - revealPx
          if (event.x >= trayLeft && resolvedActions.isNotEmpty()) {
            val count = resolvedActions.size
            val slotW = max(slotWidthPx, revealPx / count)
            val fromRight = width - event.x
            val reverseIndex = (fromRight / slotW).toInt().coerceIn(0, count - 1)
            val actionIndex = count - 1 - reverseIndex
            handleActionTap(resolvedActions[actionIndex])
          } else {
            closeAnimated()
          }
          return true
        }
      }
    }
    return revealPx > 0.5f || dragging
  }

  private fun handleActionTap(action: SwipeAction) {
    performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    if (action.menu.isNotEmpty()) {
      T3Menu.show(this, contextMenuSections(action.menu.toList()), title = action.menuTitle, gravity = Gravity.END) { id ->
        closeAnimated()
        onAction?.callAndForget(id)
      }
    } else {
      closeAnimated()
      onAction?.callAndForget(action.id)
    }
  }

  private fun closeOtherOpenRow() {
    val existing = openRow?.get()
    if (existing != null && existing !== this) {
      existing.closeAnimated()
    }
  }

  private fun symbolGlyph(systemImage: String, title: String): String = when {
    systemImage.contains("trash") -> "✕"
    systemImage.contains("archivebox") -> "⬇"
    systemImage.contains("pin.slash") -> "⊘"
    systemImage.contains("pin") -> "★"
    systemImage.contains("bell") || systemImage.contains("clock") || systemImage.contains("moon") -> "⏰"
    systemImage.contains("checkmark") -> "✓"
    systemImage.contains("envelope") -> "✉"
    systemImage.contains("ellipsis") -> "•••"
    title.isNotEmpty() -> title.take(1).uppercase()
    else -> "•"
  }

  companion object {
    private var openRow: WeakReference<SwipeActionsHostView>? = null
  }
}

private fun parseSwipeCssColor(raw: String?): Int? {
  if (raw.isNullOrBlank()) return null
  val text = raw.trim()
  return try {
    when {
      text.length == 9 && text.startsWith("#") ->
        Color.parseColor("#${text.substring(7, 9)}${text.substring(1, 7)}")
      text.length == 4 && text.startsWith("#") ->
        Color.parseColor("#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}")
      text.startsWith("#") -> Color.parseColor(text)
      text.startsWith("rgb", ignoreCase = true) -> {
        val inner = text.substringAfter("(").substringBefore(")").split(",")
        if (inner.size < 3) null
        else {
          val r = inner[0].trim().toDouble().toInt().coerceIn(0, 255)
          val g = inner[1].trim().toDouble().toInt().coerceIn(0, 255)
          val b = inner[2].trim().toDouble().toInt().coerceIn(0, 255)
          val a = if (inner.size >= 4) (inner[3].trim().toDouble() * 255.0).toInt().coerceIn(0, 255) else 255
          Color.argb(a, r, g, b)
        }
      }
      else -> Color.parseColor(text)
    }
  } catch (_: Throwable) {
    null
  }
}
