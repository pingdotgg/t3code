import WebKit

// Expo and some local hubs only serve WebRTC. WebKit supplies the receive-only
// video decoder. Signaling and all device input stay on the native connection.
@MainActor
final class DevicePeerVideo: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    let view: WKWebView
    var onSize: ((CGSize) -> Void)?
    var onFailure: (() -> Void)?
    private let environmentID: String
    private let target: ThreadDevice.Target
    private let settings: JSON
    private let sessionID = UUID().uuidString.lowercased()
    private var negotiation: Task<Void, Never>?

    init(environmentID: String, target: ThreadDevice.Target, settings: JSON) {
        self.environmentID = environmentID
        self.target = target
        self.settings = settings
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = false
        config.allowsAirPlayForMediaPlayback = false
        view = WKWebView(frame: .zero, configuration: config)
        super.init()
        view.navigationDelegate = self
        view.isUserInteractionEnabled = false
        view.scrollView.isScrollEnabled = false
        view.isOpaque = false
        view.backgroundColor = .black
        config.userContentController.add(self, name: "video")
        view.loadHTMLString("""
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; media-src blob:">
            <style>html,body{height:100%;margin:0;background:black}video{width:100%;height:100%;object-fit:contain}</style>
            <video muted autoplay playsinline></video>
            """, baseURL: URL(string: "https://device.invalid/"))
    }

    func stop() {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "video")
        view.navigationDelegate = nil
        view.evaluateJavaScript("window.peer?.close()")
        view.removeFromSuperview()
        guard let negotiation else { return }
        negotiation.cancel()
        self.negotiation = nil
        Task { [environmentID, target, sessionID] in
            let body = try? JSONEncoder().encode(["sessionId": sessionID])
            _ = try? await EnvironmentAuth.shared.data(for: environmentID, path: target.path(.close), method: "POST", body: body)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onFailure?() }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard negotiation == nil else { return }
        negotiation = Task { [weak self] in
            guard let self else { return }
            do {
                let options: JSON = [
                    "iceServers": settings["iceServers"] == .null ? [] : settings["iceServers"],
                    "iceTransportPolicy": settings["iceTransportPolicy"] == "relay" ? "relay" : "all"
                ]
                let config = try JSONSerialization.jsonObject(with: JSONEncoder().encode(options))
                let offer = try await view.callAsyncJavaScript(Self.offer, arguments: ["config": config], in: nil, contentWorld: .page)
                guard let sdp = offer as? String else { throw EnvironmentAuthError.invalidResponse }
                try Task.checkCancellation()
                let body = try JSONEncoder().encode(["type": "offer", "sdp": sdp, "codec": "h264", "sessionId": sessionID])
                let data = try await EnvironmentAuth.shared.data(for: environmentID, path: target.path(.offer), method: "POST", body: body)
                let answer = try JSON(data: data)
                guard answer["type"] == "answer", let sdp = answer["sdp"].string else { throw EnvironmentAuthError.invalidResponse }
                try Task.checkCancellation()
                _ = try await view.callAsyncJavaScript("await window.peer.setRemoteDescription({type:'answer', sdp})",
                                                       arguments: ["sdp": sdp], in: nil, contentWorld: .page)
            } catch {
                if !Task.isCancelled { onFailure?() }
            }
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        guard let size = message.body as? [Int], size.count == 2, size[0] > 0, size[1] > 0 else {
            onFailure?()
            return
        }
        onSize?(CGSize(width: size[0], height: size[1]))
    }

    private static let offer = """
        const peer = window.peer = new RTCPeerConnection(config)
        const video = document.querySelector('video')
        const report = value => window.webkit.messageHandlers.video.postMessage(value)
        const transceiver = peer.addTransceiver('video', {direction: 'recvonly'})
        const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs ?? []
        const h264 = c => c.mimeType.toLowerCase() === 'video/h264'
        transceiver.setCodecPreferences?.(codecs.sort((a, b) => Number(h264(b)) - Number(h264(a))))
        peer.onconnectionstatechange = () => { if (peer.connectionState === 'failed') report([]) }
        peer.ontrack = event => {
            video.srcObject = new MediaStream([event.track])
            video.play().catch(() => report([]))
            let last = 0, width = 0, height = 0
            const frame = () => {
                last = performance.now()
                if (width !== video.videoWidth || height !== video.videoHeight) {
                    width = video.videoWidth
                    height = video.videoHeight
                    report([width, height])
                }
                video.requestVideoFrameCallback(frame)
            }
            video.requestVideoFrameCallback(frame)
            setInterval(() => { if (last && performance.now() - last > 15000) report([]) }, 5000)
        }
        await peer.setLocalDescription(await peer.createOffer())
        // The hub expects one complete offer and does not accept trickled candidates.
        if (peer.iceGatheringState !== 'complete') await new Promise(resolve => {
            const timer = setTimeout(resolve, 4000)
            peer.onicegatheringstatechange = () => {
                if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve() }
            }
        })
        return peer.localDescription.sdp
        """
}
