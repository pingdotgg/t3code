import Network
import WebKit

final class LocalPreviewViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, UITextFieldDelegate {
    var openOnHost: ((URL) -> Void)?
    var previewEnabled: (() -> Bool)?
    private let target: LocalPreviewTarget
    private let environment: SavedEnvironment
    private let rpc: RPCClient
    private var current: URL
    private var tunnel: LocalPreviewTunnel?
    private var loading: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var page: WKWebView?
    private var location: NSKeyValueObservation?
    private var navigating = false
    private let address = UITextField()
    private let notice = UILabel()
    private lazy var previous = UIBarButtonItem(image: UIImage(systemName: "arrow.left"),
                                                primaryAction: UIAction { [weak self] _ in self?.page?.goBack() })
    private lazy var refresh = UIBarButtonItem(systemItem: .refresh, primaryAction: UIAction { [weak self] _ in
        guard let self else { return }
        if let page { page.reload() } else { start() }
    })
    private lazy var cancel = UIBarButtonItem(systemItem: .stop, primaryAction: UIAction { [weak self] _ in
        guard let self else { return }
        if let page, page.backForwardList.currentItem != nil {
            page.stopLoading()
            navigationItem.rightBarButtonItems = [refresh, previous]
        } else { fail() }
    })

    init(_ target: LocalPreviewTarget, environment: SavedEnvironment, rpc: RPCClient) {
        self.target = target
        current = target.url
        self.environment = environment
        self.rpc = rpc
        super.init(nibName: nil, bundle: nil)
        title = "localhost:\(target.port)"
    }

    required init?(coder: NSCoder) { nil }

