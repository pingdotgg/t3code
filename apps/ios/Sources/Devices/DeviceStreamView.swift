import AVFoundation
import UIKit

private final class DeviceCanvas: UIView {
    override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
    var display: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }
    var renderer: AVSampleBufferVideoRenderer { display.sampleBufferRenderer }
}

final class DeviceStreamView: UIView {
    let device: ThreadDevice
    private let environment: SavedEnvironment
    private let canvas = DeviceCanvas()
    private let still = UIImageView()
    private var size = CGSize.zero
    private var videoSize = CGSize.zero
    private var input: DeviceInput
    private var activeTouch: UITouch?
    private var lastHome: ContinuousClock.Instant?
    private var peer: DevicePeerVideo?
    private var stopped = false
    private var hasVideo = false
    private var retriedInput = false
    private var jobs: [Task<Void, Never>] = []
    private var timeout: Task<Void, Never>?
    private var output: AsyncStream<URLSessionWebSocketTask.Message>.Continuation?
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.timeoutIntervalForRequest = 15
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()

    var onChange: (() -> Void)?
    var onFailure: ((_ leaseEnded: Bool) -> Void)?
    var streaming: Bool { !stopped && size != .zero }
    var interactive: Bool { streaming && output != nil && input.ready && device.allowsInput(environment.permissions) }
    var notice: String? {
        if !device.allowsInput(environment.permissions) { return String(localized: "View only") }
        if output == nil { return String(localized: "Reload the stream to reconnect device controls.") }
        if input.unavailable { return String(localized: "Device input is unavailable.") }
        return interactive ? nil : String(localized: "Connecting device controls…")
    }

    init(device: ThreadDevice, environment: SavedEnvironment) {
        self.device = device
        self.environment = environment
        input = DeviceInput(target: device.target)
        super.init(frame: .zero)
        clipsToBounds = true
        canvas.isUserInteractionEnabled = false
        canvas.isAccessibilityElement = true
        canvas.accessibilityLabel = device.name
        canvas.accessibilityTraits = [.image, .allowsDirectInteraction]
        addSubview(canvas)
        still.contentMode = .scaleAspectFit
        canvas.addSubview(still)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(videoChanged), name: .AVSampleBufferDisplayLayerReadyForDisplayDidChange, object: canvas.layer)
        center.addObserver(self, selector: #selector(decodeFailed), name: .AVSampleBufferDisplayLayerFailedToDecode, object: canvas.layer)
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        timeout?.cancel()
        jobs.forEach { $0.cancel() }
        output?.finish()
        session.invalidateAndCancel()
        if let peer { Task { @MainActor in peer.stop() } }
    }

    func stop() {
        guard !stopped else { return }
        endTouch()
        stopped = true
        timeout?.cancel()
        output?.finish()
        output = nil
        jobs.forEach { $0.cancel() }
        session.invalidateAndCancel()
        peer?.stop()
        peer = nil
        canvas.renderer.flush()
    }

