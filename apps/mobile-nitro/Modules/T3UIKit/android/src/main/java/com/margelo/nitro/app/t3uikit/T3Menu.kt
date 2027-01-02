package com.margelo.nitro.app.t3uikit

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupWindow
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.margelo.nitro.navigation.AndroidNavigationChrome
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** One row of a [T3Menu]. A row with [children] opens them as a submenu in place. */
internal data class T3MenuItem(
  val id: String,
  val title: String,
  val subtitle: String? = null,
  /** An SF Symbol name; rows whose symbol has an Android drawable show it before the title. */
  val systemImage: String? = null,
  val destructive: Boolean = false,
  val disabled: Boolean = false,
  val checked: Boolean = false,
  /** Toggles its check in place and leaves the menu open. */
  val keepsOpen: Boolean = false,
  val children: List<T3MenuSection> = emptyList(),
)

/** Rows drawn together, with an optional heading and a divider from the section above. */
internal data class T3MenuSection(val title: String? = null, val items: List<T3MenuItem>)

/**
 * The app's popup menu, themed from the chrome config like the rest of the native chrome: a
 * rounded card in the theme's grouped-card color, the checked row as an accent pill, the app
 * font, and submenus that slide in over their parent with a row back.
 */
internal class T3Menu private constructor(
  private val anchor: View,
  private val title: String?,
  private val gravity: Int,
  private val onSelect: (String) -> Unit,
  private val onDismiss: (() -> Unit)?,
  private val wrapsTitle: Boolean,
) {
  private val context: Context = anchor.context
  private val style = T3MenuStyle.resolve(context)
  private val density = context.resources.displayMetrics.density
  private fun dp(value: Float) = (value * density).roundToInt()

  private val shadowMargin = dp(14f)
  private val card = FrameLayout(context)
  private val root = object : FrameLayout(context) {
    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
      // The window is larger than the card so its shadow shows; a touch on that margin is outside.
      if (event.actionMasked == MotionEvent.ACTION_DOWN) dismiss()
      return true
    }
  }
  private val popup = PopupWindow(root, 0, 0, true)
  private val levels = ArrayList<View>()
  private var cardWidth = 0
  private var maxCardHeight = 0
  private var above = false
  private var dismissing = false
  private var heightAnimator: ValueAnimator? = null

  private fun show(sections: List<T3MenuSection>) {
    // Otherwise the keyboard returns to a page's field as the menu closes. A composer keeps it.
    anchor.rootView.findFocus()?.let(KeyboardInsetHostView::pageAround)?.releaseKeyboard()
    val display = Rect()
    anchor.getWindowVisibleDisplayFrame(display)
    val location = IntArray(2)
    anchor.getLocationInWindow(location)
    val edge = dp(8f)
    val gap = dp(4f)
    val maxWidth = min(dp(300f), display.width() - 2 * edge)

    val first = buildLevel(sections, header = title, submenu = false)
    // Every level is measured up front so the window can hold the largest one: first at its natural
    // width, so the card wraps its rows, then for its height at the width they share.
    val all = ArrayList<View>()
    fun collect(level: View, entries: List<T3MenuSection>) {
      all += level
      for (item in entries.flatMap { it.items }) {
        if (item.children.isNotEmpty()) collect(buildLevel(item.children, item.title, submenu = true), item.children)
      }
    }
    collect(first, sections)
    val unspecified = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
    cardWidth = all.maxOf { it.measure(unspecified, unspecified); it.measuredWidth }
      .coerceIn(min(dp(180f), maxWidth), maxWidth)
    val heights = all.map { measuredHeight(it) }
    val contentHeight = heights.max()
    val firstHeight = heights.first()

    val anchorTop = location[1]
    val anchorBottom = anchorTop + anchor.height
    val spaceBelow = display.bottom - anchorBottom - gap - edge
    val spaceAbove = anchorTop - display.top - gap - edge
    above = firstHeight > spaceBelow && spaceAbove > spaceBelow
    // Fits on neither side: it covers its row and uses the whole window, also over a keyboard.
    val bars = ViewCompat.getRootWindowInsets(anchor)?.getInsets(WindowInsetsCompat.Type.systemBars())
    val windowTop = max(display.top, bars?.top ?: 0) + edge
    val windowBottom = max(display.bottom, anchor.rootView.height - (bars?.bottom ?: 0)) - edge
    val covers = firstHeight > max(spaceBelow, spaceAbove)
    if (covers) above = false
    maxCardHeight =
      min(contentHeight, if (covers) windowBottom - windowTop else if (above) spaceAbove else spaceBelow)

    val anchorStart = location[0] + if (gravity == Gravity.START) 0 else anchor.width - cardWidth
    val x = anchorStart.coerceIn(display.left + edge, display.right - edge - cardWidth)
    val cardTop =
      when {
        covers -> min(anchorBottom + gap, windowBottom - maxCardHeight).coerceAtLeast(windowTop)
        above -> anchorTop - gap - maxCardHeight
        else -> anchorBottom + gap
      }

    card.background = GradientDrawable().apply {
      cornerRadius = dp(20f).toFloat()
      setColor(style.background)
    }
    // The hairline sits over the levels, which paint the card color edge to edge.
    if (style.dark) {
      card.foreground = GradientDrawable().apply {
        cornerRadius = dp(20f).toFloat()
        setStroke(dp(1f).coerceAtLeast(1), style.border)
      }
    }
    card.isClickable = true
    card.outlineProvider = ViewOutlineProvider.BACKGROUND
    card.clipToOutline = true
    card.elevation = dp(8f).toFloat()
    root.addView(
      card,
      FrameLayout.LayoutParams(cardWidth, min(firstHeight, maxCardHeight)).apply {
        setMargins(shadowMargin, shadowMargin, shadowMargin, shadowMargin)
        this.gravity = if (above) Gravity.BOTTOM else Gravity.TOP
      },
    )
    push(first, animate = false)

    popup.width = cardWidth + 2 * shadowMargin
    popup.height = maxCardHeight + 2 * shadowMargin
    popup.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    popup.isOutsideTouchable = true
    // Otherwise the keyboard closes, and the composer slides away from the menu it opened.
    popup.inputMethodMode = PopupWindow.INPUT_METHOD_NOT_NEEDED
    popup.isClippingEnabled = false
    popup.animationStyle = 0
    popup.setOnDismissListener {
      heightAnimator?.cancel()
      onDismiss?.invoke()
    }
    popup.showAtLocation(anchor, Gravity.NO_GRAVITY, x - shadowMargin, cardTop - shadowMargin)

    card.pivotX = if (gravity == Gravity.START) 0f else cardWidth.toFloat()
    val cardHeight = min(firstHeight, maxCardHeight)
    card.pivotY = if (above) cardHeight.toFloat() else (anchorBottom - cardTop).coerceIn(0, cardHeight).toFloat()
    card.alpha = 0f
    card.scaleX = 0.88f
    card.scaleY = 0.88f
    card.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(200).setInterpolator(EMPHASIZED).start()
  }

  fun dismiss() {
    if (dismissing) return
    dismissing = true
    card.animate().cancel()
    card.animate()
      .alpha(0f)
      .scaleX(0.95f)
      .scaleY(0.95f)
      .setDuration(120)
      .setInterpolator(EMPHASIZED_ACCELERATE)
      .withEndAction { runCatching { popup.dismiss() } }
      .start()
  }

  private fun select(item: T3MenuItem) {
    dismiss()
    onSelect(item.id)
  }

  // Levels stack in the card: a submenu slides in from the end over its parent, and back reverses.
  private fun push(level: View, animate: Boolean) {
    val previous = levels.lastOrNull()
    levels += level
    card.addView(level, FrameLayout.LayoutParams(cardWidth, ViewGroup.LayoutParams.MATCH_PARENT))
    if (!animate || previous == null) return
    level.translationX = cardWidth.toFloat()
    level.animate().translationX(0f).setDuration(260).setInterpolator(EMPHASIZED).start()
    previous.animate()
      .translationX(-cardWidth * 0.25f)
      .alpha(0f)
      .setDuration(260)
      .setInterpolator(EMPHASIZED)
      .withEndAction { previous.visibility = View.INVISIBLE }
      .start()
    resizeCard(level)
  }

  private fun pop() {
    if (levels.size < 2) return
    val top = levels.removeAt(levels.lastIndex)
    val previous = levels.last()
    previous.visibility = View.VISIBLE
    previous.animate().translationX(0f).alpha(1f).setDuration(240).setInterpolator(EMPHASIZED).start()
    top.animate()
      .translationX(cardWidth.toFloat())
      .setDuration(240)
      .setInterpolator(EMPHASIZED)
      .withEndAction { card.removeView(top) }
      .start()
    resizeCard(previous)
  }

  private fun measuredHeight(level: View): Int {
    level.measure(
      View.MeasureSpec.makeMeasureSpec(cardWidth, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
    )
    return level.measuredHeight
  }

  private fun resizeCard(level: View) {
    val target = min(measuredHeight(level), maxCardHeight)
    val params = card.layoutParams
    heightAnimator?.cancel()
    heightAnimator = ValueAnimator.ofInt(params.height, target).apply {
      duration = 260
      interpolator = EMPHASIZED
      addUpdateListener {
        params.height = it.animatedValue as Int
        card.layoutParams = params
      }
      start()
    }
  }

  private fun buildLevel(sections: List<T3MenuSection>, header: String?, submenu: Boolean): View {
    val list = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(6f), dp(6f), dp(6f), dp(6f))
    }
    // Icons only when every row has one: a few Android drawables among unmapped symbols read as noise.
    val rows = sections.flatMap { it.items }
    val showIcons = rows.isNotEmpty() && rows.all { menuIcon(it.systemImage) != null }
    if (submenu) {
      list.addView(backRow(header ?: ""))
      list.addView(divider())
    } else if (!header.isNullOrEmpty()) {
      list.addView(heading(header, wraps = wrapsTitle))
    }
    sections.forEachIndexed { index, section ->
      if (section.items.isEmpty()) return@forEachIndexed
      if (index > 0 && list.childCount > 0) list.addView(divider())
      section.title?.takeIf { it.isNotEmpty() }?.let { list.addView(heading(it)) }
      for (item in section.items) list.addView(row(item, showIcons))
    }
    return ScrollView(context).apply {
      // Opaque, so the level a submenu slides over doesn't show through it.
      setBackgroundColor(style.background)
      isVerticalScrollBarEnabled = false
      overScrollMode = View.OVER_SCROLL_NEVER
      addView(list)
    }
  }

  private fun row(item: T3MenuItem, showIcon: Boolean): View {
    var checked = item.checked
    val pill = !item.keepsOpen
    val row = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(48f)
      setPadding(dp(12f), dp(8f), dp(12f), dp(8f))
      isEnabled = !item.disabled
      alpha = if (item.disabled) 0.38f else 1f
      contentDescription = item.title
    }
    val icon = ImageView(context)
    val titleView = text(item.title, 16f, style.foreground, medium = false).apply {
      maxLines = 2
      ellipsize = TextUtils.TruncateAt.END
    }
    val trailing = ImageView(context)
    fun paint() {
      val color = when {
        item.destructive -> style.danger
        checked -> style.accent
        else -> style.foreground
      }
      titleView.setTextColor(color)
      icon.imageTintList = ColorStateList.valueOf(if (item.destructive) style.danger else if (checked) style.accent else style.muted)
      row.background = rowBackground(checked && pill)
      row.isSelected = checked
      when {
        item.children.isNotEmpty() -> {
          trailing.setImageDrawable(drawable("ic_pierre_chevron_flat"))
          trailing.rotation = 0f
          trailing.imageTintList = ColorStateList.valueOf(style.muted)
          trailing.visibility = View.VISIBLE
        }
        checked -> {
          trailing.setImageDrawable(drawable("ic_pierre_check"))
          trailing.rotation = 0f
          trailing.imageTintList = ColorStateList.valueOf(style.accent)
          trailing.visibility = View.VISIBLE
        }
        else -> trailing.visibility = if (item.keepsOpen) View.INVISIBLE else View.GONE
      }
    }
    if (showIcon) {
      icon.setImageDrawable(menuIcon(item.systemImage)?.let(::drawable))
      row.addView(icon, iconParams(20f, start = 0f, end = 12f))
    }
    val labels = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    labels.addView(titleView)
    item.subtitle?.takeIf { it.isNotEmpty() }?.let {
      labels.addView(
        text(it, 13f, style.muted, medium = false).apply {
          maxLines = 2
          ellipsize = TextUtils.TruncateAt.END
          setPadding(0, dp(1f), 0, 0)
        },
      )
    }
    row.addView(labels, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    row.addView(trailing, iconParams(20f, start = 12f, end = 0f))
    paint()
    if (!item.disabled) {
      row.setOnClickListener {
        when {
          dismissing -> Unit
          item.children.isNotEmpty() -> push(buildLevel(item.children, item.title, submenu = true), animate = true)
          item.keepsOpen -> {
            checked = !checked
            paint()
            onSelect(item.id)
          }
          else -> select(item)
        }
      }
    }
    return row
  }

  private fun backRow(label: String): View {
    val row = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(44f)
      setPadding(dp(8f), dp(6f), dp(12f), dp(6f))
      background = rowBackground(false)
      contentDescription = label
      setOnClickListener { if (!dismissing) pop() }
    }
    row.addView(
      ImageView(context).apply {
        setImageDrawable(drawable("ic_pierre_chevron_flat"))
        rotation = 180f
        imageTintList = ColorStateList.valueOf(style.muted)
      },
      iconParams(20f, start = 0f, end = 8f),
    )
    row.addView(
      text(label, 15f, style.foreground, medium = true).apply {
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
      },
      LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
    )
    return row
  }

  // Pierre drawables keep a margin around their 24 grid for badges that overflow it, so the view
  // is that much larger and the margins take it back: the glyph lands where a [glyph]dp box would.
  private fun iconParams(glyph: Float, start: Float, end: Float): LinearLayout.LayoutParams {
    val pad = glyph * ICON_PAD / 24f
    return LinearLayout.LayoutParams(dp(glyph + 2 * pad), dp(glyph + 2 * pad)).apply {
      marginStart = dp(start - pad)
      marginEnd = dp(end - pad)
    }
  }

  private fun heading(label: String, wraps: Boolean = false): View =
    text(label, 13f, style.muted, medium = true).apply {
      if (!wraps) {
        maxLines = 2
        ellipsize = TextUtils.TruncateAt.END
      }
      setPadding(dp(12f), dp(8f), dp(12f), dp(4f))
    }

  private fun divider(): View =
    View(context).apply {
      setBackgroundColor(style.border)
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1f).coerceAtLeast(1)).apply {
        setMargins(dp(12f), dp(6f), dp(12f), dp(6f))
      }
    }

  private fun text(value: String, size: Float, color: Int, medium: Boolean): TextView =
    TextView(context).apply {
      text = value
      setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
      setTextColor(color)
      typeface = style.typeface(context, medium)
      includeFontPadding = false
    }

  private fun rowBackground(selected: Boolean): Drawable {
    val radius = dp(14f).toFloat()
    val fill = GradientDrawable().apply {
      cornerRadius = radius
      setColor(if (selected) style.accentBackground else Color.TRANSPARENT)
    }
    val mask = GradientDrawable().apply {
      cornerRadius = radius
      setColor(Color.WHITE)
    }
    return RippleDrawable(ColorStateList.valueOf(style.pressed), fill, mask)
  }

  private fun drawable(name: String): Drawable? {
    val id = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (id == 0) return null
    return context.resources.getDrawable(id, context.theme)?.mutate()
  }

  companion object {
    private val EMPHASIZED = PathInterpolator(0.2f, 0f, 0f, 1f)
    /** scripts/pierre-symbols.ts's PAD: the viewport margin around each Pierre icon's 24 grid. */
    private const val ICON_PAD = 3f
    private val EMPHASIZED_ACCELERATE = PathInterpolator(0.3f, 0f, 0.8f, 0.15f)

    /** Opens [sections] under [anchor], above it, or over it when neither side has the room. */
    fun show(
      anchor: View,
      sections: List<T3MenuSection>,
      title: String? = null,
      gravity: Int = Gravity.START,
      onDismiss: (() -> Unit)? = null,
      wrapsTitle: Boolean = false,
      onSelect: (String) -> Unit,
    ): T3Menu? {
      if (sections.all { it.items.isEmpty() } || anchor.windowToken == null) return null
      val menu = T3Menu(anchor, title?.takeIf { it.isNotEmpty() }, gravity, onSelect, onDismiss, wrapsTitle)
      menu.show(sections)
      return menu
    }

    /** Sections from flat rows that name their section, in first-seen order. */
    fun <T> sectioned(
      rows: List<T>,
      section: (T) -> String,
      titled: Boolean,
      item: (T) -> T3MenuItem,
    ): List<T3MenuSection> {
      val order = LinkedHashMap<String, MutableList<T3MenuItem>>()
      for (row in rows) order.getOrPut(section(row)) { ArrayList() } += item(row)
      return order.map { (name, items) ->
        T3MenuSection(if (titled && order.size > 1 && name.isNotEmpty()) name else null, items)
      }
    }

    /** A tree from rows that name their parent by id, as ContextMenuView's items do. */
    fun <T> tree(
      rows: List<T>,
      id: (T) -> String,
      parent: (T) -> String,
      item: (T, List<T3MenuSection>) -> T3MenuItem,
    ): List<T3MenuSection> {
      val byParent = rows.groupBy(parent)
      fun level(parentId: String): List<T3MenuSection> {
        val children = byParent[parentId].orEmpty().filter { id(it) != parentId }
        if (children.isEmpty()) return emptyList()
        return listOf(
          T3MenuSection(
            items = children.map { row ->
              val key = id(row)
              item(row, if (key.isEmpty()) emptyList() else level(key))
            },
          ),
        )
      }
      return level("")
    }

    /** The Pierre drawable for an SF Symbol name; names without one draw no icon. */
    fun menuIcon(systemImage: String?): String? {
      val name = systemImage?.takeIf { it.isNotEmpty() } ?: return null
      return PIERRE_SYMBOLS[name] ?: PIERRE_SYMBOLS[name.removeSuffix(".fill")]
    }
  }
}

