import WebKit

@MainActor
final class OutputPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    private static let origin = URL(string: "https://output.invalid/")!
    let web: WKWebView
    private let actions: OutputActions
    private let host: MCPAppHost?
    private let interactive: Bool
    private var document: String?
    private var initial = true
    private var frameStarted = false
    private var rendered = false
    private var suspended = false
    var onLoad: (() -> Void)?
    var onError: ((String) -> Void)?

    // Start WebKit for a visible result without loading a URL or any tool data.
    // Each document gets its own ephemeral store, even on the same machine.
    @MainActor final class Preparation {
        weak var cell: UIView?
        private var web: WKWebView?

        init(cell: UIView, list: UIScrollView) {
            self.cell = cell
            Task { [weak self, weak list] in
                try? await Task.sleep(for: .milliseconds(500))
                guard let self, let cell = self.cell, cell.window?.isKeyWindow == true, let list,
                      !list.isTracking, !list.isDecelerating, list.bounds.intersects(cell.convert(cell.bounds, to: list))
                else { return }
                start()
            }
        }

        func start() {
            guard web == nil else { return }
            web = WKWebView(frame: .zero, configuration: OutputPage.configuration(interactive: true))
        }

        fileprivate func take() -> WKWebView? {
            cell = nil
            defer { web = nil }
            return web
        }
    }

    private static func configuration(interactive: Bool) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.inactiveSchedulingPolicy = .suspend
        config.ignoresViewportScaleLimits = true
        config.defaultWebpagePreferences.allowsContentJavaScript = interactive
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsAirPlayForMediaPlayback = false
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = .all
        return config
    }

    init(data: Data, interactive: Bool, actions: OutputActions, host: MCPAppHost? = nil,
         preparation: Preparation? = nil) async throws {
        let ready = interactive ? preparation?.take() : nil
        let config = ready?.configuration ?? Self.configuration(interactive: interactive)
        // The origin parser admits only a scheme, DNS labels, an optional leading wildcard and a port.
        let network = host?.network ?? OutputNetwork()
        let sites = network.origins
        let allowed =
            ["data:", "blob:", "about:", "https://output[.]invalid/$"]
            + sites.map { origin in
                let canonical = origin.hasSuffix(":443") ? String(origin.dropLast(4)) : origin
                return canonical.replacingOccurrences(of: ".", with: "[.]")
                    .replacingOccurrences(of: "*[.]", with: "[a-z0-9.-]+[.]") + "/"
            }
        let exceptions = allowed.map { pattern in
            #"{"trigger":{"url-filter":"^\#(pattern)"},"action":{"type":"ignore-previous-rules"}}"#
        }
        let rules = """
            [
              {"trigger":{"url-filter":".*"},"action":{"type":"block"}},
              \(exceptions.joined(separator: ","))
            ]
            """
        guard let store = WKContentRuleListStore.default() else { throw URLError(.cannotLoadFromNetwork) }
        let identifier = sites.isEmpty ? "OutputLocal" : UUID().uuidString
        guard
            let list = try await store.compileContentRuleList(forIdentifier: identifier, encodedContentRuleList: rules)
        else { throw URLError(.cannotLoadFromNetwork) }
        if !sites.isEmpty { try await store.removeContentRuleList(forIdentifier: identifier) }
        try Task.checkCancellation()
        config.userContentController.add(list)
        let relay = OutputRelay()
        if interactive {
            config.userContentController.add(relay, contentWorld: .defaultClient, name: "output")
        }
        if interactive, host == nil {
            config.userContentController.addUserScript(
                WKUserScript(
                    source: Self.htmlActions, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient)
            )
        }
        self.interactive = interactive
        self.actions = actions
        self.host = host
        web = ready ?? WKWebView(frame: .zero, configuration: config)
        super.init()
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        web.isFindInteractionEnabled = true
        web.isUserInteractionEnabled = false
        web.accessibilityElementsHidden = true
        web.isOpaque = false
        web.backgroundColor = .black
        web.scrollView.backgroundColor = .black
        relay.page = self
        let headers = [
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": network.policy(interactive: interactive, app: host != nil),
            "Permissions-Policy":
                "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=()",
            "X-DNS-Prefetch-Control": "off", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
        ]
        guard let response = HTTPURLResponse(url: Self.origin, statusCode: 200, httpVersion: nil, headerFields: headers)
        else { throw URLError(.badServerResponse) }

        // The WebView never sees a signed URL, local file path or client session.
        if let host {
            document = String(decoding: data, as: UTF8.self)
            host.post = { [weak self] message in self?.post(message) }
            let shell = """
                <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
                <style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;color-scheme:dark}</style><body>
                """
            web.loadSimulatedRequest(URLRequest(url: Self.origin), response: response, responseData: Data(shell.utf8))
        } else {
            web.loadSimulatedRequest(URLRequest(url: Self.origin), response: response, responseData: data)
        }
    }

    func resize() { host?.resize(web.bounds.size) }
    func setInline(_ inline: Bool) {
        host?.setInline(inline)
        resize()
    }

    // Only retain local documents with no request in flight. Detaching lets WebKit
    // suspend scripts and layout. Block the bridge immediately, before WebKit idles.
    func suspendForText() -> Bool {
        guard interactive, rendered, !web.isLoading, host?.canSuspend != false else { return false }
        suspended = true
        web.findInteraction?.dismissFindNavigator()
        web.setAllMediaPlaybackSuspended(true)
        web.removeFromSuperview()
        return true
    }

    func resume(inline: Bool) {
        setInline(inline)
        suspended = false
        web.setAllMediaPlaybackSuspended(false)
        host?.sendContext()
    }

    func stop() {
        host?.stop()
        actions.cancel()
        web.configuration.userContentController.removeScriptMessageHandler(
            forName: "output", contentWorld: .defaultClient)
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.stopLoading()
        web.removeFromSuperview()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if host == nil { reveal(); return }
        guard let document else { return }
        self.document = nil
        resize()
        web.callAsyncJavaScript(Self.relay, arguments: ["html": document], in: nil, in: .defaultClient) {
            [weak self] result in
            switch result {
            case .success: self?.reveal()
            case .failure: self?.unavailable()
            }
        }
    }

    private func reveal() {
        guard web.navigationDelegate === self, !rendered else { return }
        rendered = true
        web.isUserInteractionEnabled = true
        web.accessibilityElementsHidden = false
        onLoad?()
    }

    private func post(_ message: JSON) {
        guard !suspended, let data = try? JSONEncoder().encode(message) else { return }
        web.callAsyncJavaScript(
            "window.sendToApp?.(JSON.parse(json))", arguments: ["json": String(decoding: data, as: UTF8.self)],
            in: nil, in: .defaultClient, completionHandler: nil)
    }

    private func unavailable() {
        onError?(String(localized: "This app could not connect. Try Result or Static."))
    }

    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.webView === web, message.frameInfo.isMainFrame, let text = message.body as? String else { return }
        if host != nil, text == "unavailable" {
            unavailable()
            return
        }
        guard !suspended else { return }
        if host == nil {
            guard interactive, text.utf8.count <= 8192, let url = MCPApp.link(text) else { return }
            Task { [weak self] in
                guard let self, !suspended, web.navigationDelegate === self else { return }
                try? await actions.open(url)
            }
            return
        }
        guard text.utf8.count <= 256 * 1024, let value = try? JSON(data: Data(text.utf8)) else { return }
        host?.receive(value)
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let url = action.request.url
        if initial, action.targetFrame?.isMainFrame == true, url == Self.origin {
            initial = false
            decisionHandler(.allow)
            return
        }
        if host != nil, !frameStarted, action.targetFrame?.isMainFrame == false, url?.absoluteString == "about:srcdoc" {
            frameStarted = true
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        completionHandler(
            challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
                ? .performDefaultHandling : .cancelAuthenticationChallenge, nil)
    }

    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) { decisionHandler(.deny) }

    @available(iOS 18.4, *)
    func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void
    ) { completionHandler(nil) }

    func webView(
        _ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
        completionHandler: @escaping (UIContextMenuConfiguration?) -> Void
    ) { completionHandler(nil) }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        onError?(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as? URLError)?.code == .cancelled { return }
        onError?(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        onError?(String(localized: "The preview closed."))
    }

    // The frame's window survives navigation. Accept only the server bootstrap's first port,
    // and ask that document to acknowledge each request before forwarding it to the host.
    private static let relay = #"""
        const frame = document.createElement("iframe");
        frame.sandbox = "allow-scripts allow-forms";
        frame.referrerPolicy = "no-referrer";
        const send = value => window.webkit.messageHandlers.output.postMessage(value);
        const pending = new Map();
        let port, next = 0, loaded = false, stopped = false;
        function stop() {
          if (stopped) return;
          stopped = true;
          port?.close();
          pending.clear();
          send("unavailable");
        }
        // Keep the text result in place until the sandbox has had a chance to paint.
        const rendered = new Promise(resolve => {
          frame.onload = () => {
            if (loaded) return stop();
            loaded = true;
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          };
        });
        window.addEventListener("message", event => {
          if (stopped || event.source !== frame.contentWindow) return;
          if (!port) {
            if (event.data?.t3 !== "t3-mcp-app-document" || !event.ports[0]) return stop();
            port = event.ports[0];
            port.onmessage = ({data}) => {
              if (stopped || !pending.has(data?.alive)) return;
              send(pending.get(data.alive));
              pending.delete(data.alive);
            };
            return;
          }
          if (pending.size >= 16) return;
          let json;
          try { json = JSON.stringify(event.data); } catch { return; }
          if (!json || new TextEncoder().encode(json).length > 262144) return;
          pending.set(++next, json);
          port.postMessage({alive: next});
        });
        window.sendToApp = message => { if (!stopped) port?.postMessage({message, origin: location.origin}); };
        frame.srcdoc = html;
        document.body.append(frame);
        await rendered;
        """#

    // Keep image inspection inside the sandbox, including blob URLs that have no native equivalent.
    private static var htmlActions: String {
        let close = String(localized: "Close")
        let encoded = (try? JSONEncoder().encode(close)) ?? Data(#""×""#.utf8)
        return """
            const theme = document.querySelector("style#t3-theme");
            if (theme) theme.append(":root{color-scheme:dark;--background:#000;--foreground:#fff}");
            // The html_render bootstrap targets a new window. The sandbox does not allow popups.
            window.addEventListener("click", event => {
              if (!event.isTrusted || event.defaultPrevented) return;
              const link = event.composedPath().find(el => el.matches?.("a[href]"));
              if (!link) return;
              const url = new URL(link.getAttribute("href"), document.baseURI);
              if (url.origin === location.origin) {
                if (url.hash) {
                  event.preventDefault();
                  document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
                }
                return;
              }
              if (url.protocol !== "https:" && url.protocol !== "http:") return;
              event.preventDefault();
              window.webkit.messageHandlers.output.postMessage(url.href);
            }, true);
            window.addEventListener("click", event => {
              const image = event.composedPath()[0];
              if (!event.isTrusted || event.defaultPrevented || image?.tagName !== "IMG" ||
                  image.closest("a[href],button,dialog")) return;
              const images = Array.from(document.images).filter(i => !i.closest("a[href],button,dialog"));
              let index = images.indexOf(image);
              if (index < 0) return;
              const dialog = document.createElement("dialog");
              dialog.style.cssText = "box-sizing:border-box;width:100%;height:100%;max-width:100%;max-height:100%;border:0;background:black;color:white;text-align:center";
              const large = document.createElement("img");
              large.style.cssText = "display:block;width:100%;height:calc(100% - 56px);object-fit:contain";
              dialog.append(large);
              function show(offset) {
                index = (index + offset + images.length) % images.length;
                large.src = images[index].currentSrc || images[index].src;
                large.alt = images[index].alt;
              }
              function button(label, action) {
                const b = document.createElement("button");
                b.textContent = label; b.style.cssText = "min-width:48px;min-height:44px;font:17px system-ui";
                b.onclick = action; dialog.append(b);
              }
              if (images.length > 1) button("‹", () => show(-1));
              button(\(String(decoding: encoded, as: UTF8.self)), () => dialog.close());
              if (images.length > 1) button("›", () => show(1));
              dialog.onclose = () => dialog.remove();
              document.body.append(dialog);
              show(0); dialog.showModal();
            });
            """
    }
}

@MainActor
private final class OutputRelay: NSObject, WKScriptMessageHandler {
    weak var page: OutputPage?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        page?.receive(message)
    }
}
