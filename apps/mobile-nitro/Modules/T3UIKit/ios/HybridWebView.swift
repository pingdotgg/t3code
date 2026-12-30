internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import WebKit

final class HybridWebView: HybridWebViewSpec {
  typealias AllowedChildrenType = Never

  let view = WebHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var source: WebViewSource?
  var allowedURLs: [String] = [] { didSet { view.allowedURLs = allowedURLs } }
  var opensLinksExternally = false { didSet { view.opensLinksExternally = opensLinksExternally } }
  var javaScriptEnabled = true
  var ephemeral = false
  var nested = false { didSet { view.nested = nested } }
  var scrollEnabled = true { didSet { view.scrollEnabled = scrollEnabled } }
  var injectedScript = ""
  var mediaPlaybackRequiresUserAction = true

  private var loadedSource: WebViewSource?

  func afterUpdate() throws {
    guard let source, source != loadedSource else { return }
    loadedSource = source
    view.load(
      source,
      configuration: .init(
        javaScriptEnabled: javaScriptEnabled, ephemeral: ephemeral,
        injectedScript: injectedScript,
        mediaPlaybackRequiresUserAction: mediaPlaybackRequiresUserAction))
  }

  func postToPage(json: String) throws {
    view.postToPage(json)
  }

  func runScript(source: String) throws {
    view.runScript(source)
  }

  func setOnMessage(listener: (any Callback<(String), Void>)?) throws {
    view.onMessage = listener
  }

  func setOnLoadCommit(listener: (any Callback<(String), Void>)?) throws {
    view.onLoadCommit = listener
  }

  func setOnLoadProgress(listener: (any Callback<(Double), Void>)?) throws {
    view.onLoadProgress = listener
  }

  func setOnLoadEnd(listener: (any Callback<(String), Void>)?) throws {
    view.onLoadEnd = listener
  }

  func setOnLoadError(listener: (any Callback<(Double, String), Void>)?) throws {
    view.onLoadError = listener
  }

  func setOnTerminate(listener: (any Callback<(), Void>)?) throws {
    view.onTerminate = listener
  }
}

/// Holds the WKWebView, created on the first load because its configuration is fixed from then on.
final class WebHostView: UIView, WKNavigationDelegate, WKUIDelegate {
  struct Configuration {
    let javaScriptEnabled: Bool
    let ephemeral: Bool
    let injectedScript: String
    let mediaPlaybackRequiresUserAction: Bool
  }

  static let messageHandlerName = "t3WebView"
  /// The page-side name react-native-webview uses, so shared page scripts work unchanged.
  private static let bridgeScript = """
    window.ReactNativeWebView={postMessage:function(d){window.webkit.messageHandlers.\(messageHandlerName).postMessage(String(d));}};
    """

  var allowedURLs: [String] = [] { didSet { allowedKeys = Set(allowedURLs.compactMap(Self.documentKey)) } }
  var opensLinksExternally = false
  var nested = false { didSet { applyScrollStyle() } }
  var scrollEnabled = true { didSet { webView?.scrollView.isScrollEnabled = scrollEnabled } }
  var onMessage: (any Callback<(String), Void>)?
  var onLoadCommit: (any Callback<(String), Void>)?
  var onLoadProgress: (any Callback<(Double), Void>)?
  var onLoadEnd: (any Callback<(String), Void>)?
  var onLoadError: (any Callback<(Double, String), Void>)?
  var onTerminate: (any Callback<(), Void>)?

