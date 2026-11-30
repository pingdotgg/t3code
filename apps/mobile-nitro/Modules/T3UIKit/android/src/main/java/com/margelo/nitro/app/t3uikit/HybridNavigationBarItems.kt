package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android's navigation has no search field or filter menu in the trial; the screen keeps its own.
class HybridNavigationBarItems
private constructor(
  override val nativeState: ViewState,
) : HybridNavigationBarItemsSpec(), NativeView, ViewOperations by nativeState {
  override var searchPlaceholder: String? = null
  override var filters: Array<NavigationFilter> = emptyArray()
  override var actions: Array<NavigationAction> = emptyArray()
  override var menuItems: Array<NavigationMenuItem> = emptyArray()
  override var menuTitle: String? = null
  override var leadingTitle: String? = null
  override var leadingTitleBrand: Boolean = false
  override var leadingSubtitle: String? = null
  override var titleMenu: Array<NavigationFilter> = emptyArray()
  override var railCompose: Boolean = false
  override var statusTitle: String? = null
  override var statusProgress: Boolean = false
  override var statusColor: String = ""
  override var statusIconColor: String = ""

  override fun setOnTitleMenuSelected(listener: Callback<(id: String) -> Unit>?) = Unit

  override fun setOnSearchTextChanged(listener: Callback<(text: String) -> Unit>?) = Unit

  override fun setOnFilterSelected(listener: Callback<(id: String) -> Unit>?) = Unit

  override fun setOnActionSelected(listener: Callback<(id: String) -> Unit>?) = Unit

  override fun setOnStatusTitlePressed(listener: Callback<() -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridNavigationBarItemsSpec.Companion {
    override fun constructor(): HybridNavigationBarItems {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridNavigationBarItems(ViewState(view))
    }
  }
}
