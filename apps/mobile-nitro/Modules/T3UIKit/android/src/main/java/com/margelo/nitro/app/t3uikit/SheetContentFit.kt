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
 * Material pads a sheet by the height of the keyboard, which can be more than a short page is tall. The
 * sheet grows by the same amount, so the page keeps its height and moves up whole. A page without room
 * drops the row being typed in, and that closes the keyboard again.
 */
internal class SheetContentFit(
  private val sheet: View,
  private val behavior: BottomSheetBehavior<*>,
  private val maxHeight: Int,
  private val openHeight: Int,
) : ViewTreeObserver.OnPreDrawListener, View.OnAttachStateChangeListener {
  private var page: ViewGroup? = null
  // What is under the page, besides the sheet's padding. Kept from the page's first layout: after the
  // sheet changes height, React lays the page out a frame later, and the space between them means
  // nothing until then.
  private var below = 0
  /** The height of the sheet without its padding, or `null` when the page is taller than the sheet. */
  private var fitted: Int? = null

  init {
    sheet.addOnAttachStateChangeListener(this)
    if (sheet.isAttachedToWindow) onViewAttachedToWindow(sheet)
    (sheet as? ViewGroup)?.getChildAt(0)?.let(::rideKeyboard)
  }

  private fun rideKeyboard(content: View) {
    val ime = WindowInsetsCompat.Type.ime()
    var resting = sheet.paddingBottom
    var riding = false
    var keyboard = 0
    var rise = 0
    // The page is above the keyboard already, so it must not make room for it too.
    fun forPage(insets: WindowInsetsCompat) =
      if (riding) WindowInsetsCompat.Builder(insets).setInsets(ime, Insets.NONE).build() else insets
    // Runs after Material has padded the sheet, its parent.
    ViewCompat.setOnApplyWindowInsetsListener(content) { _, insets ->
      val shown = insets.getInsets(ime).bottom
      if (shown == 0) {
        resting = sheet.paddingBottom
      } else {
        riding = fitted != null
        rise = heightWith(sheet.paddingBottom) - heightWith(resting)
      }
      keyboard = shown
      resize()
      forPage(insets)
    }
    var tallest = 0
    ViewCompat.setWindowInsetsAnimationCallback(
      content,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        // The sheet has its final height from the start, so it moves by what the keyboard has yet to.
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          val shown = insets.getInsets(ime).bottom
          tallest = maxOf(tallest, shown, keyboard)
          if (riding && tallest > 0) {
            sheet.translationY = rise * ((if (keyboard > 0) 1f else 0f) - shown.toFloat() / tallest)
          }
          return forPage(insets)
        }

        override fun onEnd(animation: WindowInsetsAnimationCompat) {
          sheet.translationY = 0f
          tallest = keyboard
        }
      },
    )
  }

  private fun heightWith(padding: Int) = minOf(maxHeight, (fitted ?: maxHeight) + padding)

  private fun resize() {
    val height = heightWith(sheet.paddingBottom)
    // Content that does not fit opens at the sheet's usual height, and a drag up shows more of it.
    val isOpen = behavior.state == BottomSheetBehavior.STATE_EXPANDED
    val peek = if (height < maxHeight || isOpen) height else openHeight
    if (abs(sheet.layoutParams.height - height) <= 1 && behavior.peekHeight == peek) return
    sheet.layoutParams.height = height
    behavior.peekHeight = peek
    sheet.requestLayout()
  }

  override fun onViewAttachedToWindow(view: View) {
    view.viewTreeObserver.addOnPreDrawListener(this)
  }

  override fun onViewDetachedFromWindow(view: View) {
    view.viewTreeObserver.removeOnPreDrawListener(this)
  }

  // Not a layout listener: a list whose rows change lays them out without a layout pass of the window.
  override fun onPreDraw(): Boolean {
    if (behavior.state != BottomSheetBehavior.STATE_DRAGGING && behavior.state != BottomSheetBehavior.STATE_HIDDEN) {
      fit()
    }
    return true
  }

  private fun fit() {
    val found = findPage(sheet as? ViewGroup ?: return) ?: return
    val bounds = Rect(0, 0, found.width, found.height)
    sheet.offsetDescendantRectToMyCoords(found, bounds)
    // The rect comes back shifted by how far the page itself has scrolled.
    bounds.offset(0, found.scrollY)
    if (found !== page) {
      page = found
      below = (sheet.height - sheet.paddingBottom - bounds.bottom).coerceAtLeast(0)
    }
    fitted = contentHeight(found)?.let { bounds.top + it + below }?.takeIf { it < maxHeight }
    resize()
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
}