  private var webView: WKWebView?
  private var progressObservation: NSKeyValueObservation?
  private var allowedKeys: Set<String> = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    progressObservation?.invalidate()
    webView?.configuration.userContentController.removeScriptMessageHandler(
      forName: Self.messageHandlerName)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    webView?.frame = bounds
  }

  func load(_ source: WebViewSource, configuration: Configuration) {
    let webView = self.webView ?? makeWebView(configuration)
    if let html = source.html {
      webView.loadHTMLString(html, baseURL: source.baseURL.flatMap(URL.init(string:)))
    } else if let url = source.url.flatMap(URL.init(string:)) {
      webView.load(URLRequest(url: url))
    }
  }

  /// Hands the page a JSON value as a string literal, so nothing in it runs as script.
  func postToPage(_ json: String) {
    guard let webView,
      let literal = try? JSONSerialization.data(withJSONObject: [json], options: [.fragmentsAllowed]),
      let array = String(data: literal, encoding: .utf8)
    else { return }
    webView.evaluateJavaScript(
      "(function(){try{window.postMessage(JSON.parse(\(array)[0]),\"*\");}catch(e){}})();",
      completionHandler: nil)
  }

  /// Evaluated while the native call that triggered it runs, so a tap's activation still holds.
  func runScript(_ source: String) {
    webView?.evaluateJavaScript(source, completionHandler: nil)
  }

  private func makeWebView(_ options: Configuration) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.allowsInlineMediaPlayback = true
    configuration.allowsPictureInPictureMediaPlayback = true
    if !options.mediaPlaybackRequiresUserAction {
      configuration.mediaTypesRequiringUserActionForPlayback = []
    }
    configuration.defaultWebpagePreferences.allowsContentJavaScript = options.javaScriptEnabled
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    if options.ephemeral { configuration.websiteDataStore = .nonPersistent() }
    let content = configuration.userContentController
    if options.javaScriptEnabled {
      content.add(WeakScriptMessageHandler(self), name: Self.messageHandlerName)
      content.addUserScript(
        WKUserScript(source: Self.bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
      if !options.injectedScript.isEmpty {
        content.addUserScript(
          WKUserScript(
            source: options.injectedScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
      }
    }
    let webView = WKWebView(frame: bounds, configuration: configuration)
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.backgroundColor = .clear
    webView.scrollView.isScrollEnabled = scrollEnabled
    webView.allowsLinkPreview = false
    webView.navigationDelegate = self
    webView.uiDelegate = self
    addSubview(webView)
    self.webView = webView
    progressObservation = webView.observe(\.estimatedProgress, options: [.new]) {
      [weak self] webView, _ in
      self?.onLoadProgress?.callAndForget(webView.estimatedProgress)
    }
    applyScrollStyle()
    return webView
  }

  private func applyScrollStyle() {
    guard let scrollView = webView?.scrollView else { return }
    scrollView.bounces = !nested
    scrollView.showsVerticalScrollIndicator = !nested
    scrollView.showsHorizontalScrollIndicator = !nested
    scrollView.contentInsetAdjustmentBehavior = nested ? .never : .automatic
  }

  /// A document's identity for the allow list: no fragment, no trailing slash.
  private static func documentKey(_ value: String) -> String? {
    guard var components = URLComponents(string: value) else { return nil }
    components.fragment = nil
    while components.path.count > 1, components.path.hasSuffix("/") {
      components.path.removeLast()
    }
    return components.string
  }

  private func openExternally(_ url: URL?) {
    guard opensLinksExternally, let url,
      let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme)
    else { return }
    UIApplication.shared.open(url)
  }

  func received(_ message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let body = message.body as? String else { return }
    onMessage?.callAndForget(body)
  }

  // MARK: WKNavigationDelegate

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    // Frames inside the page load freely; a new window goes on to createWebViewWith, which never
    // opens one here.
    guard action.targetFrame?.isMainFrame == true else {
      decisionHandler(.allow)
      return
    }
    if let url = action.request.url, let key = Self.documentKey(url.absoluteString),
      allowedKeys.contains(key)
    {
      decisionHandler(.allow)
      return
    }
    decisionHandler(.cancel)
    if action.navigationType == .linkActivated { openExternally(action.request.url) }
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
  ) {
    if response.isForMainFrame, let http = response.response as? HTTPURLResponse,
      http.statusCode >= 400
    {
      onLoadError?.callAndForget(Double(http.statusCode), "")
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    onLoadCommit?.callAndForget(webView.url?.absoluteString ?? "")
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    onLoadEnd?.callAndForget(webView.url?.absoluteString ?? "")
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    report(error)
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    report(error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    onTerminate?.callAndForget()
  }

  private func report(_ error: Error) {
    let error = error as NSError
    // A cancelled or policy-blocked navigation is not a failed page.
    if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
    if error.domain == "WebKitErrorDomain", error.code == 102 { return }
    onLoadError?.callAndForget(0, error.localizedDescription)
  }

  // MARK: WKUIDelegate

  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    openExternally(action.request.url)
    return nil
  }
}

/// WKUserContentController retains its handlers; this keeps it from retaining the view.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var target: WebHostView?

  init(_ target: WebHostView) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    target?.received(message)
  }
}