/** Menu colors and fonts from the theme's chrome config, with the navigation palette as fallback. */
internal object T3MenuStyle {
  class Resolved(
    val dark: Boolean,
    val background: Int,
    val foreground: Int,
    val muted: Int,
    val accent: Int,
    val accentBackground: Int,
    val danger: Int,
    val border: Int,
    val pressed: Int,
    private val font: String?,
    private val fontMedium: String?,
  ) {
    fun typeface(context: Context, medium: Boolean): Typeface {
      val asset = if (medium) fontMedium ?: font else font
      asset?.let { loadFontAsset(context, it) }?.let { return it }
      return if (medium) Typeface.create("sans-serif-medium", Typeface.NORMAL) else Typeface.DEFAULT
    }
  }

  @Volatile private var configured: Resolved? = null

  fun update(json: JSONObject) {
    fun color(key: String): Int? =
      json.optString(key).takeIf { it.isNotEmpty() }?.let(HybridComposerEditorView::parseColor)
    val background = color("menuBg") ?: return
    configured = Resolved(
      dark = json.optBoolean("dark"),
      background = background,
      foreground = color("menuFg") ?: return,
      muted = color("menuMuted") ?: return,
      accent = color("menuAccent") ?: return,
      accentBackground = color("menuAccentBg") ?: return,
      danger = color("menuDanger") ?: return,
      border = color("menuBorder") ?: return,
      pressed = color("menuPressed") ?: return,
      font = json.optString("uiFont").takeIf { it.isNotEmpty() },
      fontMedium = json.optString("uiFontMedium").takeIf { it.isNotEmpty() },
    )
  }

