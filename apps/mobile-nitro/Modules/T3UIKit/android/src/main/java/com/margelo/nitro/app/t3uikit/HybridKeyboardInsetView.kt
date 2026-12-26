package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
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

  override fun setPromptRows(indices: DoubleArray, titles: Array<String>, previous: String, next: String, list: String, end: String, onSelect: Callback<(index: Double) -> Unit>?) {
    host.setPromptRows(indices, titles, previous, next, list, end, onSelect)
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
  // Previous message of yours, next, position, scroll to end: one pill that takes the scroll-to-end
  // button's place, and its threshold and fade, once there are messages of yours.
  private val dockButtonPx = (44 * density).roundToInt()
  private val dockCounterPx = (52 * density).roundToInt()
  private val dockWidthPx = 3 * dockButtonPx + dockCounterPx
  private val previousButton = makeDockButton("ic_t3_chevron_down").apply { rotation = 180f }
  private val positionButton = TextView(context).apply {
    gravity = Gravity.CENTER
    textSize = 12f
    fontFeatureSettings = "tnum"
    setTextColor(foregroundColor())
  }
  private val nextButton = makeDockButton("ic_t3_chevron_down")
  private val latestButton = makeDockButton("ic_t3_to_latest")
  private val dock = LinearLayout(context).apply {
    background = surface(GradientDrawable.RECTANGLE).apply { cornerRadius = 22 * density }
    elevation = 6f * density
    visibility = View.GONE
    alpha = 0f
    addView(previousButton, LinearLayout.LayoutParams(dockButtonPx, dockButtonPx))
    addView(nextButton, LinearLayout.LayoutParams(dockButtonPx, dockButtonPx))
    addView(positionButton, LinearLayout.LayoutParams(dockCounterPx, dockButtonPx))
    addView(latestButton, LinearLayout.LayoutParams(dockButtonPx, dockButtonPx))
  }
  private var docked = false
  private var listLabel = ""
  private var promptRows = IntArray(0)
  private var previousPrompt: Int? = null
  private var nextPrompt: Int? = null
  // The message last jumped to, until the list gets there, so a rapid second tap advances from it.
  private var pendingPrompt: Int? = null
  private var timeline: RecyclerView? = null
  private fun isControl(child: View?) = child === scrollToEndButton || child === dock

  fun setPromptRows(indices: DoubleArray, titles: Array<String>, previous: String, next: String, list: String, end: String, onSelect: Callback<(index: Double) -> Unit>?) {
    promptRows = if (onSelect == null) IntArray(0) else IntArray(indices.size) { indices[it].toInt() }
    pendingPrompt = null
    previousButton.contentDescription = previous
    nextButton.contentDescription = next
    latestButton.contentDescription = end
    listLabel = list
    fun select(index: Int) {
      pendingPrompt = index
      onSelect?.callAndForget(index.toDouble())
      updateDock()
    }
    fun showList(anchor: View): Boolean {
      PopupMenu(context, anchor).apply {
        titles.forEachIndexed { index, title -> menu.add(0, index, index, title) }
        setOnMenuItemClickListener { item ->
          select(item.itemId)
          true
        }
        show()
      }
      return true
    }
    previousButton.setOnClickListener { previousPrompt?.let(::select) }
    nextButton.setOnClickListener { nextPrompt?.let(::select) }
    previousButton.setOnLongClickListener(::showList)
    nextButton.setOnLongClickListener(::showList)
    positionButton.setOnClickListener { showList(it) }
    post { updateDock() }
  }

  // Runs on every scroll frame, so it only writes what changed.
  private fun updateDock() {
    val list = timeline
    val layout = list?.layoutManager as? LinearLayoutManager
    val first = layout?.findFirstVisibleItemPosition() ?: RecyclerView.NO_POSITION
    val hasDock = anchorsToEnd && promptRows.isNotEmpty() && first != RecyclerView.NO_POSITION
    setDocked(hasDock)
    if (!hasDock || list == null || layout == null) return
    // A jump lands a message just under the list's top padding, hence the wider lower bound.
    val lower = list.paddingTop + (20 * density).roundToInt()
    val upper = list.paddingTop - (8 * density).roundToInt()
    fun top(row: Int) = layout.findViewByPosition(row)?.let(layout::getDecoratedTop)
    val atEnd = !list.canScrollVertically(1)
    pendingPrompt?.let { pending ->
      val landed = pending >= promptRows.size ||
        top(promptRows[pending])?.let { it >= upper && (it <= lower || atEnd) } == true
      if (landed || list.scrollState == RecyclerView.SCROLL_STATE_DRAGGING) pendingPrompt = null
    }
    // The last row starting at or above the reading top; the first visible row may start below it.
    var topRow = first - 1
    var row = first
    while (true) {
      val rowTop = top(row) ?: break
      if (rowTop > lower) break
      topRow = row
      row++
    }
    val count = promptRows.indexOfLast { it <= topRow } + 1
    val pending = pendingPrompt
    val current: Int
    if (pending != null) {
      current = pending + 1
      previousPrompt = (pending - 1).takeIf { it >= 0 }
      nextPrompt = (pending + 1).takeIf { it < promptRows.size }
    } else {
      current = count.coerceAtLeast(1)
      val atTop = count > 0 && top(promptRows[count - 1])?.let { it >= upper } == true
      previousPrompt = (count - if (atTop) 2 else 1).takeIf { it >= 0 }
      nextPrompt = count.takeIf { !atEnd && it < promptRows.size }
    }
    setEnabled(previousButton, previousPrompt != null)
    setEnabled(nextButton, nextPrompt != null)
    val position = "$current/${promptRows.size}"
    if (positionButton.text.toString() != position) positionButton.text = position
    val description = "$listLabel, $position"
    if (positionButton.contentDescription?.toString() != description) {
      positionButton.contentDescription = description
    }
  }

  private fun setEnabled(button: View, enabled: Boolean) {
    if (button.isEnabled == enabled) return
    button.isEnabled = enabled
    button.alpha = if (enabled) 1f else 0.3f
  }

  private fun setDocked(value: Boolean) {
    if (docked == value) return
    docked = value
    show(dock, value && scrollToEndShown)
    show(scrollToEndButton, !value && scrollToEndShown)
    post { applyInsetsToChildren() }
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
    addView(dock)
    addView(scrollToEndButton)
    val scrollToEnd = View.OnClickListener { boundList?.scrollToEnd(animated = true) }
    scrollToEndButton.setOnClickListener(scrollToEnd)
    latestButton.setOnClickListener(scrollToEnd)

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

  private fun isDark() =
    (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES

  private fun foregroundColor() = if (isDark()) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()

  private fun surface(kind: Int) = GradientDrawable().apply {
    shape = kind
    setColor(if (isDark()) 0xFF1F1F23.toInt() else 0xFFFFFFFF.toInt())
    setStroke((1 * density).roundToInt().coerceAtLeast(1), if (isDark()) 0xFF3F3F46.toInt() else 0xFFE4E4E7.toInt())
  }

  private fun icon(name: String): Drawable? {
    val iconRes = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (iconRes == 0) return null
    return context.resources.getDrawable(iconRes, context.theme)?.mutate()?.apply { setTint(foregroundColor()) }
  }

  private fun makeDockButton(name: String) = ImageButton(context).apply {
    background = null
    scaleType = ImageView.ScaleType.CENTER_INSIDE
    setImageDrawable(icon(name))
  }

  private fun makeScrollToEndButton(context: Context): ImageButton {
    return ImageButton(context).apply {
      background = surface(GradientDrawable.OVAL)
      scaleType = ImageView.ScaleType.CENTER_INSIDE
      elevation = 6f * density
      alpha = 0f
      visibility = View.GONE
      contentDescription = "Scroll to bottom"
      setImageDrawable(icon("ic_t3_arrow_down"))
    }
  }

  private fun setScrollToEndVisible(show: Boolean) {
    if (scrollToEndShown == show) return
    scrollToEndShown = show
    fade(if (docked) dock else scrollToEndButton, show)
  }

  private fun show(view: View, show: Boolean) {
    view.animate().cancel()
    view.alpha = if (show) 1f else 0f
    view.visibility = if (show) View.VISIBLE else View.GONE
  }

  private fun fade(view: View, show: Boolean) {
    view.animate().cancel()
    if (show) {
      view.visibility = View.VISIBLE
      view.animate().alpha(1f).setDuration(150).start()
    } else {
      view.animate().alpha(0f).setDuration(120).withEndAction {
        if (!scrollToEndShown) view.visibility = View.GONE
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
          updateDock()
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
    val bottomClearance = overlayHeight + imeBottomPx + (12 * density).roundToInt()
    val top = (height - bottomClearance - scrollToEndSizePx).coerceAtLeast(0)
    scrollToEndButton.measure(
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(scrollToEndSizePx, MeasureSpec.EXACTLY),
    )
    val left = width - scrollToEndSizePx - scrollToEndMarginPx
    scrollToEndButton.layout(left, top, left + scrollToEndSizePx, top + scrollToEndSizePx)
    measureDock()
    val dockTop = top - (dockButtonPx - scrollToEndSizePx) / 2
    val dockLeft = (width - dockWidthPx) / 2
    dock.layout(dockLeft, dockTop, dockLeft + dockWidthPx, dockTop + dockButtonPx)
    updateDock()
    if (indexOfChild(scrollToEndButton) != childCount - 1) {
      dock.bringToFront()
      scrollToEndButton.bringToFront()
    }
  }

  private fun measureDock() {
    dock.measure(
      MeasureSpec.makeMeasureSpec(dockWidthPx, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(dockButtonPx, MeasureSpec.EXACTLY),
    )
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
      if (child === dock) {
        measureDock()
        continue
      }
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
      if (isControl(child)) continue
      val childState = child.tag as? ViewState ?: continue
      val x = (childState.layoutFrame.x * childState.density).roundToInt()
      val y = (childState.layoutFrame.y * childState.density).roundToInt()
      child.layout(x, y, x + child.measuredWidth, y + child.measuredHeight)
    }
    applyInsetsToChildren()
  }
}
