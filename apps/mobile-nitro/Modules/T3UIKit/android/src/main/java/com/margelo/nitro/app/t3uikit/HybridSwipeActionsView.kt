package com.margelo.nitro.app.t3uikit

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import android.view.accessibility.AccessibilityEvent
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.view.animation.PathInterpolator
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat.AccessibilityActionCompat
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
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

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
      hostView.actionsBackgroundColor = parseCssColor(value)
    }

  override var labelColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.labelTextColor = parseCssColor(value) ?: 0xFF71717A.toInt()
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

// Android's list swipe, like Gmail: the row rounds into a card and follows the finger, and a pill
// in the action's color stretches into the space it leaves, its icon centered. Left runs the first action, right the second. Past the threshold
// (or flung) the row flies off and the action runs; short of it, the row springs back. An action
// with a menu springs back and opens its menu instead, like Gmail's snooze.
private class SwipeActionsHostView(context: Context) : NitroViewGroup(context) {
  private val density = resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val minFlingVelocity = ViewConfiguration.get(context).scaledMinimumFlingVelocity

  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val glyphPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    textAlign = Paint.Align.CENTER
    typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
  }
  private val icons = HashMap<String, Drawable?>()

  private var resolvedActions: Array<SwipeAction> = emptyArray()
  private var actionsLoaded = false
  var hasActions: Boolean = false
  var compact: Boolean = false
  var actionsBackgroundColor: Int? = null
  var labelTextColor: Int = 0xFF71717A.toInt()
  var actionProvider: Callback<() -> Array<SwipeAction>>? = null
    set(value) {
      field = value
      actionsLoaded = false
    }
  var onAction: Callback<(id: String) -> Unit>? = null

  /** The children's horizontal shift: negative reveals the right edge (first action). */
  private var offsetPx = 0f
  private var armed = false
  private var dragging = false
  private var downX = 0f
  private var downY = 0f
  private var velocityTracker: VelocityTracker? = null
  private var springAnim: SpringAnimation? = null
  private var flyAnim: ValueAnimator? = null
  private var iconScale = 1f
  private val pillPath = Path()
  private val pillRect = RectF()
  private var cornerPx = 0f
  private val rowOutline = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      outline.setRoundRect(0, 0, view.width, view.height, cornerPx)
    }
  }
  private var iconAnim: ValueAnimator? = null

  private val thresholdPx get() = max(96f * density, width * 0.4f)
  // A lazy provider only swipes while the row says it has actions: a row that cannot swipe keeps
  // its provider mounted, and asking it on every drag would call into JavaScript for nothing.
  private val swipeEnabled get() =
    if (actionProvider != null) hasActions else hasActions || resolvedActions.isNotEmpty()

  fun setStaticActions(next: Array<SwipeAction>) {
    resolvedActions = next
    actionsLoaded = true
    if (next.isEmpty() && actionProvider == null) resetSnap()
  }

  // A new swipe asks again so time-based entries (snooze times) are current; its drag reuses them.
  private fun refreshLazyActions() {
    if (actionProvider != null && offsetPx == 0f && !dragging) actionsLoaded = false
  }

  private fun ensureActionsLoaded() {
    if (actionsLoaded && resolvedActions.isNotEmpty()) return
    val provider = actionProvider ?: return
    val provided = runCatching { provider.callSync() }.getOrNull() ?: return
    resolvedActions = provided
    actionsLoaded = true
  }

  /** The action a swipe in this direction runs: left the first, right the second. */
  private fun actionFor(offset: Float): SwipeAction? =
    if (offset < 0f) resolvedActions.getOrNull(0) else if (offset > 0f) resolvedActions.getOrNull(1) else null

  fun resetSnap() {
    gone = false
    // The rows below keep sliding: this view may be reused for another row as the list updates.
    gapClose = null
    springAnim?.cancel()
    springAnim = null
    flyAnim?.cancel()
    flyAnim = null
    armed = false
    dragging = false
    actionsLoaded = actionProvider == null
    setOffset(0f)
  }

  fun closeAnimated() {
    armed = false
    flyAnim?.cancel()
    // A row that went away and comes back (its action failed) reopens its place first.
    gone = false
    gapClose?.release(restore = true)
    gapClose = null
    animateOffsetTo(0f)
  }

  private var gapClose: GapClose? = null
  /** The row went off the edge; its pill stays hidden while the list takes it away. */
  private var gone = false

  /**
   * The rows below a swiped-away row slide up at once, like Gmail, rather than after the list's
   * update round-trips. Each row is drawn where it is on its way to, whatever the list lays it out
   * at: when the update moves it up, its translation takes the move back in the same frame, so the
   * slide carries on without a jump however soon or late the update lands.
   */
  private inner class GapClose(private val list: ViewGroup, cell: View) : ViewTreeObserver.OnGlobalLayoutListener {
    private val rows = ArrayList<Pair<View, Int>>()
    private val height = cell.height.toFloat()
    private var progress = 0f
    private var slide: ValueAnimator? = null
    /** The list's update moved the rows; rows it left where they were (a shelf pinned below) are its call. */
    private var landed = false
    private val giveUp = Runnable { if (!landed && gapClose === this) closeAnimated() else release(restore = false) }

    init {
      for (i in 0 until list.childCount) {
        val row = list.getChildAt(i)
        if (row !== cell && row.top >= cell.bottom) rows += row to row.top
      }
      slide = animateProgress(1f) { if (landed) release(restore = false) }
      list.viewTreeObserver.addOnGlobalLayoutListener(this)
      // An action that never removes the row (the list kept it) shows it again.
      list.postDelayed(giveUp, GAP_GIVE_UP_MS)
    }

    private fun animateProgress(to: Float, onEnd: () -> Unit): ValueAnimator =
      ValueAnimator.ofFloat(progress, to).apply {
        duration = GAP_CLOSE_MS
        interpolator = STANDARD_EASING
        addUpdateListener {
          progress = it.animatedValue as Float
          place()
        }
        addListener(object : AnimatorListenerAdapter() {
          var cancelled = false
          override fun onAnimationCancel(animation: Animator) { cancelled = true }
          override fun onAnimationEnd(animation: Animator) { if (!cancelled) onEnd() }
        })
        start()
      }

    private fun place() {
      rows.removeAll { (row, _) ->
        // The list reuses the view for another row, and nothing else clears its translation.
        val left = row.parent !== list
        if (left) row.translationY = 0f
        left
      }
      if (!landed && rows.any { (row, top) -> row.top != top }) {
        landed = true
        list.removeCallbacks(giveUp)
        rows.removeAll { (row, top) ->
          val unmoved = row.top == top
          if (unmoved) row.translationY = 0f
          unmoved
        }
      }
      for ((row, top) in rows) row.translationY = top - height * progress - row.top
    }

    override fun onGlobalLayout() {
      place()
      if (progress >= 1f && landed) release(restore = false)
    }

    fun release(restore: Boolean) {
      list.removeCallbacks(giveUp)
      if (list.viewTreeObserver.isAlive) list.viewTreeObserver.removeOnGlobalLayoutListener(this)
      slide?.cancel()
      slide = null
      if (gapClose === this) gapClose = null
      if (restore) {
        // Back to where the list has the rows by now: it may have scrolled since the swipe.
        val offsets = rows.map { (row, _) -> row to row.translationY }
        ValueAnimator.ofFloat(1f, 0f).apply {
          duration = GAP_CLOSE_MS
          interpolator = STANDARD_EASING
          addUpdateListener { anim ->
            val remaining = anim.animatedValue as Float
            for ((row, offset) in offsets) row.translationY = offset * remaining
          }
          start()
        }
      } else {
        for ((row, _) in rows) row.translationY = 0f
      }
      rows.clear()
    }
  }

  private fun closeGap() {
    var cell: View = this
    var list = parent as? ViewGroup
    while (list != null && !list.javaClass.name.endsWith("RecyclerView")) {
      cell = list
      list = list.parent as? ViewGroup
    }
    if (list == null) return
    gapClose?.release(restore = false)
    gapClose = GapClose(list, cell)
  }

  private fun setOffset(next: Float) {
    if (offsetPx == next) return
    offsetPx = next
    // The row lifts into a card as it leaves its place, and settles flat again on its way back.
    val corner = min(abs(next) * 0.5f, CARD_CORNER_DP * density)
    val cornersChanged = corner != cornerPx
    cornerPx = corner
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      child.translationX = next
      if (corner > 0f && child.outlineProvider !== rowOutline) {
        child.outlineProvider = rowOutline
        child.clipToOutline = true
      } else if (corner == 0f && child.outlineProvider === rowOutline) {
        child.clipToOutline = false
        child.outlineProvider = ViewOutlineProvider.BACKGROUND
      }
      if (cornersChanged && corner > 0f) child.invalidateOutline()
    }
    invalidate()
  }

  private fun animateOffsetTo(target: Float) {
    springAnim?.cancel()
    if (abs(offsetPx - target) < 0.5f) {
      setOffset(target)
      return
    }
    val anim = SpringAnimation(FloatValueHolder(offsetPx)).apply {
      spring = SpringForce(target).apply {
        stiffness = SpringForce.STIFFNESS_MEDIUM
        dampingRatio = SpringForce.DAMPING_RATIO_NO_BOUNCY
      }
      addUpdateListener { _, value, _ -> setOffset(value) }
    }
    springAnim = anim
    anim.start()
  }

  // Off the edge it came from, keeping the finger's speed, then the action runs.
  private fun flyOff(direction: Float, velocity: Float, onEnd: () -> Unit) {
    springAnim?.cancel()
    val target = direction * width
    val distance = abs(target - offsetPx)
    val speed = max(abs(velocity), 2400f * density)
    val anim = ValueAnimator.ofFloat(offsetPx, target).apply {
      duration = (distance / speed * 1000f).toLong().coerceIn(120L, 260L)
      interpolator = DecelerateInterpolator()
      addUpdateListener { setOffset(it.animatedValue as Float) }
      addListener(object : AnimatorListenerAdapter() {
        var cancelled = false
        override fun onAnimationCancel(animation: Animator) { cancelled = true }
        override fun onAnimationEnd(animation: Animator) { if (!cancelled) onEnd() }
      })
    }
    flyAnim = anim
    anim.start()
  }

  private fun setArmed(next: Boolean) {
    if (armed == next) return
    armed = next
    performHapticFeedback(
      when {
        Build.VERSION.SDK_INT < 34 -> HapticFeedbackConstants.CLOCK_TICK
        next -> HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE
        else -> HapticFeedbackConstants.GESTURE_THRESHOLD_DEACTIVATE
      },
    )
    iconAnim?.cancel()
    // Like Gmail's icon morph: armed, it settles smaller with a little give.
    iconAnim = ValueAnimator.ofFloat(iconScale, if (next) 0.8f else 1f).apply {
      duration = 220L
      interpolator = OvershootInterpolator(3f)
      addUpdateListener {
        iconScale = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    gapClose = null
    springAnim?.cancel()
    flyAnim?.cancel()
    // A row scrolled away mid-swipe can come back without a new resetKey.
    if (!gone) setOffset(0f)
    iconAnim?.cancel()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val action = actionFor(offsetPx)
    if (action != null && abs(offsetPx) > 0.5f && !gone) drawBackdrop(canvas, action)
    super.dispatchDraw(canvas)
  }

  private fun drawBackdrop(canvas: Canvas, action: SwipeAction) {
    val gap = PILL_GAP_DP * density
    val edge = PILL_EDGE_DP * density
    val inset = PILL_INSET_DP * density
    val reveal = abs(offsetPx) - gap - edge
    if (reveal <= 0f) return
    val fromRight = offsetPx < 0f
    if (fromRight) {
      pillRect.set(width - edge - reveal, inset, width - edge, height - inset)
    } else {
      pillRect.set(edge, inset, edge + reveal, height - inset)
    }
    val radius = pillRect.height() / 2f
    pillPath.reset()
    pillPath.addRoundRect(pillRect, radius, radius, Path.Direction.CW)
    bgPaint.color = parseCssColor(action.fill) ?: 0xFF3F3F46.toInt()
    canvas.drawPath(pillPath, bgPaint)

    val iconColor = parseCssColor(action.iconColor) ?: Color.WHITE
    val glyph = (if (compact) 20f else 24f) * density * iconScale
    val cx = pillRect.centerX()
    val cy = pillRect.centerY()
    canvas.save()
    canvas.clipPath(pillPath)
    val icon = pierreIcon(action.systemImage)
    if (icon != null) {
      // Pierre drawables keep a 3-unit margin around their 24 grid (see T3Menu.iconParams).
      val half = (glyph + 2 * glyph * 3f / 24f) / 2f
      icon.setBounds((cx - half).toInt(), (cy - half).toInt(), (cx + half).toInt(), (cy + half).toInt())
      icon.setTint(iconColor)
      icon.draw(canvas)
    } else if (action.title.isNotEmpty()) {
      glyphPaint.color = iconColor
      glyphPaint.textSize = 15f * density * iconScale
      canvas.drawText(action.title.take(1).uppercase(), cx, cy - (glyphPaint.descent() + glyphPaint.ascent()) / 2f, glyphPaint)
    }
    canvas.restore()
  }

  private fun canSwipe(dx: Float): Boolean {
    ensureActionsLoaded()
    return actionFor(dx) != null
  }

  override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        refreshLazyActions()
        downX = event.x
        downY = event.y
        dragging = false
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        val dy = event.y - downY
        if (abs(dx) > touchSlop && abs(dx) > abs(dy) * 1.15f && canSwipe(dx)) {
          startDrag()
          return true
        }
      }
    }
    return false
  }

  private fun startDrag() {
    springAnim?.cancel()
    flyAnim?.cancel()
    dragging = true
    // The drag starts from the finger, not from where it crossed the slop.
    downX -= offsetPx
    parent?.requestDisallowInterceptTouchEvent(true)
    // The row's press ripple ends with the cancel this drag sends it; skip its fade like a list does.
    post { for (i in 0 until childCount) getChildAt(i).jumpDrawablesToCurrentState() }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    if (velocityTracker == null) velocityTracker = VelocityTracker.obtain()
    velocityTracker?.addMovement(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        refreshLazyActions()
        downX = event.x
        downY = event.y
        dragging = false
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        if (!dragging && abs(dx) > touchSlop && abs(dx) > abs(event.y - downY) && canSwipe(dx)) startDrag()
        if (dragging) {
          // A side with no action resists instead of revealing nothing.
          val next = if (actionFor(dx) == null) dx * 0.15f else dx
          setOffset(next.coerceIn(-width.toFloat(), width.toFloat()))
          setArmed(actionFor(offsetPx) != null && abs(offsetPx) >= thresholdPx)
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
        if (!dragging) return false
        dragging = false
        val action = actionFor(offsetPx)
        val direction = if (offsetPx < 0f) -1f else 1f
        val flung = abs(vx) > minFlingVelocity * 4 && vx * direction > 0f && abs(offsetPx) > thresholdPx * 0.35f
        val commit = event.actionMasked == MotionEvent.ACTION_UP && action != null && (armed || flung)
        setArmed(false)
        if (!commit || action == null) {
          animateOffsetTo(0f)
        } else {
          run(action, direction, vx)
        }
        return true
      }
    }
    return dragging
  }

  private fun run(action: SwipeAction, direction: Float, velocity: Float) {
    if (action.menu.isNotEmpty()) {
      animateOffsetTo(0f)
      showMenu(action, if (direction < 0f) Gravity.END else Gravity.START)
    } else if (action.fullSwipe == "dismiss") {
      flyOff(direction, velocity) {
        gone = true
        invalidate()
        closeGap()
        onAction?.callAndForget(action.id)
      }
    } else {
      animateOffsetTo(0f)
      onAction?.callAndForget(action.id)
    }
  }

  private fun showMenu(action: SwipeAction, gravity: Int) {
    T3Menu.show(
      this,
      contextMenuSections(action.menu.toList()),
      title = action.menuTitle,
      gravity = gravity,
    ) { id -> onAction?.callAndForget(id) }
  }

  // Swiping is the shortcut; TalkBack reaches the same actions from the row's action list. It reads
  // that list from the view it focuses, the tappable row inside this one, not from this view.
  private val rowAccessibility = object : AccessibilityDelegateCompat() {
    override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfoCompat) {
      super.onInitializeAccessibilityNodeInfo(host, info)
      if (!swipeEnabled) return
      refreshLazyActions()
      ensureActionsLoaded()
      for ((id, action) in accessibilityActionIds.zip(resolvedActions)) {
        info.addAction(AccessibilityActionCompat(id, action.accessibilityLabel.ifEmpty { action.title }))
      }
    }

    override fun performAccessibilityAction(host: View, id: Int, args: Bundle?): Boolean {
      val action = resolvedActions.getOrNull(accessibilityActionIds.indexOf(id))
      if (action == null || !swipeEnabled) return super.performAccessibilityAction(host, id, args)
      if (action.menu.isNotEmpty()) showMenu(action, Gravity.END) else onAction?.callAndForget(action.id)
      return true
    }
  }

  private fun attachRowAccessibility() {
    fun tappable(view: View): View? {
      if (view.isClickable) return view
      if (view !is ViewGroup) return null
      return (0 until view.childCount).firstNotNullOfOrNull { tappable(view.getChildAt(it)) }
    }
    val row = (0 until childCount).firstNotNullOfOrNull { tappable(getChildAt(it)) } ?: return
    if (ViewCompat.getAccessibilityDelegate(row) !== rowAccessibility) {
      ViewCompat.setAccessibilityDelegate(row, rowAccessibility)
    }
  }

  // Both run only while an accessibility service is on, before it reads the row: when it walks the
  // tree, and when the row reports an event such as a finger exploring it.
  override fun addChildrenForAccessibility(outChildren: ArrayList<View>) {
    attachRowAccessibility()
    super.addChildrenForAccessibility(outChildren)
  }

  override fun onRequestSendAccessibilityEvent(child: View, event: AccessibilityEvent): Boolean {
    attachRowAccessibility()
    return super.onRequestSendAccessibilityEvent(child, event)
  }

  private companion object {
    // Custom actions need resource ids; one for each swipe direction.
    val accessibilityActionIds = listOf(
      androidx.core.R.id.accessibility_custom_action_0,
      androidx.core.R.id.accessibility_custom_action_1,
    )
    const val CARD_CORNER_DP = 16f
    const val PILL_GAP_DP = 6f
    const val PILL_EDGE_DP = 4f
    const val PILL_INSET_DP = 4f
    const val GAP_CLOSE_MS = 300L
    const val GAP_GIVE_UP_MS = 4000L
    // Material's standard curve: it eases in, so the rows don't leap on the first frame.
    val STANDARD_EASING = PathInterpolator(0.2f, 0f, 0f, 1f)
  }

  private fun pierreIcon(systemImage: String): Drawable? {
    val name = T3Menu.menuIcon(systemImage) ?: return null
    return icons.getOrPut(name) {
      val id = resources.getIdentifier(name, "drawable", context.packageName)
      if (id == 0) null else resources.getDrawable(id, context.theme)?.mutate()
    }
  }
}

private val CSS_RGB_REGEX = Regex("^rgba?\\(([^)]+)\\)$", RegexOption.IGNORE_CASE)

internal fun parseCssColor(raw: String?): Int? {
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
        val inner = CSS_RGB_REGEX.matchEntire(text)?.groupValues?.get(1)?.split(",") ?: return null
        if (inner.size != 3 && inner.size != 4) return null
        val r = inner[0].trim().toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        val g = inner[1].trim().toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        val b = inner[2].trim().toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        val a = if (inner.size == 4) {
          inner[3].trim().toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
        } else {
          1.0
        }
        Color.argb(
          (a.coerceIn(0.0, 1.0) * 255.0).roundToInt(),
          r.roundToInt().coerceIn(0, 255),
          g.roundToInt().coerceIn(0, 255),
          b.roundToInt().coerceIn(0, 255),
        )
      }
      else -> Color.parseColor(text)
    }
  } catch (_: IllegalArgumentException) {
    null
  }
}