    deinit {
        loading?.cancel()
        connection?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.largeTitleDisplayMode = .never
        previous.accessibilityLabel = String(localized: "Previous page")
        previous.isEnabled = false
        navigationItem.rightBarButtonItems = [refresh, previous]
        address.accessibilityLabel = String(localized: "Browser address")
        address.borderStyle = .roundedRect
        address.clearButtonMode = .whileEditing
        address.keyboardType = .URL
        address.autocapitalizationType = .none
        address.autocorrectionType = .no
        address.smartQuotesType = .no
        address.smartDashesType = .no
        address.returnKeyType = .go
        address.delegate = self
        address.text = target.original.absoluteString
        address.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let locationBar = UIStackView(arrangedSubviews: [address])
        if openOnHost != nil {
            let host = UIButton(type: .system)
            host.setImage(UIImage(systemName: "desktopcomputer"), for: .normal)
            host.accessibilityLabel = String(localized: "Open on host")
            host.addAction(UIAction { [weak self] _ in
                guard let self else { return }
                openOnHost?(target.displayURL(current))
            }, for: .touchUpInside)
            host.widthAnchor.constraint(equalToConstant: 44).isActive = true
            locationBar.addArrangedSubview(host)
        }
        locationBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(locationBar)
        notice.numberOfLines = 0
        notice.font = .preferredFont(forTextStyle: .body)
        notice.adjustsFontForContentSizeCategory = true
        notice.textAlignment = .center
        notice.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(notice)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            locationBar.topAnchor.constraint(equalTo: safe.topAnchor),
            locationBar.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 8),
            locationBar.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -8),
            locationBar.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            notice.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            notice.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            notice.centerYAnchor.constraint(equalTo: safe.centerYAnchor)
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(stop), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(start), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        start()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // A saved tool stack can leave the window during a fold or a tab switch.
        // WebKit suspends its hidden page. The live RPC subscription still owns access.
        if previewEnabled?() != true { stop() }
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        if viewIfLoaded?.window == nil { stop() }
    }

    func refreshAccess() {
        if connection != nil, previewEnabled?() != true { fail(.disabled) }
    }

    @objc func stop() {
        connection?.cancel()
        connection = nil
        loading?.cancel()
        loading = nil
        tunnel = nil
        location = nil
        navigating = false
        page?.navigationDelegate = nil
        page?.uiDelegate = nil
        page?.stopLoading()
        page?.removeFromSuperview()
        page = nil
        previous.isEnabled = false
    }

    @objc private func start() {
        guard viewIfLoaded?.window != nil, connection == nil else { return }
        guard environment.permissions.contains("terminal:operate"), previewEnabled?() == true else { fail(.disabled); return }
        navigationItem.rightBarButtonItems = [cancel, previous]
        notice.text = String(localized: "Connecting…")
        connection = Task { [weak self, rpc] in
            let active = await rpc.connection
            for await state in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled else { return }
                guard let active, state == .connected, await rpc.connectedSocketID == active.socketID else {
                    if !Task.isCancelled { self?.fail() }
                    return
                }
                if !Task.isCancelled, self?.tunnel == nil { self?.listen(on: active.socketID, environment: active.environment) }
            }
        }
    }

    private func listen(on id: Int, environment: SavedEnvironment) {
        do {
            let bridge = try LocalPreviewTunnel(target: target, environment: environment, rpc: rpc, socketID: id)
            tunnel = bridge
            bridge.start { [weak self, target] proxy in
                self?.loading = Task { [weak self, target] in
                    do {
                        let rules = try await Self.contentRules(for: target)
                        guard !Task.isCancelled else { return }
                        self?.open(proxy: proxy, rules: rules)
                    } catch { if !Task.isCancelled { self?.fail() } }
                }
            } failed: { [weak self, weak bridge] reason in
                // A failed subresource or an HMR retry must not erase an open form.
                guard let self, let bridge, tunnel === bridge,
                      navigating || page == nil || reason == .disabled else { return }
                fail(reason)
            }
        } catch { fail() }
    }

    private static func contentRules(for target: LocalPreviewTarget) async throws -> WKContentRuleList {
        // A proxy alone cannot prevent a subresource from reaching the phone's own localhost.
        let port = target.port == 80 ? "" : ":\(target.port)"
        let rules = #"""
            [
              {"trigger":{"url-filter":".*"},"action":{"type":"block"}},
              {"trigger":{"url-filter":"^http://t3lo[.]test\#(port)/"},"action":{"type":"ignore-previous-rules"}},
              {"trigger":{"url-filter":"^ws://t3lo[.]test\#(port)/"},"action":{"type":"ignore-previous-rules"}},
              {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
              {"trigger":{"url-filter":"^blob:http://t3lo[.]test\#(port)/"},"action":{"type":"ignore-previous-rules"}}
            ]
            """#
        let id = UUID().uuidString
        guard let store = WKContentRuleListStore.default(),
              let list = try await store.compileContentRuleList(forIdentifier: id, encodedContentRuleList: rules)
        else { throw URLError(.cannotLoadFromNetwork) }
        try await store.removeContentRuleList(forIdentifier: id)
        return list
    }

    private func open(proxy: ProxyConfiguration, rules: WKContentRuleList) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.websiteDataStore.proxyConfigurations = [proxy]
        config.userContentController.add(rules)
        config.preferences.inactiveSchedulingPolicy = .suspend
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        web.isOpaque = false
        web.backgroundColor = .black
        web.translatesAutoresizingMaskIntoConstraints = false
        view.insertSubview(web, at: 0)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            web.topAnchor.constraint(equalTo: address.bottomAnchor, constant: 4),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        page = web
        // History API navigation can change a dev app's URL without a new page load.
        location = web.observe(\.url) { [weak self] web, _ in
            Task { @MainActor [weak self, weak web] in
                guard let self, let web, page === web, let url = web.url, target.allows(url) else { return }
                current = url
                if !address.isFirstResponder { address.text = target.displayURL(url).absoluteString }
                previous.isEnabled = web.canGoBack
            }
        }
        web.load(URLRequest(url: current, timeoutInterval: 20))
    }

    private func fail(_ reason: LocalPreviewFailure = .unavailable) {
        stop()
        navigationItem.rightBarButtonItems = [refresh, previous]
        switch reason {
        case .disabled: notice.text = String(localized: "This machine has turned off local previews.")
        case .refused: notice.text = String(localized: "The local server refused the connection. Start it on this machine and reload.")
        case .outdated: notice.text = String(localized: "Update T3 Code on this machine to preview local servers.")
        case .unavailable: notice.text = String(localized: "Couldn’t open this local server. Check the port and preview tunnel, then reload.")
        }
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { textField.selectAll(nil) }

    func textFieldDidEndEditing(_ textField: UITextField) {
        textField.text = target.displayURL(current).absoluteString
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        let next = target.navigationURL(textField.text ?? "")
        textField.resignFirstResponder()
        guard let next else {
            let alert = UIAlertController(title: String(localized: "Keep the same server and port."), message: nil, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
            present(alert, animated: true)
            return true
        }
        current = next
        address.text = target.displayURL(next).absoluteString
        if let page { page.load(URLRequest(url: current, timeoutInterval: 20)) }
        else { start() }
        return true
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard page === webView, action.targetFrame != nil, target.allows(action.request.url), !action.shouldPerformDownload else {
            decisionHandler(.cancel)
            if page === webView, action.targetFrame?.isMainFrame == true {
                let alert = UIAlertController(title: String(localized: "This page tried to leave the selected server."),
                                              message: nil, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
                if view.window != nil, presentedViewController == nil { present(alert, animated: true) }
            }
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard page === webView else { return }
        navigating = true
        tunnel?.lastFailure = nil
        navigationItem.rightBarButtonItems = [cancel, previous]
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard page === webView else { return }
        navigating = false
        notice.text = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard page === webView else { return }
        navigating = false
        navigationItem.rightBarButtonItems = [refresh, previous]
        notice.text = nil
        previous.isEnabled = webView.canGoBack
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard page === webView else { return }
        navigating = false
        navigationItem.rightBarButtonItems = [refresh, previous]
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        // WebKit also reports a cancelled redirect as a policy interruption.
        // Keep the last committed page, including any unsaved form state.
        if failure.domain == "WebKitErrorDomain", failure.code == 102, webView.backForwardList.currentItem != nil { return }
        fail(tunnel?.lastFailure ?? .unavailable)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if page === webView { fail() }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    @available(iOS 18.4, *)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) { completionHandler(nil) }
}
