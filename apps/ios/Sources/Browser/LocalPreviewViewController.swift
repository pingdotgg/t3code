import Network
import WebKit

final class LocalPreviewViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    var openOnHost: (() -> Void)?
    private let target: LocalPreviewTarget
    private let environment: SavedEnvironment
    private let rpc: RPCClient
    private var tunnel: LocalPreviewTunnel?
    private var loading: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var page: WKWebView?
    private let notice = UILabel()
    private let fallback = UIButton(configuration: .plain())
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
        notice.numberOfLines = 0
        notice.font = .preferredFont(forTextStyle: .body)
        notice.adjustsFontForContentSizeCategory = true
        notice.textAlignment = .center
        fallback.setTitle(String(localized: "Open on host"), for: .normal)
        fallback.addAction(UIAction { [weak self] _ in self?.openOnHost?() }, for: .touchUpInside)
        fallback.isHidden = true
        let status = UIStackView(arrangedSubviews: [notice, fallback])
        status.axis = .vertical
        status.spacing = 8
        status.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(status)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            status.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            status.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            status.centerYAnchor.constraint(equalTo: safe.centerYAnchor)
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
        stop()
    }

    @objc private func stop() {
        connection?.cancel()
        connection = nil
        loading?.cancel()
        loading = nil
        tunnel = nil
        page?.navigationDelegate = nil
        page?.stopLoading()
        page?.removeFromSuperview()
        page = nil
        previous.isEnabled = false
    }

    @objc private func start() {
        guard viewIfLoaded?.window != nil, connection == nil else { return }
        navigationItem.rightBarButtonItems = [cancel, previous]
        fallback.isHidden = true
        notice.text = String(localized: "Connecting…")
        connection = Task { [weak self, rpc] in
            let id = await rpc.connectedSocketID
            for await state in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled else { return }
                guard let id, state == .connected, await rpc.connectedSocketID == id else {
                    if !Task.isCancelled { self?.fail() }
                    return
                }
                if !Task.isCancelled, self?.tunnel == nil { self?.listen(on: id) }
            }
        }
    }

    private func listen(on id: Int) {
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
            } failed: { [weak self] in self?.fail() }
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
            web.topAnchor.constraint(equalTo: safe.topAnchor),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        page = web
        web.load(URLRequest(url: target.url, timeoutInterval: 20))
    }

    private func fail() {
        stop()
        navigationItem.rightBarButtonItems = [refresh, previous]
        fallback.isHidden = openOnHost == nil
        notice.text = String(localized: "Couldn’t open this local server. Check the port and preview tunnel, then reload.")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard page === webView, action.targetFrame != nil, target.allows(action.request.url), !action.shouldPerformDownload else {
            decisionHandler(.cancel)
            if page === webView, action.targetFrame?.isMainFrame == true {
                let alert = UIAlertController(title: String(localized: "This page tried to leave the selected server."),
                                              message: nil, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
                if presentedViewController == nil { present(alert, animated: true) }
            }
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if page === webView { navigationItem.rightBarButtonItems = [cancel, previous] }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard page === webView else { return }
        navigationItem.rightBarButtonItems = [refresh, previous]
        notice.text = nil
        previous.isEnabled = webView.canGoBack
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard page === webView else { return }
        navigationItem.rightBarButtonItems = [refresh, previous]
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        // WebKit also reports a cancelled redirect as a policy interruption.
        // Keep the last committed page, including any unsaved form state.
        if failure.domain == "WebKitErrorDomain", failure.code == 102, webView.backForwardList.currentItem != nil { return }
        fail()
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
