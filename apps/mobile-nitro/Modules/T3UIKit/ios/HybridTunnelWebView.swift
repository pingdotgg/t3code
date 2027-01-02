internal import Foundation
internal import Network
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import WebKit

// apps/mobile/modules/t3-preview-tunnel/ios/T3TunnelWebView.swift behind a HybridView: the same
// proxy, data store and loopback stand-in, with Nitro callbacks in place of Expo events.
// T3SocksListener.swift is linked from that module unchanged.

final class HybridTunnelWebView: HybridTunnelWebViewSpec {
  typealias AllowedChildrenType = Never

  let view = TunnelHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var environmentId = "" {
    didSet { if !environmentId.isEmpty { view.setEnvironment(environmentId) } }
  }
  var url = "" { didSet { if url != oldValue { view.load(url) } } }
  var topInset: Double = 0 { didSet { view.setTopInset(CGFloat(topInset)) } }

  func loadUrl(url: String) throws { view.navigate(url) }
  func goBack() throws { view.goBack() }
  func goForward() throws { view.goForward() }
  func reload() throws { view.reload() }

  func resolveAccess(requestId: String, url: String?) throws {
    T3TunnelAccess.shared.resolve(requestId: requestId, url: url)
  }

  func setOnAccessRequest(listener: (any Callback<(String), Void>)?) throws {
    view.onAccessRequest = listener
  }

  func setOnNavigationChange(listener: (any Callback<(TunnelNavigation), Void>)?) throws {
    view.onNavigationChange = listener
  }

  func setOnLoadError(listener: (any Callback<(TunnelLoadError), Void>)?) throws {
    view.onLoadError = listener
  }

  func setOnPageScroll(listener: (any Callback<(Double), Void>)?) throws {
    view.onPageScroll = listener
  }
}

/// Pending asks for a tunnel URL. JavaScript owns the environment's credentials and the route in
/// use, so every connection asks it for a freshly ticketed URL.
final class T3TunnelAccess {
  static let shared = T3TunnelAccess()

  private let lock = NSLock()
  private var pending: [String: (String?) -> Void] = [:]
  private var nextId = 0

  func request(ask: (String) -> Void, completion: @escaping (String?) -> Void) {
    let requestId: String = lock.withLock {
      nextId += 1
      let requestId = "preview-tunnel-\(nextId)"
      pending[requestId] = completion
      return requestId
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 15) { [weak self] in
      self?.resolve(requestId: requestId, url: nil)
    }
    ask(requestId)
  }

  func resolve(requestId: String, url: String?) {
    let completion = lock.withLock { pending.removeValue(forKey: requestId) }
    completion?(url)
  }
}

/// A webview whose loopback is another environment's: `localhost` requests go to a SOCKS
/// listener in this process, which carries each connection over the environment's tunnel.
final class TunnelHostView: UIView, WKNavigationDelegate {
  var onAccessRequest: (any Callback<(String), Void>)?
  var onNavigationChange: (any Callback<(TunnelNavigation), Void>)?
  var onLoadError: (any Callback<(TunnelLoadError), Void>)?
  var onPageScroll: (any Callback<(Double), Void>)?

  private var webView: WKWebView?
  private var proxyPort: UInt16?
  private var environmentId: String?
  private var pendingUrl: String?
  private var requestedUrl: URL?
  /// A link that failed before its page committed leaves the old page current, so retry it.
  private var failedUrl: URL?
  private var observations: [NSKeyValueObservation] = []
  private var reportedScrollY: CGFloat = 0
  private var scrolledDistance: CGFloat = 0
  private var lastOffsetY: CGFloat = 0
  private var topInset: CGFloat = 0

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// JavaScript remounts the view for another environment, so only the first one counts.
  func setEnvironment(_ environmentId: String) {
    guard self.environmentId == nil else { return }
    self.environmentId = environmentId
    T3EnvironmentProxy.forEnvironment(environmentId).attach(self) { [weak self] port in
      self?.proxyPort = port
      self?.attachWebView()
    }
  }

  /// Asks JavaScript for a tunnel URL; with no listener the request stays unanswered and times out.
  func requestAccess(_ requestId: String) {
    guard let onAccessRequest else {
      return T3TunnelAccess.shared.resolve(requestId: requestId, url: nil)
    }
    onAccessRequest.callAndForget(requestId)
  }