  fun resolve(context: Context): Resolved {
    configured?.let { return it }
    val palette = AndroidNavigationChrome.paletteFor(context)
    val background = liftColor(palette.screenBg, palette.headerFg, if (palette.dark) 0.08f else 0f)
    return Resolved(
      dark = palette.dark,
      background = if (palette.dark) background else Color.WHITE,
      foreground = palette.headerFg,
      muted = palette.headerMuted,
      accent = palette.actionBg,
      accentBackground = (palette.actionBg and 0x00FFFFFF) or (0x29 shl 24),
      danger = if (palette.dark) 0xFFF87171.toInt() else 0xFFDC2626.toInt(),
      border = palette.borderColor,
      pressed = (palette.headerFg and 0x00FFFFFF) or (0x1A shl 24),
      font = null,
      fontMedium = null,
    )
  }
}

/** A filter menu's rows: those sharing a `group` form one section, titled when there are several. */
internal fun filterMenuSections(filters: List<NavigationFilter>): List<T3MenuSection> =
  T3Menu.sectioned(filters, { it.group }, titled = true) { filter ->
    T3MenuItem(
      id = filter.id,
      title = filter.title,
      subtitle = filter.subtitle,
      systemImage = filter.systemImage,
      destructive = filter.destructive == true,
      disabled = filter.disabled == true,
      checked = filter.on,
      keepsOpen = filter.keepsMenuOpen == true,
    )
  }

