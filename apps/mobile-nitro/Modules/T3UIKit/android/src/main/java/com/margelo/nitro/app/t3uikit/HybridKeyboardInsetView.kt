package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.PopupMenu
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.EndAnchoredList
import com.margelo.nitro.renderer.HybridListView
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.max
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

  override fun setPromptRows(indices: DoubleArray, titles: Array<String>, previous: String, next: String, onSelect: Callback<(index: Double) -> Unit>?) {
    host.setPromptRows(indices, titles, previous, next, onSelect)
  }

  override var contentRise: Double
    get() = host.contentRise.toDouble()
    set(value) {
      host.contentRise = value.toFloat()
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

private class KeyboardInsetHostView(context: Context) : NitroViewGroup(context) {
  private val density = context.resources.displayMetrics.density
  private val scrollToEndSizePx = (40 * density).roundToInt()
  private val scrollToEndThresholdPx = (320 * density).roundToInt()
  private val scrollToEndMarginPx = (16 * density).roundToInt()
  private val scrollToEndButton = makeScrollToEndButton(context)
  private val previousPrompt = makeScrollToEndButton(context).apply { rotation = 180f }
  private val nextPrompt = makeScrollToEndButton(context)
  private var promptRows = DoubleArray(0)
  private var timeline: RecyclerView? = null
  private fun isControl(child: View?) = child === scrollToEndButton || child === previousPrompt || child === nextPrompt

  fun setPromptRows(indices: DoubleArray, titles: Array<String>, previous: String, next: String, onSelect: Callback<(index: Double) -> Unit>?) {
    promptRows = indices
    previousPrompt.contentDescription = previous
    nextPrompt.contentDescription = next
    for (button in listOf(previousPrompt, nextPrompt)) {
      button.visibility = View.GONE
      button.setOnClickListener {
        val index = button.tag as? Int ?: return@setOnClickListener
        onSelect?.callAndForget(index.toDouble())
      }
      button.setOnLongClickListener {
        PopupMenu(context, button).apply {
          titles.forEachIndexed { index, title -> menu.add(0, index, index, title) }
          setOnMenuItemClickListener { item ->
            onSelect?.callAndForget(item.itemId.toDouble())
            true
          }
          show()
        }
        true
      }
    }
    post { updatePromptTargets() }
  }

  private fun updatePromptTargets() {
    if (promptRows.isEmpty()) return
    val list = timeline ?: return
    val layout = list.layoutManager as? LinearLayoutManager ?: return
    val row = layout.findFirstVisibleItemPosition()
    val top = (layout.findViewByPosition(row)?.top ?: return) - list.paddingTop
    val previous = promptRows.indexOfLast { it < row || (it.toInt() == row && top < -4 * density) }
    val next = if (list.canScrollVertically(1)) promptRows.indexOfFirst { it > row || (it.toInt() == row && top > 4 * density) } else -1
    fun update(button: ImageButton, index: Int) {
      button.tag = index
      button.visibility = if (previous < 0 && next < 0) View.GONE else View.VISIBLE
      button.isEnabled = index >= 0
      button.alpha = if (index >= 0) 1f else 0.35f
    }
    update(previousPrompt, previous)
    update(nextPrompt, next)
  }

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

  init {
    addView(previousPrompt)
    addView(nextPrompt)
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
    if (isControl(child) || child is HybridListView.ListViewShell) return false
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
      if (isControl(child)) continue
      if (child is HybridListView.ListViewShell) {
        timeline = child.getChildAt(0) as? RecyclerView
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
          updatePromptTargets()
          setScrollToEndVisible(anchorsToEnd && distPx > scrollToEndThresholdPx)
        }
      }
    }
  }

  private fun computeComposerOverlayHeightPx(): Int {
    var maxOverlay = 0
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (isControl(child) || child.visibility == View.GONE) continue
      // The first child is typically the scrolling List; subsequent absolute children are overlays (composer).
      if (child is HybridListView.ListViewShell) continue
      val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
      if (childHeight > 0 && height > 0 && childHeight < height - (48 * density).roundToInt()) {
        maxOverlay = max(maxOverlay, childHeight)
      }
    }
    return maxOverlay
  }

  private fun applyInsetsToChildren() {
    syncBoundList()
    val overlayHeight = computeComposerOverlayHeightPx()
    imeBottomPx = keyboardLiftPx()
    val translation = -imeBottomPx.toFloat()

    var coveredPx = 0
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (isRiding(child)) {
        child.translationY = translation
        coveredPx = max(coveredPx, height - child.top + imeBottomPx)
      }
    }
    // Content placed part-way down keeps that place in the space the composer and keyboard leave.
    val rise = -coveredPx * contentRise
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (isControl(child) || child is HybridListView.ListViewShell) continue
      val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
      if (height > 0 && childHeight >= height - (48 * density).roundToInt()) {
        child.translationY = rise
      }
    }

    // Pad the scrolling list's bottom by composer overlay height + active IME height so messages stay visible.
    val extraListBottom = overlayHeight + imeBottomPx
    boundList?.setExtraBottomPaddingPx(extraListBottom)

    positionScrollToEndButton(overlayHeight)
  }

  private fun positionScrollToEndButton(overlayHeight: Int) {
    if (width <= 0 || height <= 0) return
    val left = width - scrollToEndSizePx - scrollToEndMarginPx
    val bottomClearance = overlayHeight + imeBottomPx + (12 * density).roundToInt()
    val top = (height - bottomClearance - scrollToEndSizePx).coerceAtLeast(0)
    scrollToEndButton.measure(
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
    )
    val center = (width - scrollToEndSizePx) / 2
    scrollToEndButton.layout(center, top, center + scrollToEndSizePx, top + scrollToEndSizePx)
    previousPrompt.layout(left, top - scrollToEndSizePx, left + scrollToEndSizePx, top)
    nextPrompt.layout(left, top, left + scrollToEndSizePx, top + scrollToEndSizePx)
    updatePromptTargets()
    if (indexOfChild(scrollToEndButton) != childCount - 1) {
      previousPrompt.bringToFront()
      nextPrompt.bringToFront()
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
    if (!isControl(child)) {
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
      if (isControl(child)) {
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
      if (isControl(child)) continue
      val childState = child.tag as? ViewState ?: continue
      val x = (childState.layoutFrame.x * childState.density).roundToInt()
      val y = (childState.layoutFrame.y * childState.density).roundToInt()
      child.layout(x, y, x + child.measuredWidth, y + child.measuredHeight)
    }
    applyInsetsToChildren()
  }
}
