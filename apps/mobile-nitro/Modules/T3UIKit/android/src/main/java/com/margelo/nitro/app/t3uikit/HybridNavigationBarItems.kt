package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toolbar
import androidx.activity.OnBackPressedCallback
import androidx.fragment.app.FragmentActivity
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.util.WeakHashMap
import kotlin.math.roundToInt

// Configures the hosting NavigationStack's native Android Toolbar (brand title, dropdown switcher,
// connection status, subtitle, search, filter menu, actions, and overflow menu).
class HybridNavigationBarItems
private constructor(
  override val nativeState: ViewState,
) : HybridNavigationBarItemsSpec(), NativeView, ViewOperations by nativeState, ActivityAttachment {
  private var dirty = true

  override var searchPlaceholder: String? = null
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var filters: Array<NavigationFilter> = emptyArray()
    set(value) {
      field = value
      dirty = true
    }

  override var actions: Array<NavigationAction> = emptyArray()
    set(value) {
      field = value
      dirty = true
    }

  override var menuItems: Array<NavigationMenuItem> = emptyArray()
    set(value) {
      field = value
      dirty = true
    }

  override var menuTitle: String? = null
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var leadingTitle: String? = null
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var leadingTitleBrand: Boolean = false
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var leadingSubtitle: String? = null
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var titleMenu: Array<NavigationFilter> = emptyArray()
    set(value) {
      field = value
      dirty = true
    }

  // Android places Compose in the floating FAB or Material NavigationRail, never in the top header.
  override var railCompose: Boolean = false
  override var materialBackground: Boolean = false
  override var minimization: String = "never"

  override var statusTitle: String? = null
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  override var statusProgress: Boolean = false
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

  // Android's status title draws no symbol, only the spinner.
  override var statusSymbol: String = ""
  override var statusColor: String = ""
  override var statusIconColor: String = ""

  private var onTitleMenuSelected: Callback<(id: String) -> Unit>? = null
  private var onSearchTextChanged: Callback<(text: String) -> Unit>? = null
  private var onSearchActiveChanged: Callback<(active: Boolean) -> Unit>? = null
  private var onFilterSelected: Callback<(id: String) -> Unit>? = null
  private var onActionSelected: Callback<(id: String) -> Unit>? = null
  private var onStatusTitlePressed: Callback<() -> Unit>? = null
  private var configuredToolbar: Toolbar? = null
  private var lastStructuralSignature: String? = null
  private var lastButtonMenuSignature: String? = null
  private var buttonMenu: T3Menu? = null
  private var lastTitleSignature: String? = null
  private var wasShown = false
  // A plain Toolbar has no action bar to collapse an open search on back, so this does.
  private var searchBack: OnBackPressedCallback? = null

  private val chromeListener: () -> Unit = {
    lastStructuralSignature = null
    lastButtonMenuSignature = null
    lastTitleSignature = null
    applyToToolbar()
  }

  private val titleGuardListener = ViewTreeObserver.OnPreDrawListener {
    val shown = isHostFragmentVisible()
    if (shown && !wasShown) {
      wasShown = true
      lastStructuralSignature = null
      lastButtonMenuSignature = null
      lastTitleSignature = null
      applyToToolbar()
    } else if (!shown && wasShown) {
      clearToolbar()
    } else if (shown) {
      val toolbar = configuredToolbar
      if (toolbar != null && !usesCustomTitleView()) {
        val expected = leadingTitle
        if (!expected.isNullOrEmpty() && toolbar.title?.toString() != expected) {
          toolbar.title = expected
        }
        val expectedSub = leadingSubtitle
        if (toolbar.subtitle?.toString() != expectedSub) {
          toolbar.subtitle = expectedSub
        }
      }
    }
    true
  }

  private fun usesCustomTitleView(): Boolean =
    !statusTitle.isNullOrEmpty() || leadingTitleBrand || titleMenu.isNotEmpty()

  private fun isHostFragmentVisible(): Boolean {
    if (!nativeState.view.isAttachedToWindow) return false
    var current = nativeState.view.parent
    while (current is View) {
      if (current.visibility != View.VISIBLE) return false
      current = current.parent
    }
    return true
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    configuredToolbar = null
    lastStructuralSignature = null
    lastButtonMenuSignature = null
    lastTitleSignature = null
    nativeState.view.post {
      applyToToolbar()
      AndroidNavigationChrome.applyWindowChrome(activity)
    }
  }

  override fun onActivityDetached() {
    configuredToolbar = null
    lastStructuralSignature = null
    lastButtonMenuSignature = null
    lastTitleSignature = null
  }

  override fun setOnTitleMenuSelected(listener: Callback<(id: String) -> Unit>?) {
    onTitleMenuSelected = listener
  }

  override fun setOnSearchTextChanged(listener: Callback<(text: String) -> Unit>?) {
    onSearchTextChanged = listener
  }

  override fun setOnSearchActiveChanged(listener: Callback<(active: Boolean) -> Unit>?) {
    onSearchActiveChanged = listener
  }

  override fun setSearchText(text: String) {
    val toolbar = configuredToolbar ?: return
    searchByToolbar[toolbar]?.setText(text)
  }

  override fun setOnFilterSelected(listener: Callback<(id: String) -> Unit>?) {
    onFilterSelected = listener
  }

  override fun setOnActionSelected(listener: Callback<(id: String) -> Unit>?) {
    onActionSelected = listener
  }

  override fun setOnStatusTitlePressed(listener: Callback<() -> Unit>?) {
    onStatusTitlePressed = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (dirty) {
      dirty = false
      applyToToolbar()
    }
  }

  private fun findHostingToolbar(): Toolbar? {
    var current = nativeState.view.parent
    while (current is ViewGroup) {
      if (current is LinearLayout && current.childCount > 0) {
        val first = current.getChildAt(0)
        if (first is Toolbar) return first
      }
      current = current.parent
    }
    return null
  }

  private fun tintedIcon(context: Context, name: String, tint: Int): Drawable? {
    val id = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (id == 0) return null
    return context.resources.getDrawable(id, context.theme)?.mutate()?.apply {
      setTint(tint)
    }
  }

  // apps/mobile's AndroidAnchoredMenu: the menu's name, then rows that keep their second line.
  private fun showButtonMenu(anchor: View, action: NavigationAction) {
    val rows = menuItems.filter { it.id.startsWith(action.id + ":") }
    if (rows.isEmpty()) return
    val items = rows.map { row ->
      T3MenuItem(
        id = row.id.removePrefix(action.id + ":"),
        title = row.title,
        subtitle = row.subtitle,
        systemImage = row.systemImage,
        destructive = row.destructive,
        disabled = row.disabled,
        checked = row.on,
      )
    }
    buttonMenu?.dismiss()
    var shown: T3Menu? = null
    shown = T3Menu.show(
      anchor,
      listOf(T3MenuSection(items = items)),
      title = action.title,
      gravity = Gravity.END,
      onDismiss = { if (buttonMenu === shown) buttonMenu = null },
    ) { id ->
      onActionSelected?.callAndForget(id)
    }
    buttonMenu = shown
  }

  private fun removeCustomTitleView(toolbar: Toolbar) {
    for (i in toolbar.childCount - 1 downTo 0) {
      if (toolbar.getChildAt(i).tag == CUSTOM_TITLE_TAG) {
        toolbar.removeViewAt(i)
      }
    }
  }

  private fun dp(context: Context, value: Float): Int =
    (value * context.resources.displayMetrics.density).roundToInt()

  private fun buildBrandTitleView(
    context: Context,
    palette: AndroidNavigationChrome.Palette,
  ): View {
    val row = LinearLayout(context).apply {
      tag = CUSTOM_TITLE_TAG
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      contentDescription = "T3 Code"
    }
    val wordmarkId = context.resources.getIdentifier("ic_t3_wordmark", "drawable", context.packageName)
    if (wordmarkId != 0) {
      val mark = ImageView(context).apply {
        setImageResource(wordmarkId)
        setColorFilter(palette.headerFg)
        scaleType = ImageView.ScaleType.FIT_CENTER
      }
      row.addView(mark, LinearLayout.LayoutParams(dp(context, 25f), dp(context, 15f)))
    }
    val codeLabel = TextView(context).apply {
      text = "Code"
      setTextColor(palette.headerMuted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 21f)
      typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
      letterSpacing = -0.024f
      maxLines = 1
    }
    row.addView(
      codeLabel,
      LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      ).apply { marginStart = dp(context, 5.25f) },
    )
    val badge = TextView(context).apply {
      text = "BETA"
      setTextColor(palette.headerMuted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 9f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = 0.1f
      maxLines = 1
      setPadding(dp(context, 5.25f), dp(context, 1.75f), dp(context, 5.25f), dp(context, 1.75f))
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(context, 99f).toFloat()
        setColor(palette.subtleBg)
      }
    }
    row.addView(
      badge,
      LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      ).apply { marginStart = dp(context, 5.25f) },
    )
    return row
  }

  private fun buildStatusTitleView(
    context: Context,
    palette: AndroidNavigationChrome.Palette,
    label: String,
    progress: Boolean,
  ): View {
    val row = LinearLayout(context).apply {
      tag = CUSTOM_TITLE_TAG
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      contentDescription = label
      setOnClickListener { onStatusTitlePressed?.callAndForget() }
    }
    if (progress) {
      val spinner = ProgressBar(context, null, android.R.attr.progressBarStyleSmall).apply {
        indeterminateTintList = ColorStateList.valueOf(palette.headerMuted)
      }
      row.addView(spinner, LinearLayout.LayoutParams(dp(context, 18f), dp(context, 18f)))
    }
    val text = TextView(context).apply {
      this.text = label
      setTextColor(palette.headerMuted)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    row.addView(
      text,
      LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      ).apply { if (progress) marginStart = dp(context, 7f) },
    )
    return row
  }

  private fun buildTitleDropdownView(
    context: Context,
    palette: AndroidNavigationChrome.Palette,
    label: String,
  ): View {
    val subtitle = leadingSubtitle
    val row = LinearLayout(context).apply {
      tag = CUSTOM_TITLE_TAG
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      contentDescription = when (subtitle) {
        null -> "$label, switch list"
        "" -> label
        else -> "$label, $subtitle"
      }
      setPadding(0, dp(context, 6f), dp(context, 8f), dp(context, 6f))
      setOnClickListener { anchor ->
        T3Menu.show(anchor, filterMenuSections(titleMenu.toList())) { id ->
          onTitleMenuSelected?.callAndForget(id)
        }
      }
    }
    val text = TextView(context).apply {
      this.text = label
      setTextColor(palette.headerFg)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
      typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
      letterSpacing = -0.02f
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
    }
    if (subtitle == null) {
      row.addView(text)
    } else {
      text.typeface = Typeface.create("sans-serif", Typeface.NORMAL)
      text.letterSpacing = 0f
      val titles = if (subtitle.isEmpty()) text else LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        addView(text)
        addView(
          TextView(context).apply {
            this.text = subtitle
            setTextColor(palette.headerMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
          },
        )
      }
      row.addView(
        titles,
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
      )
    }
    val chevronId = context.resources.getIdentifier("ic_t3_chevron_down", "drawable", context.packageName)
    if (chevronId != 0) {
      val chevron = ImageView(context).apply {
        setImageResource(chevronId)
        setColorFilter(palette.headerMuted)
      }
      row.addView(
        chevron,
        LinearLayout.LayoutParams(dp(context, 18f), dp(context, 18f)).apply {
          marginStart = dp(context, 4f)
        },
      )
    }
    return row
  }

  private fun styleToolbar(toolbar: Toolbar, palette: AndroidNavigationChrome.Palette) {
    val headerBg = AndroidNavigationChrome.headerBackground(toolbar, palette)
    toolbar.setBackgroundColor(headerBg)
    toolbar.setTitleTextColor(palette.headerFg)
    toolbar.setSubtitleTextColor(palette.headerMuted)
    toolbar.navigationIcon?.mutate()?.setTint(palette.headerFg)
    toolbar.overflowIcon = tintedIcon(toolbar.context, "ic_t3_more", palette.headerFg) ?: toolbar.overflowIcon
    (toolbar.parent as? View)?.setBackgroundColor(headerBg)
    for (i in 0 until toolbar.childCount) {
      val child = toolbar.getChildAt(i)
      if (child is TextView && child.tag != CUSTOM_TITLE_TAG) {
        if (!toolbar.subtitle.isNullOrEmpty() && child.text == toolbar.subtitle) {
          child.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
          child.typeface = Typeface.create("sans-serif", Typeface.NORMAL)
          child.setTextColor(palette.headerMuted)
        } else if (child.text == toolbar.title) {
          child.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
          child.typeface = Typeface.create("sans-serif", Typeface.NORMAL)
          child.setTextColor(palette.headerFg)
        }
      }
    }
  }

  private fun openSearch(toolbar: Toolbar, segment: View, palette: AndroidNavigationChrome.Palette) {
    if (searchByToolbar[toolbar]?.isOpen == true) return
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    lateinit var opened: ToolbarSearch
    opened = ToolbarSearch(
      toolbar,
      palette,
      searchPlaceholder ?: "",
      onText = { onSearchTextChanged?.callAndForget(it) },
      onClosed = { onSearchClosed(toolbar, opened) },
    )
    searchByToolbar[toolbar] = opened
    searchBack?.remove()
    searchBack = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        opened.close()
      }
    }.also { activity.onBackPressedDispatcher.addCallback(it) }
    opened.open(segment)
    onSearchActiveChanged?.callAndForget(true)
    toolbar.post { if (opened.isOpen) AndroidNavigationChrome.setSearchActive(true) }
  }

  private fun onSearchClosed(toolbar: Toolbar, closed: ToolbarSearch) {
    if (searchByToolbar[toolbar] !== closed) return
    searchByToolbar.remove(toolbar)
    searchBack?.remove()
    searchBack = null
    onSearchActiveChanged?.callAndForget(false)
    // The header rebuilds itself from the chrome listener once it is no longer searching.
    AndroidNavigationChrome.setSearchActive(false)
  }

  private fun dismissSearch(toolbar: Toolbar) {
    val open = searchByToolbar.remove(toolbar) ?: return
    open.dismissNow()
    searchBack?.remove()
    searchBack = null
    onSearchActiveChanged?.callAndForget(false)
    AndroidNavigationChrome.setSearchActive(false)
  }

  private fun isFilterCustomized(): Boolean {
    if (filters.isEmpty()) return false
    val firstByGroup = HashSet<String>()
    for (filter in filters) {
      val isFirstInGroup = firstByGroup.add(filter.group)
      if (!isFirstInGroup && filter.on) return true
    }
    return false
  }

  private fun clearToolbar() {
    buttonMenu?.dismiss()
    buttonMenu = null
    val toolbar = configuredToolbar ?: return
    configuredToolbar = null
    lastStructuralSignature = null
    lastButtonMenuSignature = null
    lastTitleSignature = null
    wasShown = false
    if (activeOwnerByToolbar[toolbar] === this) {
      activeOwnerByToolbar.remove(toolbar)
      removeCustomTitleView(toolbar)
      toolbar.subtitle = null
      dismissSearch(toolbar)
      toolbar.menu.clear()
      toolbar.setOnMenuItemClickListener(null)
      toolbar.setOnClickListener(null)
    }
  }

  private fun applyToToolbar() {
    if (!isHostFragmentVisible()) return
    val toolbar = findHostingToolbar() ?: return
    // Rebuilding the header under an open search would tear it out, whichever screen's items ask;
    // the search's close notifies the chrome listeners, so they catch up then.
    if (searchByToolbar[toolbar]?.isOpen == true) return
    if (configuredToolbar != null && configuredToolbar !== toolbar) {
      clearToolbar()
    }
    configuredToolbar = toolbar
    wasShown = true
    activeOwnerByToolbar[toolbar] = this
    val palette = AndroidNavigationChrome.paletteFor(toolbar.context)

    val titleSig = buildString {
      append(palette.headerBg).append('|').append(palette.headerFg).append('|')
      append(palette.headerMuted).append('|').append(palette.subtleBg).append('|')
      append(statusTitle ?: "").append('|').append(statusProgress).append('|')
      append(leadingTitleBrand).append('|').append(leadingTitle ?: "").append('|')
      append(leadingSubtitle ?: "").append('|')
      titleMenu.forEach { append(it.id).append(':').append(it.on).append(',') }
    }
    if (titleSig != lastTitleSignature) {
      lastTitleSignature = titleSig
      removeCustomTitleView(toolbar)
      toolbar.setOnClickListener(null)
      val status = statusTitle
      when {
        !status.isNullOrEmpty() -> {
          toolbar.title = ""
          toolbar.subtitle = null
          toolbar.addView(
            buildStatusTitleView(toolbar.context, palette, status, statusProgress),
            Toolbar.LayoutParams(
              ViewGroup.LayoutParams.WRAP_CONTENT,
              ViewGroup.LayoutParams.WRAP_CONTENT,
              Gravity.CENTER_VERTICAL or Gravity.START,
            ),
          )
        }
        leadingTitleBrand -> {
          toolbar.title = ""
          toolbar.subtitle = null
          toolbar.addView(
            buildBrandTitleView(toolbar.context, palette),
            Toolbar.LayoutParams(
              ViewGroup.LayoutParams.WRAP_CONTENT,
              ViewGroup.LayoutParams.WRAP_CONTENT,
              Gravity.CENTER_VERTICAL or Gravity.START,
            ),
          )
        }
        titleMenu.isNotEmpty() -> {
          toolbar.title = ""
          toolbar.subtitle = null
          toolbar.addView(
            buildTitleDropdownView(toolbar.context, palette, leadingTitle ?: ""),
            Toolbar.LayoutParams(
              ViewGroup.LayoutParams.WRAP_CONTENT,
              ViewGroup.LayoutParams.WRAP_CONTENT,
              Gravity.CENTER_VERTICAL or Gravity.START,
            ),
          )
        }
        else -> {
          if (!leadingTitle.isNullOrEmpty()) {
            toolbar.title = leadingTitle
          }
          toolbar.subtitle = leadingSubtitle
        }
      }
    }
    styleToolbar(toolbar, palette)

    val iconTint = palette.headerFg
    val filterCustomized = isFilterCustomized()
    val hasFilters = filters.isNotEmpty()
    val hasOverflow = menuItems.any { !it.id.startsWith(BUTTON_MENU_PREFIX) }
    val buttonMenuSignature = buildString {
      menuItems.forEach {
        if (it.id.startsWith(BUTTON_MENU_PREFIX)) {
          append('|').append(it.id).append(':').append(it.title).append(':')
          append(it.subtitle ?: "").append(':').append(it.systemImage ?: "").append(':')
          append(it.on).append(':').append(it.disabled == true).append(':')
          append(it.destructive == true)
        }
      }
    }
    if (buttonMenuSignature != lastButtonMenuSignature) {
      lastButtonMenuSignature = buttonMenuSignature
      buttonMenu?.dismiss()
      buttonMenu = null
    }

    val structuralSignature = buildString {
      append(iconTint).append('|').append(palette.headerBg).append('|')
      append(palette.screenBg).append('|').append(palette.dark).append('|')
      append(searchPlaceholder ?: "").append('|')
      append(hasFilters).append('|').append(filterCustomized).append('|')
      actions.forEach {
        append(it.id).append(':').append(it.title).append(':').append(it.systemImage).append(':')
        append(it.tintColor ?: "").append(':').append(it.accessibilityLabel ?: "").append(',')
      }
      append('|').append(hasOverflow)
    }
    if (structuralSignature == lastStructuralSignature) return
    lastStructuralSignature = structuralSignature
    buttonMenu?.dismiss()
    buttonMenu = null

    val menu = toolbar.menu
    menu.clear()

    // Claude's header: every action in one split button, search first and the overflow last.
    val context = toolbar.context
    val group = SplitButtonGroup(context, palette)
    val searchText = searchPlaceholder
    if (searchText != null) {
      tintedIcon(context, "ic_t3_search", iconTint)?.let { icon ->
        group.addIcon(icon, searchText) { segment -> openSearch(toolbar, segment, palette) }
      }
    }
    val (closing, leading) = actions.partition { it.id == "inspector-close" || it.id == "__inspector_close__" }
    fun addAction(action: NavigationAction) {
      val onPress: (View) -> Unit = { segment ->
        if (action.id.startsWith(BUTTON_MENU_PREFIX)) {
          showButtonMenu(segment, action)
        } else {
          onActionSelected?.callAndForget(action.id)
        }
      }
      val actionTint = parseCssColor(action.tintColor) ?: iconTint
      val label = action.accessibilityLabel?.takeIf { it.isNotEmpty() } ?: action.title
      val icon = actionIconName(action.systemImage)?.let { tintedIcon(context, it, actionTint) }
      if (icon != null) {
        group.addIcon(icon, label, onPress)
      } else {
        group.addText(action.title, label = label, textColor = actionTint, onClick = onPress)
      }
    }
    leading.forEach(::addAction)
    if (hasFilters) {
      val filterIconName = if (filterCustomized) "ic_t3_filter_filled" else "ic_t3_filter"
      tintedIcon(context, filterIconName, iconTint)?.let { icon ->
        group.addIcon(icon, "Filter") { segment ->
          T3Menu.show(segment, filterMenuSections(filters.toList()), gravity = Gravity.END) { id ->
            onFilterSelected?.callAndForget(id)
          }
        }
      }
    }
    closing.forEach(::addAction)
    // A button menu's rows open from its own button, not the overflow.
    if (hasOverflow) {
      tintedIcon(context, "ic_t3_more", iconTint)?.let { icon ->
        group.addIcon(icon, "More options") { segment ->
          val overflow = menuItems.filter { !it.id.startsWith(BUTTON_MENU_PREFIX) }
          if (overflow.isEmpty()) return@addIcon
          val items = overflow.map { entry ->
            T3MenuItem(
              id = entry.id,
              title = entry.title,
              subtitle = entry.subtitle,
              systemImage = entry.systemImage,
              destructive = entry.destructive,
              disabled = entry.disabled,
              checked = entry.on,
            )
          }
          T3Menu.show(segment, listOf(T3MenuSection(title = menuTitle, items = items)), gravity = Gravity.END) { id ->
            onActionSelected?.callAndForget(id)
          }
        }
      }
    }
    if (group.childCount > 0) {
      val item = menu.add(Menu.NONE, ID_GROUP, 0, "")
      item.actionView = group
      item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
    }
    toolbar.setOnMenuItemClickListener(null)
  }

  private fun actionIconName(systemImage: String?): String? = when (systemImage) {
    "plus" -> "ic_t3_plus"
    "checkmark" -> "ic_t3_check"
    "arrow.clockwise" -> "ic_t3_refresh"
    "folder" -> "ic_t3_folder"
    "person.2" -> "ic_t3_users"
    "globe" -> "ic_t3_globe"
    "xmark" -> "ic_t3_close"
    "sidebar.right" -> "ic_t3_sidebar_right"
    "sidebar.left" -> "ic_t3_sidebar_left"
    "list.bullet" -> "ic_t3_list"
    "arrow.up.left.and.arrow.down.right" -> "ic_t3_expand"
    "iphone" -> "ic_t3_iphone"
    "terminal" -> "ic_t3_terminal"
    "keyboard" -> "ic_t3_keyboard"
    "info.circle" -> "ic_t3_info"
    "chevron.left" -> "ic_t3_chevron_left"
    "doc.text" -> "ic_t3_doc_text"
    "arrow.triangle.branch" -> "ic_t3_git_branch"
    "point.topleft.down.curvedto.point.bottomright.up" -> "ic_t3_git_merge"
    "exclamationmark.triangle" -> "ic_t3_warning"
    "bubble.left.and.bubble.right" -> "ic_t3_comment"
    else -> null
  }

  init {
    AndroidHost.register(this)
    nativeState.bind(this)
    nativeState.view.visibility = View.GONE
    nativeState.view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          dirty = false
          AndroidNavigationChrome.addListener(chromeListener)
          v.viewTreeObserver.addOnPreDrawListener(titleGuardListener)
          v.post { applyToToolbar() }
        }

        override fun onViewDetachedFromWindow(v: View) {
          AndroidNavigationChrome.removeListener(chromeListener)
          v.viewTreeObserver.removeOnPreDrawListener(titleGuardListener)
          clearToolbar()
        }
      },
    )
  }

  companion object : HybridNavigationBarItemsSpec.Companion {
    private val activeOwnerByToolbar = WeakHashMap<Toolbar, HybridNavigationBarItems>()
    private const val CUSTOM_TITLE_TAG = "t3_custom_title"
    private const val ID_GROUP = 1001
    // One open search per toolbar, which several screens' items can share.
    private val searchByToolbar = WeakHashMap<Toolbar, ToolbarSearch>()
    // NavigationBar.tsx's id for a menu's own header button; its rows are `<that id>:<row id>`.
    private const val BUTTON_MENU_PREFIX = "__menu__:"

    override fun constructor(): HybridNavigationBarItems {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridNavigationBarItems(ViewState(view))
    }
  }
}

private fun parseCssColor(raw: String?): Int? {
  if (raw.isNullOrBlank()) return null
  val text = raw.trim()
  return try {
    when {
      text.length == 9 && text.startsWith("#") ->
        Color.parseColor("#${text.substring(7, 9)}${text.substring(1, 7)}")
      text.length == 4 && text.startsWith("#") ->
        Color.parseColor("#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}")
      text.startsWith("#") -> Color.parseColor(text)
      text.startsWith("rgb", ignoreCase = true) -> {
        val inner = text.substringAfter("(").substringBefore(")").split(",")
        if (inner.size < 3) null
        else {
          val r = inner[0].trim().toDouble().toInt().coerceIn(0, 255)
          val g = inner[1].trim().toDouble().toInt().coerceIn(0, 255)
          val b = inner[2].trim().toDouble().toInt().coerceIn(0, 255)
          val a = if (inner.size >= 4) (inner[3].trim().toDouble() * 255.0).toInt().coerceIn(0, 255) else 255
          Color.argb(a, r, g, b)
        }
      }
      else -> Color.parseColor(text)
    }
  } catch (_: Throwable) {
    null
  }
}