    func start() {
        guard environment.permissions.contains("orchestration:read"), !stopped else { return }
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            self?.fail()
        }
        let target = device.target
        jobs.append(Task { [weak self, environment, session] in
            let settings = await Self.settings(environment.id, target, session)
            guard let self, !stopped, let video = device.video(permissions: environment.permissions,
                                                               webRTC: settings["transport"] == "webrtc") else { return }
            switch video {
            case .helper: startHelper()
            case .socket: break
            case .peer: startPeer(settings)
            case .snapshots: startSnapshots()
            }
            if device.allowsInput(environment.permissions) {
                startSocket(video: video == .socket, prime: video == .helper && !target.simlock)
            } else if target.platform == .ios && !target.simlock {
                jobs.append(Task { [weak self] in
                    guard let data = try? await EnvironmentAuth.shared.data(for: environment.id, path: target.path(.config)),
                          let config = try? JSON(data: data), let self, !stopped else { return }
                    input.configure(config)
                    setNeedsLayout()
                })
            }
        })
    }

    private static func settings(_ id: String, _ target: ThreadDevice.Target, _ session: URLSession) async -> JSON {
        guard !target.simlock, var request = try? await EnvironmentAuth.shared.request(for: id, path: target.path(.settings)) else {
            return .null
        }
        request.timeoutInterval = 5
        guard let (data, _) = try? await session.data(for: request), let api = try? JSON(data: data) else { return .null }
        return api["streamSettings"] == .null ? api["stream"] : api["streamSettings"]
    }

    private func startHelper() {
        jobs.append(Task { [weak self, environment, device] in
            do {
                let request = try await EnvironmentAuth.shared.request(for: environment.id, path: device.target.path(.video))
                guard let self, !stopped else { return }
                let task = session.dataTask(with: request)
                task.delegate = DeviceVideoFeed(renderer: canvas.renderer) { [weak self] event in
                    Task { @MainActor [weak self] in self?.received(event) }
                }
                task.resume()
            } catch { self?.fail() }
        })
    }

    private func received(_ event: DeviceVideoFeed.Event) {
        guard !stopped else { return }
        switch event {
        case .size(let size): resizedVideo(size)
        case .seed(let data):
            if !hasVideo, let image = UIImage(data: data) { show(image.size, still: image) }
        case .leaseEnded: fail(leaseEnded: true)
        case .failed: fail()
        case .requiresWebRTC:
            jobs.append(Task { [weak self, environment, device, session] in
                let settings = await Self.settings(environment.id, device.target, session)
                self?.startPeer(settings)
            })
        }
    }

    private func startPeer(_ settings: JSON) {
        guard !stopped, peer == nil else { return }
        let video = DevicePeerVideo(environmentID: environment.id, target: device.target, settings: settings)
        peer = video
        video.onSize = { [weak self] in self?.show($0) }
        video.onFailure = { [weak self] in self?.fail() }
        canvas.addSubview(video.view)
        setNeedsLayout()
    }

    private func startSnapshots() {
        jobs.append(Task { [weak self, environment, device] in
            do {
                while !Task.isCancelled {
                    let data = try await EnvironmentAuth.shared.data(for: environment.id, path: device.target.path(.screenshot), method: "POST")
                    guard let image = UIImage(data: data) else { throw EnvironmentAuthError.invalidResponse }
                    self?.show(image.size, still: image)
                    try await Task.sleep(for: .seconds(2))
                }
            } catch { self?.fail() }
        })
    }

    private func startSocket(video: Bool, prime: Bool) {
        let target = device.target
        let renderer = canvas.renderer
        let outgoing = AsyncStream<URLSessionWebSocketTask.Message>.makeStream(bufferingPolicy: .bufferingOldest(128))
        output = outgoing.continuation
        jobs.append(Task.detached(priority: .userInitiated) { [weak self, session, environment] in
            var connection: URLSessionWebSocketTask?
            do {
                // Starting a capture once lets serve-sim admit input on an otherwise idle simulator.
                if prime, var request = try? await EnvironmentAuth.shared.request(for: environment.id, path: target.path(.prime)) {
                    request.timeoutInterval = 2
                    if let (bytes, _) = try? await session.bytes(for: request) {
                        var iterator = bytes.makeAsyncIterator()
                        _ = try? await iterator.next()
                        bytes.task.cancel()
                    }
                }
                let url = try await Self.socketURL(environment.id, target.path(.socket(video: video)), session: session)
                try Task.checkCancellation()
                let socket = session.webSocketTask(with: url)
                connection = socket
                socket.maximumMessageSize = 16 * 1024 * 1024
                socket.resume()
                defer { socket.cancel(with: .goingAway, reason: nil) }
                let reset = URLSessionWebSocketTask.Message.string(#"{"type":"reset-video","ack":false}"#)
                if video { try await socket.send(reset) }
                else if !target.usesHelper {
                    try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, Error>) in
                        socket.sendPing { error in
                            if let error { reply.resume(throwing: error) } else { reply.resume() }
                        }
                    }
                }
                await self?.socketOpened()
                let writer = Task {
                    do {
                        for await message in outgoing.stream {
                            try Task.checkCancellation()
                            try await socket.send(message)
                        }
                    } catch { socket.cancel() }
                }
                defer { writer.cancel() }
                var decoder = DeviceVideoRenderer(renderer)
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    try Task.checkCancellation()
                    switch message {
                    case .data(let data) where target.usesHelper:
                        await self?.receiveInput(data)
                    case .data(let data) where video:
                        let frame = AndroidVideoFrame(data)
                        if let format = frame.format { try decoder.configure(format) }
                        if let size = try decoder.display(frame.sample, key: frame.key) { await self?.resizedVideo(size) }
                    case .string(let text) where video:
                        if (try? JSON(data: Data(text.utf8)))?["type"] == "video-session" {
                            decoder = DeviceVideoRenderer(renderer)
                            outgoing.continuation.yield(reset)
                        }
                    default: break
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                if connection?.closeCode.rawValue == 4001 { await self?.fail(leaseEnded: true) }
                else if video { await self?.fail() }
                else { await self?.inputDisconnected() }
            }
        })
    }

    nonisolated private static func socketURL(_ id: String, _ path: String, session: URLSession) async throws -> URL {
        let request = try await EnvironmentAuth.shared.request(for: id, path: "/api/auth/websocket-ticket/media", method: "POST")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let ticket = try JSON(data: data)["ticket"].string,
              !ticket.isEmpty, let url = URL(string: path, relativeTo: request.url)?.absoluteURL,
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw EnvironmentAuthError.invalidResponse }
        parts.scheme = url.scheme == "https" ? "wss" : "ws"
        parts.queryItems = (parts.queryItems ?? []) + [.init(name: "wsTicket", value: ticket)]
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let socket = parts.url else { throw EnvironmentAuthError.invalidResponse }
        return socket
    }

    private func socketOpened() {
        guard !stopped else { return }
        input.opened()
        onChange?()
    }

    private func inputDisconnected() {
        guard !stopped else { return }
        activeTouch = nil
        input.disconnected()
        output?.finish()
        output = nil
        if !retriedInput {
            retriedInput = true
            startSocket(video: false, prime: false)
        }
        onChange?()
    }

    private func receiveInput(_ data: Data) {
        guard !stopped, data.first == 0x82 || data.first == 0x83 else { return }
        let rotation = input.rotation
        input.receive(data)
        if !input.ready || input.rotation != rotation { endTouch() }
        setNeedsLayout()
        onChange?()
    }

    private func resizedVideo(_ dimensions: CGSize) {
        videoSize = dimensions
        if canvas.display.isReadyForDisplay { show(dimensions) }
    }

    @objc nonisolated private func videoChanged() {
        Task { @MainActor [weak self] in
            guard let self, canvas.display.isReadyForDisplay else { return }
            show(videoSize)
        }
    }

    @objc nonisolated private func decodeFailed() {
        Task { @MainActor [weak self] in self?.fail() }
    }

    private func show(_ dimensions: CGSize, still image: UIImage? = nil) {
        guard !stopped, dimensions.width > 0, dimensions.height > 0 else { return }
        timeout?.cancel()
        if image == nil { hasVideo = true }
        still.image = image
        if size != dimensions {
            endTouch()
            size = dimensions
            setNeedsLayout()
            onChange?()
        }
    }

    private func fail(leaseEnded: Bool = false) {
        guard !stopped else { return }
        stop()
        onFailure?(leaseEnded)
    }

    private func send(_ message: URLSessionWebSocketTask.Message?) {
        guard interactive, let message, let output else { return }
        if case .dropped = output.yield(message) { fail() }
    }

    func press(_ button: DeviceInput.Button) {
        let now = ContinuousClock.now
        let doubleHome = button == .home && lastHome.map { $0.duration(to: now) < .milliseconds(400) } == true
        lastHome = button == .home && !doubleHome ? now : nil
        send(input.press(doubleHome ? .switcher : button))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let raw = size == .zero ? CGSize(width: 9, height: 19.5) : size
        let rotation = input.rotation
        let sideways = rotation == .left || rotation == .right
        let fit = min(bounds.width / (sideways ? raw.height : raw.width), bounds.height / (sideways ? raw.width : raw.height))
        canvas.bounds = CGRect(x: 0, y: 0, width: raw.width * fit, height: raw.height * fit)
        canvas.center = CGPoint(x: bounds.midX, y: bounds.midY)
        canvas.transform = CGAffineTransform(rotationAngle: rotation.angle)
        still.frame = canvas.bounds
        peer?.view.frame = canvas.bounds
    }

    // UIKit inverts the canvas transform, so the host always gets raw framebuffer coordinates.
    private func touch(_ phase: DeviceInput.Phase, _ touch: UITouch) {
        let point = touch.location(in: canvas)
        guard canvas.bounds.width > 0, canvas.bounds.height > 0 else { return }
        send(input.touch(phase, at: CGPoint(x: point.x / canvas.bounds.width, y: point.y / canvas.bounds.height)))
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard interactive, activeTouch == nil, let first = touches.first, canvas.bounds.contains(first.location(in: canvas)) else { return }
        activeTouch = first
        touch(.begin, first)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if let activeTouch, touches.contains(activeTouch) { touch(.move, activeTouch) }
    }

    private func endTouch() {
        guard let touch = activeTouch else { return }
        activeTouch = nil
        self.touch(.end, touch)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        if let activeTouch, touches.contains(activeTouch) { endTouch() }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { endTouch() }
}
