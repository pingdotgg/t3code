package com.margelo.nitro.app.t3reviewdiff

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// The trial ports the review diff to iOS only; Android draws an empty view.
class HybridT3ReviewDiffView
private constructor(
  override val nativeState: ViewState,
) : HybridT3ReviewDiffViewSpec(), NativeView, ViewOperations by nativeState {
  override var contentInsetTop: Double = 0.0
  override var contentInsetBottom: Double = 0.0
  override var tokensResetKey: String = ""
  override var collapsedFileIdsJson: String = "[]"
  override var viewedFileIdsJson: String = "[]"
  override var selectedRowIdsJson: String = "[]"
  override var collapsedCommentIdsJson: String = "[]"
  override var appearanceScheme: String = "light"
  override var themeJson: String = ""
  override var styleJson: String = ""
  override var rowHeight: Double = 20.0
  override var contentWidth: Double = 0.0
  override var initialFileId: String = ""
  override var initialRowIndex: Double = -1.0
  override var refreshing: Boolean = false

  override fun setRowsJson(rowsJson: String, contentResetKey: String) = Unit

  override fun setTokensJson(tokensJson: String) = Unit

  override fun setTokensPatchJson(tokensPatchJson: String): Promise<Boolean> = Promise.resolved(false)

  override fun scrollToFile(fileId: String, animated: Boolean) = Unit

  override fun scrollToTop(animated: Boolean) = Unit

  override fun setOnVisibleFileChange(listener: Callback<(fileId: String) -> Unit>?) = Unit

  override fun setOnToggleFile(listener: Callback<(fileId: String) -> Unit>?) = Unit

  override fun setOnToggleViewedFile(listener: Callback<(fileId: String) -> Unit>?) = Unit

  override fun setOnPressLine(
    listener: Callback<(rowId: String, fileId: String, gesture: String) -> Unit>?
  ) = Unit

  override fun setOnToggleComment(listener: Callback<(commentId: String) -> Unit>?) = Unit

  override fun setOnPressNotice(listener: Callback<(rowId: String, fileId: String) -> Unit>?) = Unit

  override fun setOnPullToRefresh(listener: Callback<() -> Unit>?) = Unit

  override fun setOnVisibleRowRange(
    listener: Callback<(firstRowIndex: Double, lastRowIndex: Double) -> Unit>?
  ) = Unit

  override fun setOnDebug(listener: Callback<(message: String, error: String) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridT3ReviewDiffViewSpec.Companion {
    override fun constructor(): HybridT3ReviewDiffView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridT3ReviewDiffView(ViewState(view))
    }
  }
}