/** ContextMenuView's rows: an item that others name as `parent` opens them as a submenu. */
internal fun contextMenuSections(entries: List<MenuItem>): List<T3MenuSection> =
  T3Menu.tree(entries, { it.id }, { it.parent }) { entry, children ->
    T3MenuItem(
      id = entry.id,
      title = entry.title,
      subtitle = entry.subtitle,
      systemImage = entry.systemImage,
      destructive = entry.destructive,
      disabled = entry.disabled,
      checked = entry.on,
      keepsOpen = entry.keepsMenuOpen == true,
      children = children,
    )
  }

/**
 * Material feedback for an invisible menu trigger laid over a view drawn in JS: a ripple while
 * pressed and a held state layer while its menu is open, both clipped to the parent's rounded
 * outline so a pill chip or a card row gets its own shape.
 */
internal class MenuTriggerFeedback(private val view: View) {
  private val palette get() = AndroidNavigationChrome.paletteFor(view.context)
  private val stateLayer = GradientDrawable()
  private val mask = GradientDrawable().apply { setColor(Color.WHITE) }
  private val ripple = RippleDrawable(ColorStateList.valueOf(Color.TRANSPARENT), stateLayer, mask)
  val drawable: Drawable get() = ripple

  var open = false
    set(value) {
      field = value
      paint()
    }

