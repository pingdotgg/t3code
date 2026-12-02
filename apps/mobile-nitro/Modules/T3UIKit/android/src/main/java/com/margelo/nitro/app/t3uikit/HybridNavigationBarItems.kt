package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
import android.graphics.drawable.Drawable
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.SearchView
import android.widget.Toolbar
import androidx.fragment.app.FragmentActivity
import java.util.WeakHashMap
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Configures the hosting NavigationStack's native Android Toolbar (title, subtitle, status,
// search, filter menu, actions, overflow menu, and compose button).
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

  override var railCompose: Boolean = false
    set(value) {
      if (field != value) {
        field = value
        dirty = true
      }
    }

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
  private var configuredToolbar: Toolbar? = null
  private var lastSignature: String? = null
  private var lastDarkMode: Boolean? = null

  private var wasShown = false

  private val titleGuardListener = ViewTreeObserver.OnPreDrawListener {
    val shown = isHostFragmentVisible()
    if (shown && !wasShown) {
      wasShown = true
      lastSignature = null
      applyToToolbar()
    } else if (!shown && wasShown) {
      clearToolbar()
    } else if (shown) {
      val toolbar = configuredToolbar
      if (toolbar != null) {
        val expected = desiredTitle()
        if (expected != null && toolbar.title?.toString() != expected) {
          toolbar.title = expected
        }
        val expectedSub = if (!statusTitle.isNullOrEmpty()) leadingTitle else leadingSubtitle
        if (toolbar.subtitle?.toString() != expectedSub) {
          toolbar.subtitle = expectedSub
        }
      }
    }
    true
  }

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
    lastSignature = null
    lastDarkMode = null
    nativeState.view.post {
      applyToToolbar()
      HybridT3UIKit.styleTabBar(activity)
    }
  }

  override fun onActivityDetached() {
    configuredToolbar = null
    lastSignature = null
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

  private fun desiredTitle(): String? = when {
    !statusTitle.isNullOrEmpty() -> statusTitle
    !leadingTitle.isNullOrEmpty() -> if (titleMenu.isNotEmpty()) "${leadingTitle} ▾" else leadingTitle
    else -> null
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

  private fun isDarkMode(context: Context): Boolean =
    (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES

  private fun tintedIcon(context: Context, name: String, tint: Int): Drawable? {
    val id = context.resources.getIdentifier(name, "drawable", context.packageName)
    if (id == 0) return null
    return context.resources.getDrawable(id, context.theme)?.mutate()?.apply {
      setTint(tint)
    }
  }

  private fun styleToolbar(toolbar: Toolbar) {
    val dark = isDarkMode(toolbar.context)
    val bg = if (dark) 0xFF0B0B0B.toInt() else 0xFFFFFFFF.toInt()
    val fg = if (dark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()
    val sub = if (dark) 0xFFA1A1AA.toInt() else 0xFF71717A.toInt()
    toolbar.setBackgroundColor(bg)
    toolbar.setTitleTextColor(fg)
    toolbar.setSubtitleTextColor(sub)
    toolbar.navigationIcon?.mutate()?.setTint(fg)
    toolbar.overflowIcon?.mutate()?.setTint(fg)
    (toolbar.parent as? View)?.setBackgroundColor(bg)
  }

  private fun clearToolbar() {
    val toolbar = configuredToolbar ?: return
    configuredToolbar = null
    lastSignature = null
    wasShown = false
    if (activeOwnerByToolbar[toolbar] === this) {
      activeOwnerByToolbar.remove(toolbar)
      toolbar.subtitle = null
      toolbar.menu.clear()
      toolbar.setOnMenuItemClickListener(null)
      toolbar.setOnClickListener(null)
    }
  }

  private fun applyToToolbar() {
    if (!isHostFragmentVisible()) return
    val toolbar = findHostingToolbar() ?: return
    if (configuredToolbar != null && configuredToolbar !== toolbar) {
      clearToolbar()
    }
    configuredToolbar = toolbar
    wasShown = true
    activeOwnerByToolbar[toolbar] = this
    styleToolbar(toolbar)
    runCatching { HybridT3UIKit.styleTabBar(AndroidHost.activity) }

    val effectiveTitle = desiredTitle()
    if (effectiveTitle != null) {
      toolbar.title = effectiveTitle
    }
    toolbar.subtitle = if (!statusTitle.isNullOrEmpty()) leadingTitle else leadingSubtitle

    if (!statusTitle.isNullOrEmpty() && onStatusTitlePressed != null) {
      toolbar.setOnClickListener { onStatusTitlePressed?.callAndForget() }
    } else if (titleMenu.isNotEmpty() && onTitleMenuSelected != null) {
      toolbar.setOnClickListener { anchor ->
        val popup = PopupMenu(anchor.context, anchor)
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
    } else {
      toolbar.setOnClickListener(null)
    }

    val dark = isDarkMode(toolbar.context)
    val iconTint = if (dark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()
    val signature = buildString {
      append(dark).append('|')
      append(searchPlaceholder ?: "").append('|')
      append(railCompose).append('|')
      filters.forEach { append(it.id).append(':').append(it.on).append(',') }
      append('|')
      actions.forEach { append(it.id).append(':').append(it.title).append(':').append(it.systemImage).append(',') }
      append('|')
      menuItems.forEach { append(it.id).append(':').append(it.title).append(':').append(it.on).append(':').append(it.disabled).append(',') }
    }
    if (signature == lastSignature && lastDarkMode == dark) return
    lastSignature = signature
    lastDarkMode = dark

    val menu = toolbar.menu
    menu.clear()

    val searchText = searchPlaceholder
    if (searchText != null) {
      val searchItem = menu.add(Menu.NONE, ID_SEARCH, 0, searchText)
      searchItem.setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM or MenuItem.SHOW_AS_ACTION_COLLAPSE_ACTION_VIEW)
      tintedIcon(toolbar.context, "ic_t3_search", iconTint)?.let { searchItem.icon = it }
      val searchView = SearchView(toolbar.context).apply {
        queryHint = searchText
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
      searchItem.actionView = searchView
    }

    if (railCompose) {
      val composeItem = menu.add(Menu.NONE, ID_COMPOSE, 1, "New chat")
      tintedIcon(toolbar.context, "ic_t3_compose", iconTint)?.let { composeItem.icon = it }
      composeItem.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
    }

    actions.forEachIndexed { index, action ->
      val order = if (action.id == "__inspector_close__") 60 else 10 + index
      val item = menu.add(Menu.NONE, ID_ACTION_BASE + index, order, action.title)
      val iconName = when (action.systemImage) {
        "plus" -> "ic_t3_plus"
        "checkmark" -> "ic_t3_check"
        "arrow.clockwise" -> "ic_t3_refresh"
        "folder" -> "ic_t3_folder"
        "globe" -> "ic_t3_globe"
        "xmark" -> "ic_t3_close"
        "sidebar.right" -> "ic_t3_sidebar_right"
        "list.bullet" -> "ic_t3_list"
        "arrow.up.left.and.arrow.down.right" -> "ic_t3_expand"
        "iphone" -> "ic_t3_iphone"
        "terminal" -> "ic_t3_terminal"
        "info.circle" -> "ic_t3_info"
        "chevron.left" -> "ic_t3_chevron_left"
        "doc.text" -> "ic_t3_doc_text"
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
      tintedIcon(toolbar.context, "ic_t3_filter", iconTint)?.let { filterItem.icon = it }
      filterItem.setShowAsAction(MenuItem.SHOW_AS_ACTION_IF_ROOM)
    }

    menuItems.forEachIndexed { index, entry ->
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
        id == ID_COMPOSE -> {
          HybridT3UIKit.composeTabCallback?.callAndForget()
          true
        }
        id == ID_FILTER -> {
          val popup = PopupMenu(toolbar.context, toolbar)
          filters.forEachIndexed { idx, filter ->
            val menuItem = popup.menu.add(Menu.NONE, idx, idx, filter.title)
            menuItem.isCheckable = true
            menuItem.isChecked = filter.on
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
          onActionSelected?.callAndForget(action.id)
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

  init {
    AndroidHost.register(this)
    nativeState.bind(this)
    nativeState.view.visibility = View.GONE
    nativeState.view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          dirty = false
          v.viewTreeObserver.addOnPreDrawListener(titleGuardListener)
          v.post { applyToToolbar() }
        }

        override fun onViewDetachedFromWindow(v: View) {
          v.viewTreeObserver.removeOnPreDrawListener(titleGuardListener)
          clearToolbar()
        }
      },
    )
  }

  companion object : HybridNavigationBarItemsSpec.Companion {
    private val activeOwnerByToolbar = WeakHashMap<Toolbar, HybridNavigationBarItems>()
    private const val ID_SEARCH = 1001
    private const val ID_COMPOSE = 1002
    private const val ID_FILTER = 1003
    private const val ID_ACTION_BASE = 2000
    private const val ID_MENU_BASE = 3000

    override fun constructor(): HybridNavigationBarItems {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridNavigationBarItems(ViewState(view))
    }
  }
}