  private func attachWebView() {
    guard webView == nil, let proxyPort, let environmentId else { return }
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = T3EnvironmentProxy.forEnvironment(environmentId)
      .store(proxyPort: proxyPort)
    let webView = WKWebView(frame: bounds, configuration: configuration)
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    // The page scrolls under the browser bar, like Safari; `topInset` keeps its top clear.
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.isOpaque = false
    applyTopInset(to: webView)
    webView.isInspectable = true
    addSubview(webView)
    self.webView = webView
    observations = [
      webView.observe(\.url) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.title) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.isLoading) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.canGoBack) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.canGoForward) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.themeColor) { [weak self] _, _ in self?.reportNavigation() },
      webView.observe(\.underPageBackgroundColor) { [weak self] _, _ in self?.reportNavigation() },
      webView.scrollView.observe(\.contentOffset) { [weak self] scrollView, _ in
        self?.reportScroll(scrollView)
      },
    ]
    if let pendingUrl { load(pendingUrl) }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    webView?.frame = bounds
    if let webView { applyIndicatorInsets(to: webView) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    if let webView { applyIndicatorInsets(to: webView) }
  }

  /// The scroll indicator runs from under the bar to above the home indicator.
  private func applyIndicatorInsets(to webView: WKWebView) {
    let insets = UIEdgeInsets(top: topInset, left: 0, bottom: safeAreaInsets.bottom, right: 0)
    if webView.scrollView.verticalScrollIndicatorInsets != insets {
      webView.scrollView.verticalScrollIndicatorInsets = insets
    }
  }

  func load(_ url: String) {
    guard let webView else {
      pendingUrl = url
      return
    }
    pendingUrl = nil
    guard let target = URL(string: url).map(T3Loopback.standIn), webView.url != target else {
      return
    }
    requestedUrl = target
    webView.load(URLRequest(url: target))
  }

  /// Opens `url`, even when it is the address already showing.
  func navigate(_ url: String) {
    guard let webView else {
      pendingUrl = url
      return
    }
    guard let target = URL(string: url).map(T3Loopback.standIn) else { return }
    requestedUrl = target
    webView.load(URLRequest(url: target))
  }

  func setTopInset(_ inset: CGFloat) {
    guard inset != topInset else { return }
    topInset = inset
    if let webView { applyTopInset(to: webView) }
  }

  /// A page resting at its top stays there when the bar grows or shrinks.
  private func applyTopInset(to webView: WKWebView) {
    let scrollView = webView.scrollView
    let atTop = scrollView.contentOffset.y <= -scrollView.contentInset.top + 1
    scrollView.contentInset.top = topInset
    applyIndicatorInsets(to: webView)
    if atTop { scrollView.contentOffset.y = -topInset }
  }

  func goBack() { webView?.goBack() }
  func goForward() { webView?.goForward() }
  // After a failed load the webview may show no page or the previous one, so retry what failed.
  func reload() {
    guard let environmentId else { return reloadPage() }
    T3EnvironmentProxy.forEnvironment(environmentId).ensureListening { [weak self] port in
      guard let self else { return }
      // A failed listener start may have given up the initial attachment callback.
      if self.webView == nil {
        self.proxyPort = port
        self.attachWebView()
      } else {
        self.reloadPage()
      }
    }
  }

  private func reloadPage() {
    guard let webView else { return }
    if let target = failedUrl ?? (webView.url == nil ? requestedUrl : nil) {
      failedUrl = nil
      webView.load(URLRequest(url: target))
    } else {
      webView.reload()
    }
  }

  /// Reports how far the user has scrolled, in steps, enough for the bar to follow its direction.
  private func reportScroll(_ scrollView: UIScrollView) {
    // Rubber-banding past either end isn't scrolling, or the bounce back would flip the bar.
    let top = -scrollView.adjustedContentInset.top
    let bottom = max(
      top,
      scrollView.contentSize.height - scrollView.bounds.height
        + scrollView.adjustedContentInset.bottom
    )
    let offset = min(max(scrollView.contentOffset.y, top), bottom)
    defer { lastOffsetY = offset }
    // WebKit's own offset changes while loading aren't the user scrolling.
    let userScrolling = scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating
    if userScrolling { scrolledDistance = max(0, scrolledDistance + offset - lastOffsetY) }
    if offset <= top + 1 { scrolledDistance = 0 }
    let y = scrolledDistance
    guard abs(y - reportedScrollY) >= 24 || (y == 0 && reportedScrollY != 0) else { return }
    reportedScrollY = y
    onPageScroll?.callAndForget(Double(y))
  }

  private func reportNavigation() {
    guard let webView else { return }
    onNavigationChange?.callAndForget(
      TunnelNavigation(
        url: webView.url.map(T3Loopback.shown)?.absoluteString ?? "",
        title: webView.title ?? "",
        loading: webView.isLoading,
        canGoBack: webView.canGoBack,
        canGoForward: webView.canGoForward,
        // What Safari tints its bar with: the page's theme-color, else its background.
        pageColor: Self.hex(webView.themeColor ?? webView.underPageBackgroundColor) ?? ""))
  }

  private static func hex(_ color: UIColor?) -> String? {
    var (red, green, blue, alpha): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
    guard let color, color.getRed(&red, green: &green, blue: &blue, alpha: &alpha), alpha > 0
    else { return nil }
    let byte = { (value: CGFloat) in Int((min(max(value, 0), 1) * 255).rounded()) }
    return String(format: "#%02x%02x%02x", byte(red), byte(green), byte(blue))
  }

  func webView(
    _ webView: WKWebView,
    didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    let nsError = error as NSError
    // `decidePolicyFor` cancels an address to load its replacement, which is not a failure.
    if let cancelled = nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL,
      T3Loopback.standIn(cancelled) != cancelled
    {
      return
    }
    if !(nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) {
      let failing = nsError.userInfo[NSURLErrorFailingURLStringErrorKey] as? String
      failedUrl = failing.flatMap(URL.init(string:)) ?? requestedUrl
    }
    reportError(error)
  }

  /// Links and redirects to loopback go to a stand-in host, which is what the proxy carries, and
  /// those to another site name the real one.
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    let url = navigationAction.request.url
    guard let url, navigationAction.targetFrame?.isMainFrame ?? true,
      T3Loopback.standIn(url) != url
    else { return decisionHandler(.allow) }
    decisionHandler(.cancel)
    // The same request at the stand-in host, so a form keeps its method, headers and body.
    var request = navigationAction.request
    let target = T3Loopback.standIn(url)
    request.url = target
    requestedUrl = target
    webView.load(request)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    failedUrl = nil
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    reportError(error)
  }

  private func reportError(_ error: Error) {
    let error = error as NSError
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
    let failingUrl = (error.userInfo[NSURLErrorFailingURLStringErrorKey] as? String)
      .flatMap(URL.init(string:)).map(T3Loopback.shown)?.absoluteString
    onLoadError?.callAndForget(
      TunnelLoadError(
        code: Double(error.code),
        description: error.localizedDescription,
        url: failingUrl ?? "",
        debug: "\(error.domain) \(error.code), port \(proxyPort.map(String.init) ?? "none"), "
          + T3TunnelDiagnostics.shared.summary,
        cause: environmentId
          .flatMap { T3EnvironmentProxy.forEnvironment($0).lastFailure?.rawValue } ?? ""))
  }
}

