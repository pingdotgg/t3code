package com.margelo.nitro.app.t3uikit

import android.graphics.Rect
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.ScrollView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.bottomsheet.BottomSheetBehavior
import kotlin.math.abs

/**
 * Keeps a sheet as tall as the page it scrolls, up to [maxHeight], as the page loads and changes. A
 * page without a scroll view keeps the height the sheet opened with.
 *
 * A sheet with room above it rides on the keyboard whole. Its page must not pad itself for the
 * keyboard too: that can be more than the page is tall, and a list without room drops the row being
 * typed in, which closes the keyboard again.
 */
internal class SheetContentFit(
  private val sheet: View,
  private val behavior: BottomSheetBehavior<*>,
  private val maxHeight: Int,
  private val openHeight: Int,
) : ViewTreeObserver.OnGlobalLayoutListener, View.OnAttachStateChangeListener {
  private var page: ViewGroup? = null
  // What the sheet shows under the page. Kept from the page's first layout: after the sheet changes
  // height, React lays the page out a frame later, and the space between them means nothing until then.
  private var below = 0
  /** The sheet's height without the keyboard, once its page fits. */
  private var fitted: Int? = null
  private var keyboard = 0
  /** The part of the sheet behind the keyboard. */
  private var lift = 0
  private val content: View? = (sheet as? ViewGroup)?.getChildAt(0)

  init {
    sheet.addOnAttachStateChangeListener(this)
    if (sheet.isAttachedToWindow) onViewAttachedToWindow(sheet)
    if (content != null) rideKeyboard(content)
  }

  private fun rideKeyboard(content: View) {
    val ime = WindowInsetsCompat.Type.ime()
    var riding = false
    fun forPage(insets: WindowInsetsCompat) =
      if (riding) WindowInsetsCompat.Builder(insets).setInsets(ime, Insets.NONE).build() else insets
    ViewCompat.setOnApplyWindowInsetsListener(content) { _, insets ->
      keyboard = insets.getInsets(ime).bottom
      lift = liftFor(keyboard)
      if (keyboard > 0) riding = lift > 0
      if (content.paddingBottom != lift) {
        content.setPadding(0, 0, 0, lift)
        fitted?.let { resize(minOf(maxHeight, it + lift)) }
      }
      forPage(insets)
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      content,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        // The sheet already has its final height, so it moves by what the keyboard has yet to travel.
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          if (riding) sheet.translationY = (lift - insets.getInsets(ime).bottom).toFloat()
          return forPage(insets)
        }

        override fun onEnd(animation: WindowInsetsAnimationCompat) {
          sheet.translationY = 0f
        }
      },
    )
  }

  private fun liftFor(keyboard: Int): Int {
    val height = fitted ?: return 0
    return if (height + keyboard <= maxHeight) keyboard else 0
  }

  private fun resize(height: Int) {
    // Content that does not fit opens at the sheet's usual height, and a drag up shows more of it.
    val peek = if (height < maxHeight) height else openHeight
    if (abs(sheet.layoutParams.height - height) <= 1 && behavior.peekHeight == peek) return
    sheet.layoutParams.height = height
    behavior.peekHeight = peek
    sheet.requestLayout()
  }

  override fun onViewAttachedToWindow(view: View) {
    view.viewTreeObserver.addOnGlobalLayoutListener(this)
  }

  override fun onViewDetachedFromWindow(view: View) {
    view.viewTreeObserver.removeOnGlobalLayoutListener(this)
  }

  override fun onGlobalLayout() {
    if (behavior.state == BottomSheetBehavior.STATE_DRAGGING || behavior.state == BottomSheetBehavior.STATE_HIDDEN) return
    val found = findPage(sheet as? ViewGroup ?: return) ?: return
    val bounds = Rect(0, 0, found.width, found.height)
    sheet.offsetDescendantRectToMyCoords(found, bounds)
    if (found !== page) {
      page = found
      below = (sheet.height - lift - bounds.bottom).coerceAtLeast(navigationBarOverlap())
    }
    val height = contentHeight(found)
    fitted = height?.let { bounds.top + it + below }?.takeIf { it < maxHeight }
    if (keyboard > 0 && lift == 0 && liftFor(keyboard) > 0) content?.let(ViewCompat::requestApplyInsets)
    resize(minOf(maxHeight, (fitted ?: maxHeight) + lift))
  }

  /** How far a navigation bar with buttons covers the page past its own bottom padding. */
  private fun navigationBarOverlap(): Int {
    val insets = ViewCompat.getRootWindowInsets(sheet) ?: return 0
    val bar = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
    return (bar - (PAGE_BOTTOM_PADDING_DP * sheet.resources.displayMetrics.density).toInt()).coerceAtLeast(0)
  }

  /** The vertical scroll view of the screen in front, which a stack adds last. */
  private fun findPage(group: ViewGroup): ViewGroup? {
    for (index in group.childCount - 1 downTo 0) {
      val child = group.getChildAt(index) as? ViewGroup ?: continue
      if (child.visibility != View.VISIBLE || child.width == 0 || child.height == 0) continue
      if (child is ScrollView) return child
      if (child is RecyclerView && (child.layoutManager as? LinearLayoutManager)?.orientation == RecyclerView.VERTICAL) {
        return child
      }
      findPage(child)?.let { return it }
    }
    return null
  }

  /** `null` when a list has rows it has not laid out, so it is taller than the sheet. */
  private fun contentHeight(page: ViewGroup): Int? {
    val padding = page.paddingTop + page.paddingBottom
    if (page !is RecyclerView) return (page.getChildAt(0)?.height ?: 0) + padding
    val rows = page.layoutManager ?: return null
    val count = page.adapter?.itemCount ?: 0
    if (rows.childCount < count) return null
    if (count == 0) return padding
    val first = rows.getChildAt(0) ?: return null
    val last = rows.getChildAt(rows.childCount - 1) ?: return null
    return rows.getDecoratedBottom(last) - rows.getDecoratedTop(first) + padding
  }

  private companion object {
    const val PAGE_BOTTOM_PADDING_DP = 24
  }
}
