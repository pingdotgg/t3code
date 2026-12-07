package com.margelo.nitro.app.t3reviewdiff

import android.os.Handler
import android.os.Looper
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

class HybridT3ReviewDiffView
private constructor(
  private val diffView: T3ReviewDiffView,
  override val nativeState: ViewState,
) : HybridT3ReviewDiffViewSpec(), NativeView, ViewOperations by nativeState {
  override var contentInsetTop: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      diffView.setContentInsetTop(value.toFloat())
    }

  override var contentInsetBottom: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      diffView.setContentInsetBottom(value.toFloat())
    }

  override var tokensResetKey: String = ""
    set(value) {
      if (field == value) return
      field = value
      diffView.setTokensResetKey(value)
    }

  override var collapsedFileIdsJson: String = "[]"
    set(value) {
      if (field == value) return
      field = value
      diffView.setCollapsedFileIdsJson(value)
    }

  override var viewedFileIdsJson: String = "[]"
    set(value) {
      if (field == value) return
      field = value
      diffView.setViewedFileIdsJson(value)
    }

  override var selectedRowIdsJson: String = "[]"
    set(value) {
      if (field == value) return
      field = value
      diffView.setSelectedRowIdsJson(value)
    }

  override var collapsedCommentIdsJson: String = "[]"
    set(value) {
      if (field == value) return
      field = value
      diffView.setCollapsedCommentIdsJson(value)
    }

  override var appearanceScheme: String = "light"
    set(value) {
      if (field == value) return
      field = value
      diffView.setAppearanceScheme(value)
    }

  override var themeJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      diffView.setThemeJson(value)
    }

  override var styleJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      diffView.setStyleJson(value)
    }

  override var rowHeight: Double = 20.0
    set(value) {
      if (field == value) return
      field = value
      diffView.setRowHeight(value.toFloat())
    }

  override var contentWidth: Double = 0.0

  override var initialFileId: String = ""
    set(value) {
      if (field == value) return
      field = value
      diffView.setInitialFileId(value)
    }

  override var initialRowIndex: Double = -1.0
    set(value) {
      if (field == value) return
      field = value
      diffView.setInitialRowIndex(value)
    }

  override var refreshing: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      diffView.setRefreshing(value)
    }

  override fun setRowsJson(rowsJson: String, contentResetKey: String) {
    diffView.setContentResetKey(contentResetKey)
    diffView.setRowsJson(rowsJson)
  }

  override fun setTokensJson(tokensJson: String) {
    diffView.setTokensJson(tokensJson)
  }

  override fun setTokensPatchJson(tokensPatchJson: String): Promise<Boolean> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          diffView.setTokensPatchJson(tokensPatchJson) { accepted ->
            if (cont.isActive) cont.resume(accepted)
          }
        }
      }
    }

  override fun scrollToFile(fileId: String, animated: Boolean) {
    diffView.scrollToFile(fileId, animated)
  }

  override fun scrollToTop(animated: Boolean) {
    diffView.scrollToTop(animated)
  }

  override fun setOnVisibleFileChange(listener: Callback<(fileId: String) -> Unit>?) {
    diffView.onVisibleFileChange = listener?.let { cb -> { fileId -> cb.callAndForget(fileId) } }
  }

  override fun setOnToggleFile(listener: Callback<(fileId: String) -> Unit>?) {
    diffView.onToggleFile = listener?.let { cb -> { fileId -> cb.callAndForget(fileId) } }
  }

  override fun setOnToggleViewedFile(listener: Callback<(fileId: String) -> Unit>?) {
    diffView.onToggleViewedFile = listener?.let { cb -> { fileId -> cb.callAndForget(fileId) } }
  }

  override fun setOnPressLine(
    listener: Callback<(rowId: String, fileId: String, gesture: String) -> Unit>?,
  ) {
    diffView.onPressLine = listener?.let { cb ->
      { rowId, fileId, gesture -> cb.callAndForget(rowId, fileId, gesture) }
    }
  }

  override fun setOnToggleComment(listener: Callback<(commentId: String) -> Unit>?) {
    diffView.onToggleComment = listener?.let { cb -> { commentId -> cb.callAndForget(commentId) } }
  }

  override fun setOnPressNotice(listener: Callback<(rowId: String, fileId: String) -> Unit>?) {
    diffView.onPressNotice = listener?.let { cb ->
      { rowId, fileId -> cb.callAndForget(rowId, fileId) }
    }
  }

  override fun setOnPullToRefresh(listener: Callback<() -> Unit>?) {
    diffView.onPullToRefresh = listener?.let { cb -> { cb.callAndForget() } }
  }

  override fun setOnVisibleRowRange(
    listener: Callback<(firstRowIndex: Double, lastRowIndex: Double) -> Unit>?,
  ) {
    diffView.onVisibleRowRange = listener?.let { cb ->
      { first, last -> cb.callAndForget(first.toDouble(), last.toDouble()) }
    }
  }

  override fun setOnDebug(listener: Callback<(message: String, error: String) -> Unit>?) {
    diffView.onDebug = listener?.let { cb ->
      { message, error -> cb.callAndForget(message, error) }
    }
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridT3ReviewDiffViewSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun constructor(): HybridT3ReviewDiffView {
      val view = T3ReviewDiffView(AndroidHost.context)
      return HybridT3ReviewDiffView(view, ViewState(view))
    }
  }
}
