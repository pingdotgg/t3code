package com.margelo.nitro.app.t3uikit

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.view.animation.PathInterpolator
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toolbar
import com.margelo.nitro.navigation.AndroidNavigationChrome
import kotlin.math.roundToInt

private fun Context.dp(value: Float): Int = (value * resources.displayMetrics.density).roundToInt()

private val emphasized = PathInterpolator(0.2f, 0f, 0f, 1f)

/**
 * The fill Claude gives header buttons: the screen color on light. On dark the surfaces sit too
 * close to the header, so it is the header lifted toward the foreground.
 */
internal fun splitSegmentColor(palette: AndroidNavigationChrome.Palette): Int =
  if (palette.dark) liftColor(palette.headerBg, palette.headerFg, 0.09f) else palette.screenBg

internal fun liftColor(base: Int, toward: Int, amount: Float): Int {
  fun channel(shift: Int) =
    (((base shr shift) and 0xFF) * (1f - amount) + ((toward shr shift) and 0xFF) * amount).roundToInt()
  return (0xFF shl 24) or (channel(16) shl 16) or (channel(8) shl 8) or channel(0)
}

/**
 * Material 3 Expressive's split button, as Claude's header uses it: adjoining segments with fully
 * round outer corners and tight inner ones. A pressed segment rounds its inner corners too.
 */
internal class SplitButtonGroup(context: Context, private val palette: AndroidNavigationChrome.Palette) :
  LinearLayout(context) {
  private val segments = mutableListOf<FrameLayout>()

  init {
    orientation = HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
    clipChildren = false
    // With the toolbar's 4dp end inset, the group ends 16dp from the edge, like Claude's.
    setPadding(0, 0, context.dp(12f), 0)
  }

  fun addIcon(icon: Drawable, label: String, onClick: (View) -> Unit): View {
    val image = ImageView(context).apply {
      setImageDrawable(icon)
      scaleType = ImageView.ScaleType.FIT_CENTER
    }
    val size = context.dp(20f)
    return addSegment(label, onClick) { it.addView(image, FrameLayout.LayoutParams(size, size, Gravity.CENTER)) }
  }

  fun addText(text: String, onClick: (View) -> Unit): View {
    val label = TextView(context).apply {
      this.text = text
      setTextColor(palette.headerFg)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      setPadding(context.dp(14f), 0, context.dp(14f), 0)
      gravity = Gravity.CENTER
    }
    return addSegment(text, onClick) {
      it.addView(label, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
    }
  }

  private fun addSegment(label: String, onClick: (View) -> Unit, content: (FrameLayout) -> Unit): View {
    val segment = object : FrameLayout(context) {
      override fun getAccessibilityClassName(): CharSequence = Button::class.java.name
    }.apply {
      contentDescription = label
      isClickable = true
      isFocusable = true
      minimumWidth = context.dp(44f)
      setOnClickListener { onClick(it) }
    }
    content(segment)
    val params = LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, context.dp(40f))
    if (segments.isNotEmpty()) params.marginStart = context.dp(2f)
    addView(segment, params)
    segments.add(segment)
    reshape()
    return segment
  }

  private fun reshape() {
    val outer = context.dp(20f).toFloat()
    val inner = context.dp(5f).toFloat()
    segments.forEachIndexed { index, segment ->
      val first = index == 0
      val last = index == segments.lastIndex
      val shape = GradientDrawable().apply { setColor(splitSegmentColor(palette)) }
      fun corners(innerRadius: Float) {
        val start = if (first) outer else innerRadius
        val end = if (last) outer else innerRadius
        shape.cornerRadii = floatArrayOf(start, start, end, end, end, end, start, start)
      }
      corners(inner)
      val mask = GradientDrawable().apply {
        setColor(Color.WHITE)
        cornerRadius = outer
      }
      val pressed = (palette.headerFg and 0x00FFFFFF) or 0x1F000000
      segment.background = RippleDrawable(ColorStateList.valueOf(pressed), shape, mask)
      var morph: ValueAnimator? = null
      segment.setOnTouchListener { _, event ->
        val target = when (event.actionMasked) {
          MotionEvent.ACTION_DOWN -> outer
          MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> inner
          else -> null
        }
        if (target != null && !(first && last)) {
          val from = (shape.cornerRadii?.let { if (first) it[2] else it[0] }) ?: inner
          morph?.cancel()
          morph = ValueAnimator.ofFloat(from, target).apply {
            duration = 180L
            interpolator = emphasized
            addUpdateListener { corners(it.animatedValue as Float) }
            start()
          }
        }
        false
      }
    }
  }
}