/// Each environment keeps one listener on one port for the app's life, restarted there if iOS tore
/// it down, and one in-memory data store pointed at it, so cookies survive closing or maximizing a
/// page and never reach another environment's pages. A store saved on disk kept an old launch's
/// proxy port on devices. Access requests go to the newest live view. Main thread only.
private final class T3EnvironmentProxy {
  nonisolated(unsafe) private static var proxies: [String: T3EnvironmentProxy] = [:]

  nonisolated(unsafe) private static var foregroundObserver: NSObjectProtocol?

  static func forEnvironment(_ environmentId: String) -> T3EnvironmentProxy {
    if let proxy = proxies[environmentId] { return proxy }
    // iOS can drop the listening socket during suspension while NWListener still reports ready.
    foregroundObserver =
      foregroundObserver
      ?? NotificationCenter.default.addObserver(
        forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
      ) { _ in
        for proxy in proxies.values { proxy.ensureListening(rebind: true) { _ in } }
      }
    let proxy = T3EnvironmentProxy()
    proxies[environmentId] = proxy
    return proxy
  }

  private var views: [WeakTunnelView] = []
  private var listener: T3SocksListener?
  private var port: UInt16?
  private var waiting: [(UInt16) -> Void] = []
  private var dataStore: WKWebsiteDataStore?