  init {
    // Nitro UI owns a view's outline and clipping, so the drawables carry the shape themselves: the
    // trigger fills its parent, whose rounded corners (a pill chip, a card row) they take on.
    view.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
      val radius = parentCornerRadius(v)
      mask.cornerRadius = radius
      stateLayer.cornerRadius = radius
    }
    paint()
  }

  // Nitro UI draws a view's rounded corners with a GradientDrawable background, possibly layered.
  private fun parentCornerRadius(target: View): Float {
    fun radius(drawable: Drawable?): Float? = when (drawable) {
      is GradientDrawable -> drawable.cornerRadius
      is android.graphics.drawable.LayerDrawable ->
        (0 until drawable.numberOfLayers).firstNotNullOfOrNull { radius(drawable.getDrawable(it)) }
      else -> null
    }
    val parent = target.parent as? View ?: return 0f
    return (radius(parent.background) ?: 0f).coerceAtMost(minOf(target.width, target.height) / 2f)
  }

  private fun overlay(alpha: Int): Int = (palette.headerFg and 0x00FFFFFF) or (alpha shl 24)

  private fun paint() {
    ripple.setColor(ColorStateList.valueOf(overlay(0x29)))
    stateLayer.setColor(if (open) overlay(0x1F) else Color.TRANSPARENT)
  }
}
