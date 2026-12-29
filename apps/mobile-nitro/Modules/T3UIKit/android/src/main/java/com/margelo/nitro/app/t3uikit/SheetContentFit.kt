package com.margelo.nitro.app.t3uikit

import android.graphics.Rect
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.ScrollView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.bottomsheet.BottomSheetBehavior
import kotlin.math.abs

/**
 * Keeps a sheet as tall as the page it scrolls, up to [maxHeight], as the page loads, changes, or
 * pads itself for the keyboard. A page without a scroll view keeps the height the sheet opened with.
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

  init {
    sheet.addOnAttachStateChangeListener(this)
    if (sheet.isAttachedToWindow) onViewAttachedToWindow(sheet)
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
      below = (sheet.height - bounds.bottom).coerceAtLeast(0)
    }
    val content = contentHeight(found)
    val wanted = if (content == null) maxHeight else minOf(maxHeight, bounds.top + content + below)
    // Content that does not fit opens at the sheet's usual height, and a drag up shows more of it.
    val peek = if (wanted < maxHeight) wanted else openHeight
    if (abs(sheet.layoutParams.height - wanted) <= 1 && behavior.peekHeight == peek) return
    sheet.layoutParams.height = wanted
    behavior.peekHeight = peek
    sheet.requestLayout()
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
