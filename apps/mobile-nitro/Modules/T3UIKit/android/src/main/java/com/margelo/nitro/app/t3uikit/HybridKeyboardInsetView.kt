package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.widget.ImageButton
import android.widget.ImageView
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
  private var scrollToEndShown = false

  private var imeBottomPx = 0
  private var boundList: EndAnchoredList? = null
  private val keyboardDismissDragPx = 16 * density
  private var dragStartY: Float? = null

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
    scrollToEndButton.setOnClickListener {
      boundList?.scrollToEnd(animated = true)
    }

    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
      updateImeOverlap((ime - nav).coerceAtLeast(0))
      insets
    }

    ViewCompat.setWindowInsetsAnimationCallback(
      this,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
          val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
          updateImeOverlap((ime - nav).coerceAtLeast(0))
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

  private fun updateImeOverlap(overlapPx: Int) {
    if (imeBottomPx == overlapPx) return
    imeBottomPx = overlapPx
    applyInsetsToChildren()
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

  private fun computeComposerOverlayHeightPx(): Int {
    var maxOverlay = 0
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (child === scrollToEndButton || child.visibility == View.GONE) continue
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
    val translation = -imeBottomPx.toFloat()

    var coveredPx = 0
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (child === scrollToEndButton) continue
      if (child is HybridListView.ListViewShell) continue
      val childHeight = child.height.takeIf { it > 0 } ?: child.measuredHeight
      if (height > 0 && childHeight > 0 && childHeight < height - (48 * density).roundToInt()) {
        child.translationY = translation
        coveredPx = max(coveredPx, height - child.top + imeBottomPx)
      }
    }
    // Content placed part-way down keeps that place in the space the composer and keyboard leave.
    val rise = -coveredPx * contentRise
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      if (child === scrollToEndButton || child is HybridListView.ListViewShell) continue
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
    scrollToEndButton.layout(left, top, left + scrollToEndSizePx, top + scrollToEndSizePx)
    if (indexOfChild(scrollToEndButton) != childCount - 1) {
      scrollToEndButton.bringToFront()
    }
  }

  // The composer floats above the keyboard, so nothing closes it while the chat scrolls. Close it
  // once a drag on the list heads toward older messages.
  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN ->
        dragStartY = if (anchorsToEnd && imeBottomPx > 0 && isOverList(ev.x, ev.y)) ev.y else null
      MotionEvent.ACTION_MOVE -> {
        val start = dragStartY
        if (start != null && ev.y - start > keyboardDismissDragPx) {
          dragStartY = null
          val focused = findFocus()
          context.getSystemService(InputMethodManager::class.java)
            ?.hideSoftInputFromWindow(windowToken, 0)
          focused?.clearFocus()
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> dragStartY = null
    }
    return super.dispatchTouchEvent(ev)
  }

  private fun isOverList(x: Float, y: Float): Boolean {
    for (i in childCount - 1 downTo 0) {
      val child = getChildAt(i)
      if (child === scrollToEndButton || child.visibility != View.VISIBLE) continue
      if (x >= child.left + child.translationX && x < child.right + child.translationX &&
        y >= child.top + child.translationY && y < child.bottom + child.translationY
      ) {
        return child is HybridListView.ListViewShell
      }
    }
    return false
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
}
