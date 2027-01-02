package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat.AccessibilityActionCompat
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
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
import kotlin.math.ceil
import kotlin.math.hypot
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

  override fun setOwnMessages(
    messages: Array<OwnMessageRow>,
    labels: OwnMessageLabels,
    onSelect: Callback<(index: Double) -> Unit>?,
  ) {
    host.setOwnMessages(messages, labels) { onSelect?.callAndForget(it.toDouble()) }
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

internal class KeyboardInsetHostView(context: Context) : NitroViewGroup(context) {
  private val density = context.resources.displayMetrics.density
  private val scrollToEndSizePx = (40 * density).roundToInt()
  private val scrollToEndThresholdPx = (320 * density).roundToInt()
  private val scrollToEndMarginPx = (16 * density).roundToInt()
  private val releaseDragPx = 16 * density
  private val scrollToEndButton = makeScrollToEndButton(context)
  private var scrollToEndShown = false

  // Takes scrollToEndButton's place once the list has messages of the user's own: previous, next,
  // the picker behind the count, and scroll to end.
  private val dockButtonPx = (44 * density).roundToInt()
  private val previousButton = makeDockButton("ic_t3_arrow_down").apply { rotation = 180f }
  private val nextButton = makeDockButton("ic_t3_arrow_down")
  private val positionButton = Button(context).apply {
    background = dockRipple()
    stateListAnimator = null
    minWidth = 0
    minimumWidth = 0
    setPadding(0, 0, 0, 0)
    maxLines = 1
    textSize = 12f
    fontFeatureSettings = "tnum"
    setTextColor(foregroundColor())
  }
  private val latestButton = makeDockButton("ic_t3_to_latest")
  private val dock = LinearLayout(context).apply {
    background = controlSurface(GradientDrawable.RECTANGLE).apply { cornerRadius = 22 * density }
    elevation = 6f * density
    alpha = 0f
    visibility = View.GONE
    for (button in listOf(previousButton, nextButton, positionButton, latestButton)) {
      addView(button, LinearLayout.LayoutParams(dockButtonPx, dockButtonPx))
    }
  }
  private var pickerLabel = ""
  private var ownMessageRows = IntArray(0)
  private var previousMessage: Int? = null
  private var nextMessage: Int? = null
  // The message last jumped to, until that jump lands, so a rapid second tap advances from it.
  private var pendingMessage: Int? = null
  private var timeline: RecyclerView? = null
  private val timelineListener = object : RecyclerView.OnScrollListener() {
    // A jump lays its rows out without scrolling, which the distance listener does not hear of.
    override fun onScrolled(recyclerView: RecyclerView, dx: Int, dy: Int) {
      if (dy == 0) post { watchDistanceFromEnd() }
    }
  }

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
    addView(scrollToEndButton)
    addView(dock)
    for (button in listOf(scrollToEndButton, latestButton)) {
      button.setOnClickListener { boundList?.scrollToEnd(animated = true) }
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

  private fun isDark() =
    (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES

  private fun foregroundColor() = if (isDark()) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()

  private fun controlSurface(kind: Int) = GradientDrawable().apply {
    shape = kind
    setColor(if (isDark()) 0xFF1F1F23.toInt() else 0xFFFFFFFF.toInt())
    setStroke((1 * density).roundToInt().coerceAtLeast(1), if (isDark()) 0xFF3F3F46.toInt() else 0xFFE4E4E7.toInt())
  }

  private fun controlIcon(name: String): Drawable? {
    val iconRes = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (iconRes == 0) return null
    return context.resources.getDrawable(iconRes, context.theme)?.mutate()?.apply { setTint(foregroundColor()) }
  }

  private fun dockRipple(): Drawable {
    val mask = GradientDrawable().apply {
      cornerRadius = 22 * density
      setColor(Color.WHITE)
    }
    return RippleDrawable(ColorStateList.valueOf((foregroundColor() and 0x00FFFFFF) or (0x1F shl 24)), null, mask)
  }

  private fun makeDockButton(icon: String) = ImageButton(context).apply {
    background = dockRipple()
    scaleType = ImageView.ScaleType.CENTER_INSIDE
    val inset = (13 * density).roundToInt()
    setPadding(inset, inset, inset, inset)
    setImageDrawable(controlIcon(icon))
  }

  private fun makeScrollToEndButton(context: Context): ImageButton {
    return ImageButton(context).apply {
      background = controlSurface(GradientDrawable.OVAL)
      scaleType = ImageView.ScaleType.CENTER_INSIDE
      elevation = 6f * density
      alpha = 0f
      visibility = View.GONE
      contentDescription = "Scroll to bottom"
      setImageDrawable(controlIcon("ic_t3_arrow_down"))
    }
  }

  private fun isControl(child: View?) = child === scrollToEndButton || child === dock

  private fun setScrollToEndVisible(show: Boolean) {
    if (scrollToEndShown == show) return
    scrollToEndShown = show
    val control = if (ownMessageRows.isEmpty()) scrollToEndButton else dock
    control.animate().cancel()
    if (show) {
      control.visibility = View.VISIBLE
      control.animate().alpha(1f).setDuration(150).start()
    } else {
      control.animate().alpha(0f).setDuration(120).withEndAction {
        if (!scrollToEndShown) control.visibility = View.GONE
      }.start()
    }
  }

  fun setOwnMessages(messages: Array<OwnMessageRow>, labels: OwnMessageLabels, onSelect: (Int) -> Unit) {
    val rows = IntArray(messages.size) { messages[it].row.toInt() }
    val swapsControl = rows.isEmpty() != ownMessageRows.isEmpty()
    ownMessageRows = rows
    pendingMessage = null
    if (swapsControl) {
      for (control in listOf(scrollToEndButton, dock)) {
        val shown = scrollToEndShown && (control === dock) == rows.isNotEmpty()
        control.animate().cancel()
        control.alpha = if (shown) 1f else 0f
        control.visibility = if (shown) View.VISIBLE else View.GONE
      }
    }

    fun select(index: Int) {
      // A menu left open across an update still selects from the messages it lists.
      if (ownMessageRows === rows) pendingMessage = index
      // A fling would carry the list on past the message.
      timeline?.stopScroll()
      onSelect(index)
      watchDistanceFromEnd()
    }
    fun openPicker(): Boolean {
      val items = messages.mapIndexed { index, message -> T3MenuItem("$index", message.title) }
      T3Menu.show(dock, listOf(T3MenuSection(items = items)), title = labels.list) { select(it.toInt()) }
      return true
    }
    previousButton.contentDescription = labels.previous
    previousButton.setOnClickListener { previousMessage?.let(::select) }
    nextButton.contentDescription = labels.next
    nextButton.setOnClickListener { nextMessage?.let(::select) }
    for (button in listOf(previousButton, nextButton)) {
      button.setOnLongClickListener { openPicker() }
      ViewCompat.replaceAccessibilityAction(
        button, AccessibilityActionCompat.ACTION_LONG_CLICK, labels.list, null)
    }
    positionButton.setOnClickListener { openPicker() }
    pickerLabel = labels.list
    latestButton.contentDescription = labels.end
    // Holds the widest count, so the arrows stay under the finger while it changes.
    val widest = ceil(positionButton.paint.measureText("${rows.size}/${rows.size}")).toInt()
    positionButton.layoutParams.width = max(dockButtonPx, widest + (16 * density).roundToInt())
    positionButton.text = ""
    positionButton.requestLayout()
    post { applyInsetsToChildren() }
    watchDistanceFromEnd()
  }

  // Finds where the reader is among their messages. Runs on every scroll frame, so it only writes
  // what changed.
  private fun updateDock() {
    val list = timeline ?: return
    val layout = list.layoutManager as? LinearLayoutManager ?: return
    val first = layout.findFirstVisibleItemPosition()
    if (ownMessageRows.isEmpty() || first == RecyclerView.NO_POSITION) return
    fun top(row: Int) = layout.findViewByPosition(row)?.let(layout::getDecoratedTop)
    val slack = (8 * density).roundToInt()
    val landing = list.paddingTop - slack..list.paddingTop + slack
    pendingMessage?.let {
      val dragging = list.scrollState == RecyclerView.SCROLL_STATE_DRAGGING
      if (dragging || top(ownMessageRows[it]) in landing) pendingMessage = null
    }
    val pending = pendingMessage
    val current: Int
    if (pending != null) {
      current = pending + 1
      previousMessage = pending - 1
      nextMessage = pending + 1
    } else {
      // The last row to start at or above the landing line; the first visible one may start below it.
      var topRow = first - 1
      while ((top(topRow + 1) ?: Int.MAX_VALUE) <= landing.last) topRow++
      val reached = ownMessageRows.indexOfLast { it <= topRow } + 1
      val isAtTop = reached > 0 && top(ownMessageRows[reached - 1]) in landing
      current = max(1, reached)
      previousMessage = reached - if (isAtTop) 2 else 1
      nextMessage = reached
    }
    previousMessage = previousMessage?.takeIf { it >= 0 }
    nextMessage = nextMessage?.takeIf { it < ownMessageRows.size }
    setEnabled(previousButton, previousMessage != null)
    setEnabled(nextButton, nextMessage != null)
    val position = "$current/${ownMessageRows.size}"
    if (positionButton.text.toString() != position) {
      positionButton.text = position
      positionButton.contentDescription = "$pickerLabel, $position"
    }
  }

  private fun setEnabled(button: View, enabled: Boolean) {
    if (button.isEnabled == enabled) return
    button.isEnabled = enabled
    button.alpha = if (enabled) 1f else 0.3f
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
        val list = child.getChildAt(0) as? RecyclerView
        if (list !== timeline) {
          timeline?.removeOnScrollListener(timelineListener)
          list?.addOnScrollListener(timelineListener)
          timeline = list
        }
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
        watchDistanceFromEnd()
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

  // The list reports its distance at once, then whenever it scrolls.
  private fun watchDistanceFromEnd() {
    boundList?.setOnScrollDistanceFromEndChanged { distPx ->
      val show = anchorsToEnd && distPx > scrollToEndThresholdPx
      if (show) updateDock() else pendingMessage = null
      setScrollToEndVisible(show)
    }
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
    val rise = -coveredPx * contentRise
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (isControl(child) || child is HybridListView.ListViewShell) continue
      val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
      if (height > 0 && childHeight >= height - (48 * density).roundToInt()) {
        child.translationY = rise
      }
    }

    // The list runs under the composer to the bottom edge, so its padding starts at the composer's
    // top edge. The composer's height alone leaves out the navigation inset it rests above.
    val listBottom = max(coveredPx, imeBottomPx)
    boundList?.setExtraBottomPaddingPx(listBottom)

    positionScrollToEndButton(listBottom)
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
    dock.measure(
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
      MeasureSpec.makeMeasureSpec(dockButtonPx, MeasureSpec.EXACTLY),
    )
    val dockLeft = (width - dock.measuredWidth) / 2
    val dockTop = top - (dockButtonPx - scrollToEndSizePx) / 2
    dock.layout(dockLeft, dockTop, dockLeft + dock.measuredWidth, dockTop + dockButtonPx)
    if (indexOfChild(dock) != childCount - 1) {
      scrollToEndButton.bringToFront()
      dock.bringToFront()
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

  companion object {
    /** The page a view is on, or null on a screen with a composer. */
    fun pageAround(view: View): KeyboardInsetHostView? =
      generateSequence(view.parent) { it.parent }
        .filterIsInstance<KeyboardInsetHostView>()
        .firstOrNull()
        ?.takeIf { it.isPage }
  }
}