  func store(proxyPort: UInt16) -> WKWebsiteDataStore {
    if let dataStore { return dataStore }
    let store = WKWebsiteDataStore.nonPersistent()
    var proxy = ProxyConfiguration(
      socksv5Proxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: proxyPort)!)
    )
    // Only the stand-in hosts belong to the environment; everything else loads directly.
    proxy.matchDomains = Array(T3Loopback.hostsByStandIn.keys)
    proxy.allowFailover = false
    store.proxyConfigurations = [proxy]
    dataStore = store
    return store
  }

  func attach(_ view: TunnelHostView, onReady: @escaping (UInt16) -> Void) {
    views = views.filter { $0.view != nil } + [WeakTunnelView(view: view)]
    ensureListening(onReady)
  }

  /// Starts the listener, or restarts it on its port if iOS tore it down.
  func ensureListening(rebind: Bool = false, _ onReady: @escaping (UInt16) -> Void) {
    if !rebind, waiting.isEmpty, let port, listener?.isListening == true { return onReady(port) }
    waiting.append(onReady)
    guard waiting.count == 1 else { return }
    startListener(attempt: 0)
  }

  private func startListener(attempt: Int) {
    let listener = self.listener ?? T3SocksListener { [weak self] completion in
      T3TunnelAccess.shared.request(
        ask: { requestId in
          DispatchQueue.main.async {
            guard let view = self?.views.last(where: { $0.view != nil })?.view else {
              return T3TunnelAccess.shared.resolve(requestId: requestId, url: nil)
            }
            view.requestAccess(requestId)
          }
        },
        completion: completion
      )
    }
    self.listener = listener
    listener.start(
      port: port,
      onReady: { [weak self] port in self?.ready(port) },
      onFailed: { [weak self, weak listener] in
        guard let self, let listener, self.listener === listener else { return }
        if self.waiting.isEmpty { return self.ensureListening { _ in } }
        // Startup failed before it was ready: try again shortly, then give the waiters up so
        // a later reload starts over instead of queueing behind a listener that never came.
        guard attempt < 4 else {
          // The listener still owns connections accepted before the rebind.
          self.waiting = []
          return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
          guard self.listener === listener, !self.waiting.isEmpty else { return }
          self.startListener(attempt: attempt + 1)
        }
      }
    )
  }

  var lastFailure: T3TunnelFailure? { listener?.lastFailure }

  private func ready(_ port: UInt16) {
    self.port = port
    let waiting = self.waiting
    self.waiting = []
    for onReady in waiting { onReady(port) }
  }
}

private struct WeakTunnelView {
  weak var view: TunnelHostView?
}

/// Real iPhones never send loopback addresses to a webview's proxy (the simulator does), so the
/// view loads them under a stand-in host the proxy does carry, and shows the real one instead.
/// Each is as long as its host, so the proxy can swap them in plain HTTP. `127.0.0.1` has its own,
/// as a server can refuse the other name, on the same site so calls between the two send cookies.
enum T3Loopback {
  static let localhostStandIn = "l.t3.test"
  static let addressStandIn = "n.t3.test"
  static let hostsByStandIn = [localhostStandIn: "localhost", addressStandIn: "127.0.0.1"]

  static func isLoopbackHost(_ host: String) -> Bool {
    let host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    if host == "localhost" || host.hasSuffix(".localhost") { return true }
    if let address = IPv4Address(host) { return address.rawValue.first == 127 }
    if let address = IPv6Address(host) { return address.isLoopback }
    return false
  }

  /// The address to load for `url`. Another site gets the real names, since a sign-in page only
  /// returns to an address it knows.
  static func standIn(_ url: URL) -> URL {
    guard let host = url.host(percentEncoded: false)?.lowercased(), hostsByStandIn[host] == nil
    else { return url }
    guard isLoopbackHost(host) else { return shown(url) }
    let standIn = hostsByStandIn.first { $0.value == host }?.key
    return replacingHost(url, with: standIn ?? localhostStandIn)
  }

  static func shown(_ url: URL) -> URL {
    let address = url.absoluteString
    let real = hostsByStandIn.reduce(address) {
      $0.replacingOccurrences(of: $1.key, with: $1.value, options: .caseInsensitive)
    }
    return real == address ? url : URL(string: real) ?? url
  }

  private static func replacingHost(_ url: URL, with host: String) -> URL {
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return url
    }
    components.host = host
    return components.url ?? url
  }
}