/** The toolbar's navigation button, when it shows an icon. */
internal fun navigationButton(toolbar: Toolbar): View? {
  val icon = toolbar.navigationIcon ?: return null
  for (index in 0 until toolbar.childCount) {
    val child = toolbar.getChildAt(index)
    if (child is ImageView && child.drawable === icon) return child
  }
  return null
}

/** Draws its pill between [setSpan]'s edges and clips its children to it, so it can grow out of a segment. */
internal class PillLayout(context: Context) : FrameLayout(context) {
  var shape: GradientDrawable? = null
  private var spanLeft = -1
  private var spanRight = -1

  fun setSpan(left: Int, right: Int) {
    spanLeft = left
    spanRight = right
    invalidate()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val left = if (spanLeft < 0) 0 else spanLeft
    val right = if (spanRight < 0) width else spanRight
    shape?.setBounds(left, 0, right, height)
    shape?.draw(canvas)
    val save = canvas.save()
    canvas.clipRect(left, 0, right, height)
    super.dispatchDraw(canvas)
    canvas.restoreToCount(save)
  }
}

/**
 * Claude's search: the search segment stretches into a full-width field while the rest of the
 * header fades away, and shrinks back into its segment on close.
 */
internal class ToolbarSearch(
  private val toolbar: Toolbar,
  private val palette: AndroidNavigationChrome.Palette,
  private val hint: String,
  private val onText: (String) -> Unit,
  private val onSubmit: (String) -> Unit,
  private val onClosed: () -> Unit,
) {
  private val context = toolbar.context
  private val container = FrameLayout(context)
  private val back = ImageView(context)
  private val pill = PillLayout(context)
  private val glyph = ImageView(context)
  private val field = EditText(context)
  private val clear = ImageView(context)
  private val pillShape = GradientDrawable()
  private var hidden: List<Pair<View, Int>> = emptyList()
  private var toolbarClippedChildren = true
  private var segmentBounds = Rect()
  private var header: BitmapDrawable? = null
  // Where the header's own leading button sat, so the back arrow takes its place; null when none.
  private var leadingCenter: Float? = null
  private var animator: ValueAnimator? = null
  var isOpen = false
    private set

  init {
    val muted = palette.headerMuted
    back.apply {
      setImageDrawable(icon("ic_t3_arrow_back", palette.headerFg))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Close search"
      // Claude's back button keeps the leading button's circle.
      background = RippleDrawable(
        ColorStateList.valueOf((palette.headerFg and 0x00FFFFFF) or 0x1F000000),
        GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(splitSegmentColor(palette)) },
        GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.WHITE) },
      )
      setOnClickListener { close() }
    }
    pillShape.setColor(splitSegmentColor(palette))
    pillShape.cornerRadius = context.dp(20f).toFloat()
    pill.shape = pillShape
    glyph.setImageDrawable(icon("ic_t3_search", muted))
    field.apply {
      background = null
      setPadding(0, 0, 0, 0)
      this.hint = this@ToolbarSearch.hint
      setTextColor(palette.headerFg)
      setHintTextColor(muted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      isSingleLine = true
      imeOptions = EditorInfo.IME_ACTION_SEARCH or EditorInfo.IME_FLAG_NO_FULLSCREEN
      addTextChangedListener(
        object : TextWatcher {
          override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
          override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
          override fun afterTextChanged(s: Editable?) {
            val text = s?.toString() ?: ""
            fadeClear(text.isNotEmpty())
            onText(text)
          }
        },
      )
      setOnEditorActionListener { _, _, _ ->
        hideKeyboard()
        onSubmit(text?.toString() ?: "")
        true
      }
    }
    clear.apply {
      setImageDrawable(icon("ic_t3_close", muted))
      scaleType = ImageView.ScaleType.CENTER
      contentDescription = "Clear search"
      alpha = 0f
      visibility = View.INVISIBLE
      setOnClickListener { field.setText("") }
    }
    val glyphSize = context.dp(20f)
    pill.addView(glyph, FrameLayout.LayoutParams(glyphSize, glyphSize, Gravity.CENTER_VERTICAL or Gravity.START).apply {
      marginStart = context.dp(14f)
    })
    pill.addView(field, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT).apply {
      marginStart = context.dp(46f)
      marginEnd = context.dp(44f)
    })
    pill.addView(clear, FrameLayout.LayoutParams(context.dp(40f), context.dp(40f), Gravity.CENTER_VERTICAL or Gravity.END))
    container.addView(back, FrameLayout.LayoutParams(context.dp(40f), context.dp(40f), Gravity.CENTER_VERTICAL or Gravity.START))
    container.addView(pill, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, context.dp(40f), Gravity.CENTER_VERTICAL).apply {
      marginStart = context.dp(48f)
      marginEnd = context.dp(12f)
    })
  }

  private fun icon(name: String, tint: Int): Drawable? {
    val id = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (id == 0) return null
    return context.getDrawable(id)?.mutate()?.apply { setTint(tint) }
  }

  private fun fadeClear(show: Boolean) {
    val shown = clear.visibility == View.VISIBLE && clear.alpha > 0f
    if (show == shown) return
    clear.animate().cancel()
    if (show) {
      clear.visibility = View.VISIBLE
      clear.scaleX = 0.6f
      clear.scaleY = 0.6f
      clear.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(150L).setInterpolator(emphasized).start()
    } else {
      clear.animate().alpha(0f).setDuration(100L).withEndAction { clear.visibility = View.INVISIBLE }.start()
    }
  }

  private fun boundsIn(view: View, ancestor: View): Rect {
    val a = IntArray(2)
    val b = IntArray(2)
    view.getLocationInWindow(a)
    ancestor.getLocationInWindow(b)
    return Rect(a[0] - b[0], a[1] - b[1], a[0] - b[0] + view.width, a[1] - b[1] + view.height)
  }

  private fun snapshot(): BitmapDrawable? {
    if (toolbar.width <= 0 || toolbar.height <= 0) return null
    val bitmap = Bitmap.createBitmap(toolbar.width, toolbar.height, Bitmap.Config.ARGB_8888)
    toolbar.draw(Canvas(bitmap))
    return BitmapDrawable(context.resources, bitmap).apply { setBounds(0, 0, toolbar.width, toolbar.height) }
  }

  /** Opens from [segment], the search button the field grows out of. */
  fun open(segment: View) {
    if (isOpen) return
    isOpen = true
    animator?.cancel()
    segmentBounds = boundsIn(segment, toolbar)
    leadingCenter = navigationButton(toolbar)?.takeIf { it.visibility == View.VISIBLE }?.let {
      boundsIn(it, toolbar).exactCenterX()
    }
    // The header as it was, kept to fade out now and back in when the field shrinks away.
    header?.bitmap?.recycle()
    header = snapshot()
    hidden = (0 until toolbar.childCount).map { toolbar.getChildAt(it) }.filter { it !== container }.map { it to it.visibility }
    for ((view, _) in hidden) view.visibility = View.GONE
    if (container.parent == null) {
      toolbar.addView(container, Toolbar.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    }
    // The back button lines up with the header's own leading button, which sits left of the
    // container's start inset, so neither may clip it.
    container.clipChildren = false
    toolbarClippedChildren = toolbar.clipChildren
    toolbar.clipChildren = false
    container.visibility = View.VISIBLE
    header?.let {
      it.alpha = 255
      toolbar.overlay.add(it)
    }
    field.setText("")
    clear.visibility = View.INVISIBLE
    clear.alpha = 0f
    setProgress(0f)
    container.post {
      animate(0f, 1f, 260L) { done -> if (done) header?.let { toolbar.overlay.remove(it) } }
      field.requestFocus()
      (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(field, 0)
    }
  }

  fun close() {
    if (!isOpen) return
    isOpen = false
    hideKeyboard()
    if (field.text.isNotEmpty()) field.setText("")
    header?.let {
      toolbar.overlay.remove(it)
      toolbar.overlay.add(it)
    }
    // The field shrinks back into the search segment over the header snapshot; the live header
    // returns only at the end, since laying it out again would squeeze the field.
    animate(1f, 0f, 220L) { done ->
      if (done) restore()
      onClosed()
    }
  }

  /** Fills the field as if typed, keeping the keyboard where it is. */
  fun setText(text: String) {
    if (!isOpen) return
    field.setText(text)
    field.setSelection(field.text.length)
  }

  /**
   * Drops the search at once, for a screen that goes away while it is open. The text goes with
   * the field, as it does in `close`: a list left filtered by a search nobody can see has no way out.
   */
  fun dismissNow() {
    if (!isOpen) return
    isOpen = false
    animator?.cancel()
    hideKeyboard()
    if (field.text.isNotEmpty()) field.setText("")
    restore()
  }

  private fun restore() {
    toolbar.clipChildren = toolbarClippedChildren
    for ((view, visibility) in hidden) view.visibility = visibility
    hidden = emptyList()
    (container.parent as? ViewGroup)?.removeView(container)
    header?.let {
      toolbar.overlay.remove(it)
      it.bitmap.recycle()
    }
    header = null
  }

  private fun hideKeyboard() {
    field.clearFocus()
    (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager)
      .hideSoftInputFromWindow(field.windowToken, 0)
  }

  private fun animate(from: Float, to: Float, duration: Long, end: (Boolean) -> Unit): ValueAnimator {
    animator?.cancel()
    var cancelled = false
    return ValueAnimator.ofFloat(from, to).apply {
      this.duration = duration
      interpolator = emphasized
      addUpdateListener { setProgress(it.animatedValue as Float) }
      addListener(
        object : AnimatorListenerAdapter() {
          override fun onAnimationCancel(animation: Animator) {
            cancelled = true
          }

          override fun onAnimationEnd(animation: Animator) {
            if (animator === animation) animator = null
            end(!cancelled)
          }
        },
      )
      animator = this
      start()
    }
  }

  // 0 is the search segment, 1 the open field.
  private fun setProgress(t: Float) {
    if (pill.width <= 0) return
    val pillInToolbar = boundsIn(pill, toolbar)
    val startLeft = segmentBounds.left - pillInToolbar.left
    val startRight = segmentBounds.right - pillInToolbar.left
    val left = (startLeft * (1f - t)).roundToInt()
    val right = (startRight + (pill.width - startRight) * t).roundToInt()
    pill.setSpan(left, right)
    // The glyph keeps to the pill's leading edge: centered in the segment, then inset in the field.
    val glyphSize = context.dp(20f)
    val startInset = ((startRight - startLeft) - glyphSize) / 2f
    val inset = startInset + (context.dp(14f) - startInset) * t
    glyph.translationX = left + inset - context.dp(14f)
    field.translationX = glyph.translationX
    glyph.setColorFilter(blend(palette.headerFg, palette.headerMuted, t))
    field.alpha = ((t - 0.6f) / 0.4f).coerceIn(0f, 1f)
    // With a leading button, the arrow appears in its place as the snapshot's button fades;
    // without one, it grows in.
    val leading = leadingCenter
    if (leading != null) {
      back.translationX = 0f
      back.translationX = leading - boundsIn(back, toolbar).exactCenterX()
      back.alpha = ((t - 0.15f) / 0.6f).coerceIn(0f, 1f)
      back.rotation = 0f
      back.scaleX = 1f
      back.scaleY = 1f
    } else {
      back.translationX = 0f
      back.rotation = 0f
      back.alpha = ((t - 0.2f) / 0.8f).coerceIn(0f, 1f)
      val scale = 0.6f + 0.4f * t
      back.scaleX = scale
      back.scaleY = scale
    }
    header?.alpha = ((1f - t / 0.45f).coerceIn(0f, 1f) * 255).toInt()
  }

  private fun blend(from: Int, to: Int, t: Float): Int {
    fun channel(shift: Int) = (((from shr shift) and 0xFF) * (1f - t) + ((to shr shift) and 0xFF) * t).roundToInt()
    return (channel(24) shl 24) or (channel(16) shl 16) or (channel(8) shl 8) or channel(0)
  }
}
