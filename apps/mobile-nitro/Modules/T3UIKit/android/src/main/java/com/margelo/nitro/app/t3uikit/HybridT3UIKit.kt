package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.HybridViewControllerSpec

// Sheets are iOS-only in the trial; Android never opens the model picker.
class HybridT3UIKit : HybridT3UIKitSpec() {
  override fun dismiss() = Unit

  override fun hideFlippedScrollEdgeEffects() = Unit

  override fun presentSheet(
    content: HybridViewControllerSpec,
    title: String,
    searchPlaceholder: String,
    filters: Array<SheetFilter>,
    onSearchTextChanged: Callback<(text: String) -> Unit>,
    onFilterChanged: Callback<(id: String, on: Boolean) -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) = Unit

  override fun setSheetFilters(filters: Array<SheetFilter>) = Unit

  override fun dismissSheet() = Unit
  override fun installComposeTab(title: String, systemImage: String, onPress: Callback<() -> Unit>) = Unit

  override fun setComposeTabHidden(hidden: Boolean) = Unit

  override fun chooseOption(title: String, options: Array<ChoiceOption>): Promise<Double> =
    Promise.resolved(-1.0)

  override fun cameraPermission(): String = "restricted"

  override fun requestCameraPermission(): Promise<Boolean> = Promise.resolved(false)

  override fun alert(title: String, message: String, buttons: Array<AlertButton>): Promise<Double> =
    Promise.resolved(-1.0)

  override fun confirm(
    title: String,
    message: String,
    actionTitle: String,
    destructive: Boolean,
  ): Promise<Boolean> = Promise.resolved(false)

  override fun copyText(text: String) = Unit

  override fun shareURL(url: String) = Unit

  companion object : HybridT3UIKitSpec.Companion {
    override fun constructor() = HybridT3UIKit()
  }
}
