internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

/// The Nitro face of apps/mobile's `T3ReviewDiffView`, which is copied unchanged apart from its
/// Expo base class and event dispatchers. Props forward to its setters; events to JS callbacks.
final class HybridT3ReviewDiffView: HybridT3ReviewDiffViewSpec {
  typealias AllowedChildrenType = Never

  let view = T3ReviewDiffView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var contentInsetTop: Double = 0 { didSet { view.setContentInsetTop(CGFloat(contentInsetTop)) } }
  var contentInsetBottom: Double = 0 {
    didSet { view.setContentInsetBottom(CGFloat(contentInsetBottom)) }
  }
  var tokensResetKey: String = "" { didSet { view.setTokensResetKey(tokensResetKey) } }
  var collapsedFileIdsJson: String = "[]" {
    didSet { view.setCollapsedFileIdsJson(collapsedFileIdsJson) }
  }
  var viewedFileIdsJson: String = "[]" { didSet { view.setViewedFileIdsJson(viewedFileIdsJson) } }
  var selectedRowIdsJson: String = "[]" { didSet { view.setSelectedRowIdsJson(selectedRowIdsJson) } }
  var collapsedCommentIdsJson: String = "[]" {
    didSet { view.setCollapsedCommentIdsJson(collapsedCommentIdsJson) }
  }
  var appearanceScheme: String = "light" { didSet { view.setAppearanceScheme(appearanceScheme) } }
  var themeJson: String = "" { didSet { view.setThemeJson(themeJson) } }
  var styleJson: String = "" { didSet { view.setStyleJson(styleJson) } }
  var rowHeight: Double = 20 { didSet { view.setRowHeight(CGFloat(rowHeight)) } }
  var contentWidth: Double = 0 { didSet { view.setContentWidth(CGFloat(contentWidth)) } }
  var initialFileId: String = "" { didSet { view.setInitialFileId(initialFileId) } }
  var initialRowIndex: Double = -1 { didSet { view.setInitialRowIndex(initialRowIndex) } }
  var refreshing: Bool = false { didSet { view.setRefreshing(refreshing) } }

  func setRowsJson(rowsJson: String, contentResetKey: String) throws {
    view.setContentResetKey(contentResetKey)
    view.setRowsJson(rowsJson)
  }

  func setTokensJson(tokensJson: String) throws {
    view.setTokensJson(tokensJson)
  }

  func setTokensPatchJson(tokensPatchJson: String) throws -> any Promise<Bool> {
    let view = self.view
    return .async { @MainActor in
      await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        view.setTokensPatchJson(tokensPatchJson) { accepted in continuation.resume(returning: accepted) }
      }
    }
  }

  func scrollToFile(fileId: String, animated: Bool) throws {
    view.scrollToFile(fileId, animated: animated)
  }

  func scrollToTop(animated: Bool) throws {
    view.scrollToTop(animated: animated)
  }

  func setOnVisibleFileChange(listener: (any Callback<(String), Void>)?) throws {
    view.onVisibleFileChange.handler = listener.map { listener in
      { payload in listener.callAndForget(payload["fileId"] as? String ?? "") }
    }
  }

  func setOnToggleFile(listener: (any Callback<(String), Void>)?) throws {
    view.onToggleFile.handler = listener.map { listener in
      { payload in listener.callAndForget(payload["fileId"] as? String ?? "") }
    }
  }

  func setOnToggleViewedFile(listener: (any Callback<(String), Void>)?) throws {
    view.onToggleViewedFile.handler = listener.map { listener in
      { payload in listener.callAndForget(payload["fileId"] as? String ?? "") }
    }
  }

  func setOnPressLine(listener: (any Callback<(String, String, String), Void>)?) throws {
    view.onPressLine.handler = listener.map { listener in
      { payload in
        listener.callAndForget((
          payload["rowId"] as? String ?? "",
          payload["fileId"] as? String ?? "",
          payload["gesture"] as? String ?? "tap"
        ))
      }
    }
  }

  func setOnToggleComment(listener: (any Callback<(String), Void>)?) throws {
    view.onToggleComment.handler = listener.map { listener in
      { payload in listener.callAndForget(payload["commentId"] as? String ?? "") }
    }
  }

  func setOnPressNotice(listener: (any Callback<(String, String), Void>)?) throws {
    view.onPressNotice.handler = listener.map { listener in
      { payload in
        listener.callAndForget((payload["rowId"] as? String ?? "", payload["fileId"] as? String ?? ""))
      }
    }
  }

  func setOnPullToRefresh(listener: (any Callback<(), Void>)?) throws {
    view.onPullToRefresh.handler = listener.map { listener in { _ in listener.callAndForget(()) } }
    view.setRefreshEnabled(listener != nil)
  }

  // Draw and scroll diagnostics fire every frame; only failures and visible ranges cross to JS.
  private var debugListener: (any Callback<(String, String), Void>)?
  private var visibleRowRangeListener: (any Callback<(Double, Double), Void>)?

  func setOnDebug(listener: (any Callback<(String, String), Void>)?) throws {
    debugListener = listener
    updateDebugHandler()
  }

  func setOnVisibleRowRange(listener: (any Callback<(Double, Double), Void>)?) throws {
    visibleRowRangeListener = listener
    updateDebugHandler()
  }

  private func updateDebugHandler() {
    let debugListener = debugListener
    let visibleRowRangeListener = visibleRowRangeListener
    guard debugListener != nil || visibleRowRangeListener != nil else {
      view.onDebug.handler = nil
      return
    }
    view.onDebug.handler = { payload in
      guard let message = payload["message"] as? String else { return }
      if message == "visible-range", let visibleRowRangeListener,
        let first = payload["firstRowIndex"] as? Int, let last = payload["lastRowIndex"] as? Int
      {
        visibleRowRangeListener.callAndForget((Double(first), Double(last)))
      } else if message.hasSuffix("-failed"), let debugListener {
        debugListener.callAndForget((message, payload["error"] as? String ?? ""))
      }
    }
  }
}
