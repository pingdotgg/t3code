package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.EndAnchoredList
import com.margelo.nitro.renderer.HybridListView
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

class HybridKeyboardInsetView
private constructor(
  private val host: KeyboardInsetHostView,
  override val nativeState: ViewState,
) : HybridKeyboardInsetViewSpec(), NativeView, ViewOperations by nativeState {
  override var anchorsToEnd: Boolean
    get() = host.anchorsToEnd
    set(value) {
      host.anchorsToEnd = value
    }

  override var contentRise: Double
    get() = host.contentRise.toDouble()
    set(value) {
      host.contentRise = value.toFloat()
    }

  override var fitAllowance: Double
    get() = host.fitAllowance.toDouble()
    set(value) {
      host.fitAllowance = value.toFloat()
    }

  override fun setOnContentFitChange(listener: Callback<(fits: Boolean) -> Unit>?) {
    host.onContentFitChange = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridKeyboardInsetViewSpec.Companion {
    override fun constructor(): HybridKeyboardInsetView {
      val host = KeyboardInsetHostView(AndroidHost.context)
      return HybridKeyboardInsetView(host, ViewState(host))
    }
  }
}

internal class KeyboardInsetHostView(context: Context) : NitroViewGroup(context) {
  private val density = context.resources.displayMetrics.density
  private val scrollToEndSizePx = (40 * density).roundToInt()
  private val scrollToEndThresholdPx = (320 * density).roundToInt()
  private val scrollToEndMarginPx = (16 * density).roundToInt()
  private val releaseDragPx = 16 * density
  private val scrollToEndButton = makeScrollToEndButton(context)
  private var scrollToEndShown = false

  private var imeWindowPx = 0
  private var navWindowPx = 0
  // How far the riding children currently lift for the keyboard.
  private var imeBottomPx = 0
  private var boundList: EndAnchoredList? = null

  var anchorsToEnd: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      boundList?.anchorsToEnd = value
      if (!value) setScrollToEndVisible(false)
      applyInsetsToChildren()
    }

  var contentRise: Float = 0f
    set(value) {
      if (field == value) return
      field = value
      applyInsetsToChildren()
    }

  // Applied in the layout that follows, with the taller last child it accounts for; against the
  // layout before it the allowance would make hidden content fit for a frame.
  var fitAllowance: Float = 0f
    set(value) {
      if (field == value) return
      field = value
      requestLayout()
    }

  var onContentFitChange: Callback<(fits: Boolean) -> Unit>? = null
  private var contentFits = true

  init {
    addView(scrollToEndButton)
    scrollToEndButton.setOnClickListener {
      boundList?.scrollToEnd(animated = true)
    }

    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      updateIme(insets)
      insets
    }

    ViewCompat.setWindowInsetsAnimationCallback(
      this,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          updateIme(insets)
          return insets
        }
      },
    )
  }

  private fun makeScrollToEndButton(context: Context): ImageButton {
    val isDark =
      (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val bg = GradientDrawable().apply {
      shape = GradientDrawable.OVAL
      setColor(if (isDark) 0xFF1F1F23.toInt() else 0xFFFFFFFF.toInt())
      setStroke((1 * density).roundToInt().coerceAtLeast(1), if (isDark) 0xFF3F3F46.toInt() else 0xFFE4E4E7.toInt())
    }
    return ImageButton(context).apply {
      background = bg
      scaleType = ImageView.ScaleType.CENTER_INSIDE
      elevation = 6f * density
      alpha = 0f
      visibility = View.GONE
      contentDescription = "Scroll to bottom"
      val iconRes = context.resources.getIdentifier("ic_t3_arrow_down", "drawable", context.packageName)
      if (iconRes != 0) {
        val drawable = context.resources.getDrawable(iconRes, context.theme)?.mutate()
        drawable?.setTint(if (isDark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt())
        setImageDrawable(drawable)
      }
    }
  }

  private fun setScrollToEndVisible(show: Boolean) {
    if (scrollToEndShown == show) return
    scrollToEndShown = show
    scrollToEndButton.animate().cancel()
    if (show) {
      scrollToEndButton.visibility = View.VISIBLE
      scrollToEndButton.animate().alpha(1f).setDuration(150).start()
    } else {
      scrollToEndButton.animate().alpha(0f).setDuration(120).withEndAction {
        if (!scrollToEndShown) scrollToEndButton.visibility = View.GONE
      }.start()
    }
  }

  private fun updateIme(insets: WindowInsetsCompat) {
    val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
    if (imeWindowPx == ime && navWindowPx == nav) return
    imeWindowPx = ime
    navWindowPx = nav
    applyInsetsToChildren()
  }

  private fun isRiding(child: View): Boolean {
    if (child === scrollToEndButton || child is HybridListView.ListViewShell) return false
    val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
    return height > 0 && childHeight > 0 && childHeight < height - (48 * density).roundToInt()
  }

  // The riding children lift together just far enough to keep the lowest 8 dp above the keyboard.
  // Resting at the navigation inset plus 8 dp that is the keyboard's overlap past the navigation
  // bar; a composer resting lower, beside an expanded split's sidebar tab bar, travels further.
  private fun keyboardLiftPx(): Int {
    if (imeWindowPx <= navWindowPx) return 0
    var lowestGap = -1
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (!isRiding(child)) continue
      val gap = height - child.bottom
      if (lowestGap < 0 || gap < lowestGap) lowestGap = gap
    }
    if (lowestGap < 0) return imeWindowPx - navWindowPx
    val location = IntArray(2)
    getLocationInWindow(location)
    val belowView = (rootView.height - location[1] - height).coerceAtLeast(0)
    return (imeWindowPx - belowView - lowestGap + (8 * density).roundToInt()).coerceAtLeast(0)
  }

  private fun findEndAnchoredList(root: ViewGroup): EndAnchoredList? {
    for (i in 0 until root.childCount) {
      val child = root.getChildAt(i)
      if (child === scrollToEndButton) continue
      if (child is HybridListView.ListViewShell) {
        return child.endAnchoredList
      }
      if (child is ViewGroup) {
        val found = findEndAnchoredList(child)
        if (found != null) return found
      }
    }
    return null
  }

  private fun syncBoundList() {
    val found = findEndAnchoredList(this)
    if (found !== boundList) {
      boundList?.setOnScrollDistanceFromEndChanged(null)
      boundList = found
      if (found != null) {
        found.anchorsToEnd = anchorsToEnd
        found.setOnScrollDistanceFromEndChanged { distPx ->
          setScrollToEndVisible(anchorsToEnd && distPx > scrollToEndThresholdPx)
        }
      }
    }
  }

  /** A page that only scrolls, unlike a chat or a screen whose composer rides on the keyboard. */
  private val isPage: Boolean
    get() = !anchorsToEnd && (0 until childCount).none { isRiding(getChildAt(it)) }

  fun releaseKeyboard() {
    val focus = rootView.findFocus()?.takeIf { it.onCheckIsTextEditor() } ?: return
    focus.clearFocus()
    ContextCompat.getSystemService(context, InputMethodManager::class.java)
      ?.hideSoftInputFromWindow(windowToken, 0)
  }

  private var touchX = 0f
  private var touchY = 0f
  private var mayRelease = false

  // Watched here rather than intercepted, so rows, the list and a sheet still get every touch.
  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        touchX = event.x
        touchY = event.y
        mayRelease = imeWindowPx > navWindowPx && isPage && !scrollsText(touchX, touchY)
      }
      MotionEvent.ACTION_MOVE -> {
        val dragged = abs(event.y - touchY)
        if (mayRelease && dragged > releaseDragPx && dragged > abs(event.x - touchX)) {
          mayRelease = false
          releaseKeyboard()
        }
      }
      MotionEvent.ACTION_UP -> {
        val slop = ViewConfiguration.get(context).scaledTouchSlop
        if (mayRelease && hypot(event.x - touchX, event.y - touchY) <= slop && isEmptyAt(touchX, touchY)) {
          releaseKeyboard()
        }
        mayRelease = false
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> mayRelease = false
    }
    return super.dispatchTouchEvent(event)
  }

  private fun scrollsText(x: Float, y: Float): Boolean =
    viewsAt(x, y).any { it is EditText && (it.canScrollVertically(1) || it.canScrollVertically(-1)) }

  private fun isEmptyAt(x: Float, y: Float): Boolean =
    viewsAt(x, y).none { it.isClickable || it is EditText }

  /** The views under a point, outermost first. */
  private fun viewsAt(x: Float, y: Float): List<View> {
    val found = ArrayList<View>()
    var group: ViewGroup? = this
    var localX = x
    var localY = y
    while (group != null) {
      val parent = group
      group = null
      for (index in parent.childCount - 1 downTo 0) {
        val child = parent.getChildAt(index)
        val childX = localX + parent.scrollX - child.x
        val childY = localY + parent.scrollY - child.y
        if (child.visibility != View.VISIBLE || childX < 0 || childY < 0 || childX >= child.width || childY >= child.height) {
          continue
        }
        found += child
        localX = childX
        localY = childY
        group = child as? ViewGroup
        break
      }
    }
    return found
  }

  private fun applyInsetsToChildren() {
    syncBoundList()
    imeBottomPx = keyboardLiftPx()
    val translation = -imeBottomPx.toFloat()

    var coveredPx = 0
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (isRiding(child)) {
        child.translationY = translation
        // A child floating nearer the top rides the keyboard too, but covers none of the list's end.
        if (height - child.bottom < child.top) {
          coveredPx = max(coveredPx, height - child.top + imeBottomPx)
        }
      }
    }
    // Content placed part-way down keeps that place in the space the composer and keyboard leave.
    val rise = coveredPx * contentRise
    // What stands in for hidden content makes the composer taller; that must not keep it hidden.
    val fitCoveredPx = max(0, coveredPx - (fitAllowance * density).roundToInt())
    var fits = true
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (!isRaised(child)) continue
      val group = if (contentRise > 0f) contentGroup(child) else null
      // Content stops at the top of its own box; rising further would carry it under the bar.
      val limit = group?.getChildAt(0)?.height?.toFloat() ?: Float.MAX_VALUE
      child.translationY = -min(rise, limit)
      if (group == null) continue
      val trailing = group.getChildAt(group.childCount - 1)
      val bottom = child.top + trailing.top - min(fitCoveredPx * contentRise, limit)
      // Stopped at the top and still reaching under the composer, the content has no room: it is
      // hidden before it can overlap, and the screen hears so it can offer the same controls elsewhere.
      val childFits = bottom <= height - fitCoveredPx
      if (!childFits) fits = false
      val visibility = if (childFits) View.VISIBLE else View.INVISIBLE
      for (index in 1 until group.childCount - 1) {
        val part = group.getChildAt(index)
        if (part.visibility != visibility) part.visibility = visibility
      }
    }
    if (fits != contentFits) {
      contentFits = fits
      onContentFitChange?.callAndForget(fits)
    }

    // The list runs under the composer to the bottom edge, so its padding starts at the composer's
    // top edge. The composer's height alone leaves out the navigation inset it rests above.
    val listBottom = max(coveredPx, imeBottomPx)
    boundList?.setExtraBottomPaddingPx(listBottom)

    positionScrollToEndButton(listBottom)
  }

  /** A full-height child, which content placed part-way down it rises in. */
  private fun isRaised(child: View): Boolean {
    if (child === scrollToEndButton || child is HybridListView.ListViewShell) return false
    val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
    return height > 0 && childHeight >= height - (48 * density).roundToInt()
  }

  /** A raised child, laid out, holding content between a leading and a trailing spacer. */
  private fun contentGroup(child: View): ViewGroup? {
    val group = child as? ViewGroup ?: return null
    if (group.childCount < 3 || group.getChildAt(group.childCount - 1).bottom <= 0) return null
    return group
  }

  private fun positionScrollToEndButton(listBottom: Int) {
    if (width <= 0 || height <= 0) return
    val left = width - scrollToEndSizePx - scrollToEndMarginPx
    val bottomClearance = listBottom + (12 * density).roundToInt()
    val top = (height - bottomClearance - scrollToEndSizePx).coerceAtLeast(0)
    scrollToEndButton.measure(
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
    )
    scrollToEndButton.layout(left, top, left + scrollToEndSizePx, top + scrollToEndSizePx)
    if (indexOfChild(scrollToEndButton) != childCount - 1) {
      scrollToEndButton.bringToFront()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    ViewCompat.requestApplyInsets(this)
    post { applyInsetsToChildren() }
  }

  override fun onViewAdded(child: View?) {
    super.onViewAdded(child)
    if (child !== scrollToEndButton) {
      post { applyInsetsToChildren() }
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val state = tag as? ViewState
    val desiredWidth = state?.layoutFrame?.width ?: 0.0
    val desiredHeight = state?.layoutFrame?.height ?: 0.0
    val w =
      if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.UNSPECIFIED)
        (desiredWidth * density).roundToInt()
      else MeasureSpec.getSize(widthMeasureSpec)
    val h =
      if (MeasureSpec.getMode(heightMeasureSpec) == MeasureSpec.UNSPECIFIED)
        (desiredHeight * density).roundToInt()
      else MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(w, h)
    for (index in 0 until childCount) {
      val child = getChildAt(index)
      if (child === scrollToEndButton) {
        child.measure(
          MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
          MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
        )
        continue
      }
      val childState = child.tag as? ViewState ?: continue
      val pixelWidth = (childState.layoutFrame.width * childState.density).roundToInt().coerceAtLeast(0)
      val pixelHeight = (childState.layoutFrame.height * childState.density).roundToInt().coerceAtLeast(0)
      child.measure(
        MeasureSpec.makeMeasureSpec(pixelWidth, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(pixelHeight, MeasureSpec.EXACTLY),
      )
    }
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    for (index in 0 until childCount) {
      val child = getChildAt(index)
      if (child === scrollToEndButton) continue
      val childState = child.tag as? ViewState ?: continue
      val x = (childState.layoutFrame.x * childState.density).roundToInt()
      val y = (childState.layoutFrame.y * childState.density).roundToInt()
      child.layout(x, y, x + child.measuredWidth, y + child.measuredHeight)
    }
    applyInsetsToChildren()
  }

  companion object {
    /** The page a view is on, or null on a screen with a composer. */
    fun pageAround(view: View): KeyboardInsetHostView? =
      generateSequence(view.parent) { it.parent }
        .filterIsInstance<KeyboardInsetHostView>()
        .firstOrNull()
        ?.takeIf { it.isPage }
  }
}
