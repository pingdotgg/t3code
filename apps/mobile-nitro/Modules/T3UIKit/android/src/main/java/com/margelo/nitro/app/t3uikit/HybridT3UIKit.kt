package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.HybridViewControllerSpec

// Sheets are iOS-only in the trial; Android never opens the model picker.
class HybridT3UIKit : HybridT3UIKitSpec() {
  override fun dismiss() = Unit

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

  override fun setAlertButtonTitles(cancel: String, ok: String) {}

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

  override fun shareURL(url: String) = Unit

  override fun shareFile(base64: String, fileName: String): Promise<Boolean> =
    Promise.resolved(false)

  override fun prompt(title: String, initialValue: String, confirmTitle: String): Promise<String?> =
    Promise.resolved(null)

  override fun promptSecrets(
    title: String,
    message: String,
    fields: Array<SecretPromptField>,
    confirmTitle: String,
  ): Promise<Array<String>?> = Promise.resolved(null)

  override fun pickDate(
    title: String,
    confirmTitle: String,
    initialIso: String,
    minimumIso: String,
  ): Promise<String?> = Promise.resolved(null)

  override fun showToast(
    message: String,
    actionTitle: String,
    onAction: () -> Unit,
    onDismiss: () -> Unit,
  ) {}

  override fun hideToast() {}

  override fun pickMedia(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.resolved(AttachmentPickResult(arrayOf(), arrayOf()))

  override fun pickDocuments(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.resolved(AttachmentPickResult(arrayOf(), arrayOf()))

  override fun importAttachmentFiles(
    fileURLs: Array<String>,
    options: AttachmentPickerOptions,
  ): Promise<AttachmentPickResult> = Promise.resolved(AttachmentPickResult(arrayOf(), fileURLs))

  override fun previewCacheFiles(paths: Array<String>, names: Array<String>, index: Double) = Unit

  override fun impactHaptic() {}

  override fun isHitchRecording(): Boolean = false

  override fun setHitchRecording(enabled: Boolean) = Unit

  override fun hitchReport(): String = "Frame hitch recording is iOS-only."

  override fun clearHitches() = Unit

  override fun rasterizeSvg(svg: String, pixelSize: Double): Promise<ArrayBuffer> =
    Promise.rejected(UnsupportedOperationException("SVG rasterizing is iOS-only in the trial"))

  override fun setFocusedTextSelection(start: Double, end: Double) = Unit

  override fun isListScrolling(): Boolean = false

  override fun waitForScrollIdle(): Promise<Unit> = Promise.resolved(Unit)

  companion object : HybridT3UIKitSpec.Companion {
    override fun constructor() = HybridT3UIKit()
  }
}
