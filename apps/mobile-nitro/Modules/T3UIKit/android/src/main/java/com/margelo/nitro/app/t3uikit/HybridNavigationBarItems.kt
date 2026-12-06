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
import android.widget.EditText
import android.widget.ImageView
import android.widget.BaseAdapter
import android.widget.LinearLayout
import android.widget.ListPopupWindow
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.SearchView
import android.widget.TextView
import android.widget.Toolbar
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
import java.lang.ref.WeakReference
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

  override var statusColor: String = ""
  override var statusIconColor: String = ""

  private var onTitleMenuSelected: Callback<(id: String) -> Unit>? = null
  private var onSearchTextChanged: Callback<(text: String) -> Unit>? = null
  private var onFilterSelected: Callback<(id: String) -> Unit>? = null
  private var onActionSelected: Callback<(id: String) -> Unit>? = null
  private var onStatusTitlePressed: Callback<() -> Unit>? = null
  private var configuredToolbar: WeakReference<Toolbar>? = null
  private var activeSearchView: WeakReference<SearchView>? = null
  private var lastSignature: String? = null
  private var buttonMenu: ListPopupWindow? = null
  private var lastTitleSignature: String? = null
  private var wasShown = false

  private val chromeListener: () -> Unit = {
    lastSignature = null
    lastTitleSignature = null
    applyToToolbar()
  }

  private val titleGuardListener = ViewTreeObserver.OnPreDrawListener {
    val shown = isHostFragmentVisible()
    if (shown && !wasShown) {
      wasShown = true
      applyToToolbar()
    } else if (!shown && wasShown) {
      wasShown = false
      buttonMenu?.dismiss()
      buttonMenu = null
      val toolbar = configuredToolbar?.get()
      if (toolbar == null) {
        if (configuredToolbar != null) clearToolbar()
      } else if (!toolbar.isAttachedToWindow || !isVisibleWithinToolbarHost(toolbar)) {
        clearToolbar()
      }
    } else if (shown) {
      val toolbar = configuredToolbar?.get()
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

  private fun isVisibleWithinToolbarHost(toolbar: Toolbar): Boolean {
    val host = toolbar.parent as? ViewGroup ?: return false
    var current = nativeState.view.parent
    while (current is View) {
      if (current === host) return true
      if (current.visibility != View.VISIBLE) return false
      current = current.parent
    }
    return false
  }

  private fun detachSearchListeners(toolbar: Toolbar? = null) {
    val trackedSearchView = activeSearchView?.get()
    trackedSearchView?.setOnQueryTextListener(null)
    trackedSearchView?.setOnCloseListener(null)
    val menuSearchView = toolbar?.menu?.findItem(ID_SEARCH)?.actionView as? SearchView
    if (menuSearchView != null && menuSearchView !== trackedSearchView) {
      menuSearchView.setOnQueryTextListener(null)
      menuSearchView.setOnCloseListener(null)
    }
    activeSearchView = null
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    clearToolbar()
    nativeState.view.post {
      applyToToolbar()
      AndroidNavigationChrome.applyWindowChrome(activity)
    }
  }

  override fun onActivityDetached() {
    clearToolbar()
  }

  override fun setOnTitleMenuSelected(listener: Callback<(id: String) -> Unit>?) {
    onTitleMenuSelected = listener
  }

  override fun setOnSearchTextChanged(listener: Callback<(text: String) -> Unit>?) {
    onSearchTextChanged = listener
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
    val context = anchor.context
    val rows = menuItems.filter { it.id.startsWith(action.id + ":") }
    if (rows.isEmpty()) return
    val primary = themeColor(context, android.R.attr.textColorPrimary)
    val secondary = themeColor(context, android.R.attr.textColorSecondary)
    val horizontal = dp(context, 16f)
    val popup = ListPopupWindow(context)
    val adapter =
      object : BaseAdapter() {
        override fun getCount() = rows.size + 1

        override fun getItem(position: Int) = rows.getOrNull(position - 1)

        override fun getItemId(position: Int) = position.toLong()

        override fun isEnabled(position: Int) = getItem(position)?.disabled == false

        override fun areAllItemsEnabled() = false

        override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
          val row = getItem(position)
          return LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(horizontal, dp(context, 10f), horizontal, dp(context, if (row == null) 4f else 10f))
            alpha = if (row?.disabled == true) 0.5f else 1f
            addView(
              TextView(context).apply {
                text = when {
                  row == null -> action.title
                  row.on -> "\u2713  ${row.title}"
                  else -> row.title
                }
                setTextSize(TypedValue.COMPLEX_UNIT_SP, if (row == null) 13f else 16f)
                setTextColor(if (row == null) secondary else primary)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.MIDDLE
              },
            )
            row?.subtitle?.takeIf { it.isNotEmpty() }?.let { subtitle ->
              addView(
                TextView(context).apply {
                  text = subtitle
                  setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                  setTextColor(secondary)
                  maxLines = 2
                },
              )
            }
          }
        }
      }
    popup.anchorView = anchor
    popup.isModal = true
    popup.setAdapter(adapter)
    popup.setDropDownGravity(Gravity.END)
    popup.width = dp(context, 280f)
    popup.setOnItemClickListener { _, _, position, _ ->
      val row = adapter.getItem(position) ?: return@setOnItemClickListener
      popup.dismiss()
      onActionSelected?.callAndForget(row.id.removePrefix(action.id + ":"))
    }
    popup.setOnDismissListener { if (buttonMenu === popup) buttonMenu = null }
    buttonMenu = popup
    popup.show()
  }

  private fun themeColor(context: Context, attribute: Int): Int {
    val value = TypedValue()
    context.theme.resolveAttribute(attribute, value, true)
    return if (value.resourceId != 0) context.getColor(value.resourceId) else value.data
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
    val row = LinearLayout(context).apply {
      tag = CUSTOM_TITLE_TAG
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      contentDescription = "$label, switch list"
      setPadding(0, dp(context, 6f), dp(context, 8f), dp(context, 6f))
      setOnClickListener { anchor ->
        val popup = PopupMenu(anchor.context, anchor, Gravity.START)
        titleMenu.forEachIndexed { idx, entry ->
          val item = popup.menu.add(Menu.NONE, idx, idx, entry.title)
          item.isCheckable = true
          item.isChecked = entry.on
        }
        popup.setOnMenuItemClickListener { item ->
          val chosen = titleMenu.getOrNull(item.itemId) ?: return@setOnMenuItemClickListener false
          onTitleMenuSelected?.callAndForget(chosen.id)
          true
        }
        popup.show()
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
    row.addView(text)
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
    toolbar.setBackgroundColor(palette.headerBg)
    toolbar.setTitleTextColor(palette.headerFg)
    toolbar.setSubtitleTextColor(palette.headerMuted)
    toolbar.navigationIcon?.mutate()?.setTint(palette.headerFg)
    toolbar.overflowIcon?.mutate()?.setTint(palette.headerFg)
    (toolbar.parent as? View)?.setBackgroundColor(palette.headerBg)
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

  private fun styleSearchView(searchView: SearchView, palette: AndroidNavigationChrome.Palette) {
    fun walk(view: View) {
      when (view) {
        is EditText -> {
          view.setTextColor(palette.headerFg)
          view.setHintTextColor(palette.headerMuted)
          view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
          view.background = null
        }
        is ImageView -> {
          view.setColorFilter(palette.headerFg)
        }
        is ViewGroup -> {
          val idName = runCatching { view.resources.getResourceEntryName(view.id) }.getOrNull()
          if (idName == "search_plate" || idName == "submit_area") {
            view.setBackgroundColor(Color.TRANSPARENT)
          }
          for (i in 0 until view.childCount) walk(view.getChildAt(i))
        }
      }
    }
    walk(searchView)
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
    val toolbar = configuredToolbar?.get()
    configuredToolbar = null
    lastSignature = null
    lastTitleSignature = null
    wasShown = false
    if (toolbar != null && activeOwnerByToolbar[toolbar]?.get() === this) {
      activeOwnerByToolbar.remove(toolbar)
      removeCustomTitleView(toolbar)
      toolbar.subtitle = null
      // Detach SearchView listeners before collapsing/clearing so teardown cannot re-emit JS queries.
      detachSearchListeners(toolbar)
      if (toolbar.hasExpandedActionView()) {
        toolbar.collapseActionView()
      }
      toolbar.menu.clear()
      toolbar.setOnMenuItemClickListener(null)
      toolbar.setOnClickListener(null)
    } else {
      detachSearchListeners()
    }
  }

  private fun applyToToolbar() {
    if (!isHostFragmentVisible()) return
    val toolbar = findHostingToolbar() ?: return
    if (!toolbar.isAttachedToWindow) return
    val currentToolbar = configuredToolbar?.get()
    if (currentToolbar != null && currentToolbar !== toolbar) {
      clearToolbar()
    }
    val previousOwner = activeOwnerByToolbar[toolbar]?.get()
    if (previousOwner != null && previousOwner !== this) {
      previousOwner.clearToolbar()
    }
    if (previousOwner !== this) {
      lastSignature = null
      lastTitleSignature = null
    }
    if (currentToolbar !== toolbar) {
      configuredToolbar = WeakReference(toolbar)
    }
    wasShown = true
    if (previousOwner !== this) {
      activeOwnerByToolbar[toolbar] = WeakReference(this)
    }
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
    val signature = buildString {
      append(iconTint).append('|').append(palette.headerBg).append('|')
      append(searchPlaceholder ?: "").append('|')
      append(filterCustomized).append('|')
      filters.forEach { append(it.id).append(':').append(it.on).append(',') }
      append('|')
      actions.forEach { append(it.id).append(':').append(it.title).append(':').append(it.systemImage).append(',') }
      append('|')
      menuItems.forEach {
        append(it.id).append(':').append(it.title).append(':').append(it.subtitle ?: "").append(':')
        append(it.on).append(':').append(it.disabled).append(',')
      }
    }
    if (signature == lastSignature) return
    lastSignature = signature
    // An open button menu shows the rows it opened with; a row could then run a newer action.
    buttonMenu?.dismiss()

    val menu = toolbar.menu
    // Collapse before clearing/detaching so an active SearchView reports the reset to JS.
    if (toolbar.hasExpandedActionView()) {
      toolbar.collapseActionView()
    }
    menu.clear()
    detachSearchListeners()

    val searchText = searchPlaceholder
    if (searchText != null) {
      val searchItem = menu.add(Menu.NONE, ID_SEARCH, 0, searchText)
      searchItem.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS or MenuItem.SHOW_AS_ACTION_COLLAPSE_ACTION_VIEW)
      tintedIcon(toolbar.context, "ic_t3_search", iconTint)?.let { searchItem.icon = it }
      val searchView = SearchView(toolbar.context).apply {
        queryHint = searchText
        maxWidth = Integer.MAX_VALUE
        setOnQueryTextListener(
          object : SearchView.OnQueryTextListener {
            override fun onQueryTextSubmit(query: String?): Boolean {
              onSearchTextChanged?.callAndForget(query ?: "")
              return true
            }

            override fun onQueryTextChange(newText: String?): Boolean {
              onSearchTextChanged?.callAndForget(newText ?: "")
              return true
            }
          },
        )
        setOnCloseListener {
          onSearchTextChanged?.callAndForget("")
          false
        }
      }
      activeSearchView = WeakReference(searchView)
      styleSearchView(searchView, palette)
      searchItem.actionView = searchView
    }

    actions.forEachIndexed { index, action ->
      val order = if (action.id == "inspector-close" || action.id == "__inspector_close__") 60 else 10 + index
      val item = menu.add(Menu.NONE, ID_ACTION_BASE + index, order, action.title)
      val iconName = when (action.systemImage) {
        "plus" -> "ic_t3_plus"
        "checkmark" -> "ic_t3_check"
        "arrow.clockwise" -> "ic_t3_refresh"
        "folder" -> "ic_t3_folder"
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
        else -> null
      }
      val icon = iconName?.let { tintedIcon(toolbar.context, it, iconTint) }
      if (icon != null) {
        item.icon = icon
        item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
      } else {
        item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS or MenuItem.SHOW_AS_ACTION_WITH_TEXT)
      }
    }

    if (filters.isNotEmpty()) {
      val filterItem = menu.add(Menu.NONE, ID_FILTER, 50, "Filter")
      val filterIconName = if (filterCustomized) "ic_t3_filter_filled" else "ic_t3_filter"
      tintedIcon(toolbar.context, filterIconName, iconTint)?.let { filterItem.icon = it }
      filterItem.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
    }

    menuItems.forEachIndexed { index, entry ->
      // A button menu's rows open from its own button, not the overflow.
      if (entry.id.startsWith(BUTTON_MENU_PREFIX)) return@forEachIndexed
      val item = menu.add(Menu.NONE, ID_MENU_BASE + index, 100 + index, entry.title)
      item.isEnabled = !entry.disabled
      if (entry.on) {
        item.isCheckable = true
        item.isChecked = true
      }
      item.setShowAsAction(MenuItem.SHOW_AS_ACTION_NEVER)
    }

    toolbar.setOnMenuItemClickListener { item ->
      val id = item.itemId
      when {
        id == ID_FILTER -> {
          val anchor = toolbar.findViewById<View>(ID_FILTER) ?: toolbar
          val popup = PopupMenu(toolbar.context, anchor, Gravity.END)
          filters.forEachIndexed { idx, filter ->
            val menuItem = popup.menu.add(Menu.NONE, idx, idx, filter.title)
            menuItem.isCheckable = true
            menuItem.isChecked = filter.on
            menuItem.isEnabled = filter.disabled != true
          }
          popup.setOnMenuItemClickListener { chosen ->
            val filter = filters.getOrNull(chosen.itemId) ?: return@setOnMenuItemClickListener false
            onFilterSelected?.callAndForget(filter.id)
            true
          }
          popup.show()
          true
        }
        id in ID_ACTION_BASE until ID_MENU_BASE -> {
          val action = actions.getOrNull(id - ID_ACTION_BASE) ?: return@setOnMenuItemClickListener false
          if (action.id.startsWith(BUTTON_MENU_PREFIX)) {
            showButtonMenu(toolbar.findViewById<View>(id) ?: toolbar, action)
          } else {
            onActionSelected?.callAndForget(action.id)
          }
          true
        }
        id >= ID_MENU_BASE -> {
          val entry = menuItems.getOrNull(id - ID_MENU_BASE) ?: return@setOnMenuItemClickListener false
          onActionSelected?.callAndForget(entry.id)
          true
        }
        else -> false
      }
    }
  }

  private fun shouldClearOnDetach(v: View, hostingToolbar: Toolbar?): Boolean {
    val toolbar = configuredToolbar?.get()
    return v.parent == null ||
      hostingToolbar == null ||
      !hostingToolbar.isAttachedToWindow ||
      (configuredToolbar != null && toolbar !== hostingToolbar)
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
          buttonMenu?.dismiss()
          buttonMenu = null
          wasShown = false
          val hostingToolbar = findHostingToolbar()
          // Popped screens keep child parent links while detaching their Toolbar from the window.
          if (hostingToolbar == null || shouldClearOnDetach(v, hostingToolbar)) {
            clearToolbar()
          } else {
            // ViewGroup dispatches detach before clearing mParent; re-check once removal finishes.
            hostingToolbar.post {
              if (!v.isAttachedToWindow && shouldClearOnDetach(v, findHostingToolbar())) {
                clearToolbar()
              }
            }
          }
        }
      },
    )
  }

  companion object : HybridNavigationBarItemsSpec.Companion {
    private val activeOwnerByToolbar = WeakHashMap<Toolbar, WeakReference<HybridNavigationBarItems>>()
    private const val CUSTOM_TITLE_TAG = "t3_custom_title"
    private const val ID_SEARCH = 1001
    private const val ID_FILTER = 1003
    private const val ID_ACTION_BASE = 2000
    private const val ID_MENU_BASE = 3000
    // NavigationBar.tsx's id for a menu's own header button; its rows are `<that id>:<row id>`.
    private const val BUTTON_MENU_PREFIX = "__menu__:"

    override fun constructor(): HybridNavigationBarItems {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridNavigationBarItems(ViewState(view))
    }
  }
}
