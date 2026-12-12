import Foundation
import Network

struct RPCSubscription: Equatable, Sendable {
    let requestID: Int
    let socketID: Int

    static var changed: RPCError {
        RPCError(String(localized: "The connection changed. Check the thread and try again."))
    }
}

actor RPCClient: ReviewConnection {
    enum DisconnectReason: Sendable { case reconnecting, signIn, error }
    enum Status: Equatable, Sendable {
        case connecting, connected, disconnected(String, DisconnectReason), closed
    }

    private let environmentID: String
    private let reviewRouting: ReviewRouting?
    private var preferred: SavedEnvironment?
    private var route: EnvironmentAuth.SocketRoute?
    private var nextRoute: URL?
    private var attempt = 0
    var connection: (socketID: Int, environment: SavedEnvironment)? {
        guard let connectedSocketID, let route else { return nil }
        return (connectedSocketID, route.environment)
    }

    func preferActiveRoute(_ active: SavedEnvironment, replacing previous: SavedEnvironment, on socketID: Int) async throws -> Bool {
        guard preferred == previous, connectedSocketID == socketID, route?.environment == active,
              let id = route?.id else { throw EnvironmentAuthError.routeChanged }
        try await EnvironmentAuth.shared.selectRoute(active, replacing: previous, promoting: id)
        preferred = active
        return route?.id == id && connectedSocketID == socketID
    }

    private let session = URLSession(configuration: .ephemeral, delegate: RejectRedirects(), delegateQueue: nil)
    private let network = NWPathMonitor()
    private var socket: URLSessionWebSocketTask?
    var connectedSocketID: Int? { status == .connected ? socket?.taskIdentifier : nil }
    private var outbox: AsyncStream<JSON>.Continuation?
    private var workers: [Task<Void, Never>] = []
    private var connectionAttempt: Task<Void, Never>?
    private var backoff = 0.5
    enum RetryPriority: Int { case idle, visible, queued }
    private var retryPriority = RetryPriority.idle
    private var sceneActive = false
    private let clientID = "mobile-" + UUID().uuidString
    private var lastActivity: (sent: ContinuousClock.Instant, scopes: Set<JSON>, lowPower: Bool)?
    private var retryQuicklyUntil = ContinuousClock.now
    private var connectedAt = ContinuousClock.now
    private var lastFrame = ContinuousClock.now
    private var probe: Task<Void, Never>?

    private var nextID = 0
    private var requests: [Int: RPCRequest] = [:]
    private var observers: [UUID: AsyncStream<Status>.Continuation] = [:]
    private var status: Status = .connecting {
        didSet {
            guard status != oldValue else { return }
            for observer in observers.values { observer.yield(status) }
        }
    }

    init(environmentID: String, preferred: SavedEnvironment? = nil, reviewRouting: ReviewRouting? = nil) {
        self.environmentID = environmentID
        self.reviewRouting = reviewRouting
        self.preferred = preferred
        network.pathUpdateHandler = { [weak self] path in
            if path.status == .satisfied { Task { await self?.networkChanged() } }
        }
        network.start(queue: .global(qos: .utility))
    }

    deinit {
        network.cancel()
        connectionAttempt?.cancel()
        probe?.cancel()
        for worker in workers { worker.cancel() }
        session.invalidateAndCancel()
        for request in requests.values { request.results.finish(throwing: CancellationError()) }
        for observer in observers.values { observer.finish() }
    }

    func statusUpdates(connect: Bool = true) -> AsyncStream<Status> {
        let (updates, observer) = AsyncStream<Status>.makeStream(bufferingPolicy: .bufferingNewest(1))
        observer.yield(status)
        if status == .closed {
            observer.finish()
        } else {
            let id = UUID()
            observers[id] = observer
            observer.onTermination = { [weak self] _ in Task { await self?.removeObserver(id) } }
            if connect { connectIfNeeded() }
        }
        return updates
    }

    private func removeObserver(_ id: UUID) {
        observers[id] = nil
    }

    func call(_ method: String, _ payload: JSON = [:], whileActive subscription: RPCSubscription? = nil) async throws -> JSON {
        if subscription == nil, let reviewRouting, method.hasPrefix("pullRequests."),
           let operation = ReviewRouting.Operation(method), let connection {
            return try await reviewRouting.call(operation, payload, from: self, on: connection)
        }
        return try await callWithOrigin(method, payload, whileActive: subscription).value
    }

    func call(_ method: String, _ payload: JSON, on socketID: Int) async throws -> JSON {
        guard connectedSocketID == socketID else { throw RPCSubscription.changed }
        return try await callWithOrigin(method, payload).value
    }

    func callWithOrigin(_ method: String, _ payload: JSON, whileActive subscription: RPCSubscription? = nil,
                        savingOnce: FileEdits.Key? = nil) async throws -> RPCReply {
        // A stream can end and reopen on the same socket while a file uploads.
        if let subscription {
            guard connectedSocketID == subscription.socketID, requests[subscription.requestID] != nil else {
                throw RPCSubscription.changed
            }
        }
        let (_, stream) = try start(method, payload, isStream: false, savingOnce: savingOnce)
        for try await result in stream {
            if case .reply(let reply) = result { return reply }
        }
        throw CancellationError()
    }

    func stream(_ method: String, _ payload: JSON = [:], on socketID: Int? = nil) async throws -> AsyncThrowingStream<JSON, Error> {
        if let socketID, connectedSocketID != socketID { throw RPCSubscription.changed }
        return try stream(method, payload) { value, _ in value }
    }

    func stream<Value: Sendable>(_ method: String, _ payload: JSON,
                                 transform: @escaping @Sendable (JSON, RPCSubscription) -> Value) throws -> AsyncThrowingStream<Value, Error> {
        let (id, stream) = try start(method, payload, isStream: true)
        // Acknowledge only after the reader takes the chunk. The server then bounds the backlog
        // independently for each stream, including busy terminals while the main thread is occupied.
        return AsyncThrowingStream(unfolding: { [weak self] in
            var iterator = stream.makeAsyncIterator()
            while let delivery = try await iterator.next() {
                switch delivery {
                case .value(let value, let socketID):
                    return transform(value, RPCSubscription(requestID: id, socketID: socketID))
                case .endOfChunk(let socketID): await self?.acknowledge(id, on: socketID)
                case .reply: return nil
                }
            }
            return nil
        })
    }

    private func start(_ method: String, _ payload: JSON, isStream: Bool, savingOnce: FileEdits.Key? = nil) throws
        -> (Int, AsyncThrowingStream<RPCRequest.Delivery, Error>)
    {
        try Task.checkCancellation()
        // A confirmation or local backup can outlive a change to the checkout setting.
        if method == "projects.writeFile" { try FileEdits.checkWrite(payload, environment: environmentID, savingOnce: savingOnce) }
        guard status != .closed else { throw CancellationError() }
        nextID += 1
        let id = nextID
        let (stream, results) = AsyncThrowingStream<RPCRequest.Delivery, Error>.makeStream()
        let request = RPCRequest(id: id, method: method, payload: payload, isStream: isStream, results: results)
        if case .disconnected(let reason, _) = status, !request.canResume { throw RPCError(reason) }
        results.onTermination = { [weak self] reason in
            if case .cancelled = reason { Task { await self?.cancel(id) } }
        }
        requests[id] = request
        if let outbox { requests[id]?.send(to: outbox) }
        if request.activityScope != nil { reportActivity() }
        connectIfNeeded()
        return (id, stream)
    }

    private func acknowledge(_ id: Int, on socketID: Int) {
        guard socket?.taskIdentifier == socketID, requests[id] != nil else { return }
        outbox?.yield(["_tag": "Ack", "requestId": .string(String(id))])
    }

    private func cancel(_ id: Int) {
        guard let request = requests.removeValue(forKey: id) else { return }
        outbox?.yield(["_tag": "Interrupt", "requestId": .string(String(id))])
        if request.activityScope != nil { reportActivity() }
    }

    private func networkChanged() {
        guard status != .connecting else { return }
        if socket != nil || connectionAttempt != nil { wake() }
    }

    func updateActivity(_ priority: RetryPriority, sceneActive: Bool) {
        self.sceneActive = sceneActive
        reportActivity()
        let previous = retryPriority
        retryPriority = priority
        // Don't leave a new send waiting on an idle machine's long retry timer.
        if priority.rawValue > previous.rawValue, case .disconnected = status, connectionAttempt != nil { wake() }
    }

    // Each socket owns a separate lease. Renew on the existing heartbeat, and send
    // changes immediately because iOS can suspend the app as it leaves the screen.
    private func reportActivity() {
        guard status == .connected, let outbox, route?.environment.permissions.contains("orchestration:read") == true,
              sceneActive || lastActivity != nil else { return }
        let now = ContinuousClock.now
        let lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        var scopes = Set(requests.values.compactMap(\.activityScope))
        scopes.insert(["type": "provider-status"])
        if sceneActive, let lastActivity, lastActivity.scopes == scopes, lastActivity.lowPower == lowPower,
           lastActivity.sent.duration(to: now) < .seconds(75) { return }

        let payload: JSON = [
            "environmentId": .string(environmentID), "clientId": .string(clientID), "clientKind": "mobile",
            "visible": .bool(sceneActive), "focused": .bool(sceneActive), "recentlyInteracted": .bool(sceneActive),
            "appState": sceneActive ? "active" : "background", "lowPowerMode": lowPower ? "true" : "false",
            "scopes": .array(sceneActive ? Array(scopes) : []), "ttlMs": 120_000,
            "observedAt": .string(Date().ISO8601Format(.iso8601(timeZone: .gmt, includingFractionalSeconds: true)))
        ]
        // Best effort. A missing response must not retain a request or replay an old lease.
        nextID += 1
        outbox.yield(RPCRequest.envelope(id: nextID, method: "server.reportClientActivity", payload: payload))
        lastActivity = sceneActive ? (now, scopes, lowPower) : nil
    }

    func wake() {
        guard status != .closed else { return }
        if case .disconnected(_, .signIn) = status { return }
        if let socket {
            guard probe == nil else { return }
            lastFrame = .now
            outbox?.yield(["_tag": "Ping"])
            probe = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                await self?.probeExpired(socket)
            }
        } else if case .disconnected = status {
            connectionAttempt?.cancel()
            connectionAttempt = nil
            // The host may still be starting when the user returns or the network comes back.
            backoff = 0.5
            status = .connecting
            connectIfNeeded()
        } else {
            connectIfNeeded()
        }
    }

    private func probeExpired(_ socket: URLSessionWebSocketTask) {
        guard !Task.isCancelled else { return }
        failed(socket, URLError(.timedOut))
    }

    func close() {
        status = .closed
        network.cancel()
        connectionAttempt?.cancel()
        connectionAttempt = nil
        stopSocket()
        session.invalidateAndCancel()
        for request in requests.values { request.results.finish(throwing: CancellationError()) }
        requests.removeAll()
        for observer in observers.values { observer.finish() }
        observers.removeAll()
    }

    private func connectIfNeeded(after delay: Double = 0, startingAt: URL? = nil) {
        guard socket == nil, connectionAttempt == nil, status != .closed else { return }
        if case .disconnected = status, delay == 0 { return }
        attempt += 1
        connectionAttempt = Task { [weak self, environmentID, preferred, attempt] in
            do {
                if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
                let (request, route, next) = try await EnvironmentAuth.shared.webSocketRequest(
                    for: environmentID, preferred: preferred, startingAt: startingAt
                ) { [weak self] in
                    Task { await self?.routeRemoved(attempt) }
                }
                await self?.open(request, route: route, next: next)
            } catch {
                await self?.connectionFailed(error)
            }
        }
    }

    private func routeRemoved(_ retired: Int) {
        guard status != .closed, retired == attempt else { return }
        connectionAttempt?.cancel()
        connectionAttempt = nil
        stopSocket()
        disconnected(URLError(.networkConnectionLost))
    }

    private func connectionFailed(_ error: Error) {
        guard !Task.isCancelled else { return }
        connectionAttempt = nil
        disconnected(error)
    }

    private func open(_ request: URLRequest, route: EnvironmentAuth.SocketRoute, next: URL?) {
        guard !Task.isCancelled, status != .closed else { return }
        connectionAttempt = nil
        self.route = route
        nextRoute = next
        let environment = route.environment
        let origin = environment.baseURL
        var request = request
        request.url?.append(queryItems: [URLQueryItem(name: "frameParts", value: "1")])
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = RPCFrames.maximumSize
        self.socket = socket
        lastFrame = .now
        status = .connecting

        // A single writer keeps requests, acknowledgements and interrupts in issue order.
        let (outgoing, outbox) = AsyncStream<JSON>.makeStream()
        self.outbox = outbox
        workers = [
            Task { [weak self] in
                do {
                    let encoder = JSONEncoder()
                    for await value in outgoing {
                        let bytes = try encoder.encode(value)
                        try await socket.send(.string(String(decoding: bytes, as: UTF8.self)))
                    }
                } catch { await self?.failed(socket, error) }
            },
            Task { [weak self] in
                do {
                    var frames = RPCFrames()
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        let batch = try frames.decode(message)
                        try await self?.received(batch, on: socket, origin: origin)
                    }
                } catch { await self?.failed(socket, error) }
            },
            Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    await self?.heartbeat(socket)
                }
            },
            Task { [environment] in
                while !Task.isCancelled {
                    let delay: TimeInterval
                    do {
                        guard let next = try await EnvironmentAuth.shared.renewSession(for: environment) else { return }
                        delay = max(1, next.timeIntervalSinceNow)
                    } catch {
                        // A failed HTTP refresh does not invalidate a working socket.
                        delay = 30
                    }
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                }
            }
        ]
        socket.resume()
        outbox.yield(["_tag": "Ping"])
        for id in requests.keys.sorted() { requests[id]?.send(to: outbox) }
    }

    private func received(_ batch: [JSON], on source: URLSessionWebSocketTask, origin: URL) throws {
        guard socket === source else { return }
        lastFrame = .now
        probe?.cancel()
        probe = nil
        if status != .connected {
            connectedAt = lastFrame
            status = .connected
            reportActivity()
        }

        for message in batch {
            switch message["_tag"] {
            case "Pong": continue
            case "Defect": throw RPCError(String(localized: "The server could not process the request."))
            case "Exit", "Chunk": break
            default: throw RPCError(String(localized: "The server sent an unknown RPC message."))
            }
            guard let id = message["requestId"].string.flatMap(Int.init) ?? message["requestId"].int else {
                throw RPCError(String(localized: "The response has no request ID."))
            }
            guard let request = requests[id] else { continue }
            if message["_tag"] == "Exit" {
                requests[id] = nil
                if request.activityScope != nil { reportActivity() }
                request.finish(message["exit"], origin: origin)
            } else {
                guard request.isStream, let values = message["values"].array else {
                    throw RPCError(String(localized: "The server sent an invalid stream update."))
                }
                requests[id]?.enqueue(values, socketID: source.taskIdentifier)
            }
        }
    }

    private func heartbeat(_ source: URLSessionWebSocketTask) {
        guard socket === source else { return }
        let idle = lastFrame.duration(to: .now)
        let timeout = status == .connecting && nextRoute != nil ? 5 : 15
        if idle >= .seconds(timeout) {
            failed(source, URLError(.timedOut))
        } else {
            reportActivity()
            if idle >= .seconds(5) { outbox?.yield(["_tag": "Ping"]) }
        }
    }

    private func failed(_ source: URLSessionWebSocketTask, _ error: Error) {
        guard socket === source else { return }
        // Give a stable host time to restart. Short-lived sockets must not renew this window.
        if status == .connected, connectedAt.duration(to: .now) >= .seconds(15) {
            backoff = 0.5
            retryQuicklyUntil = .now + .seconds(15)
        }
        // A proxy can serve the descriptor and ticket but drop the WebSocket upgrade.
        let statusCode = (source.response as? HTTPURLResponse)?.statusCode
        let unavailable = statusCode.map { [502, 503, 504].contains($0) } == true ||
            ((statusCode == nil || statusCode == 101) && EnvironmentAuth.unreachable(error))
        let next = status == .connecting && unavailable ? nextRoute : nil
        stopSocket()
        disconnected(error, startingAt: next)
    }

    private func stopSocket() {
        lastActivity = nil
        probe?.cancel()
        probe = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        route = nil
        nextRoute = nil
        outbox?.finish()
        outbox = nil
        for worker in workers { worker.cancel() }
        workers.removeAll()
    }

    private func disconnected(_ error: Error, startingAt: URL? = nil) {
        // Never surface a URLSession error's userInfo. The failed URL can contain a socket ticket.
        let message: String
        var reason = DisconnectReason.error
        switch error {
        case EnvironmentAuthError.http(502), EnvironmentAuthError.http(503), EnvironmentAuthError.http(504):
            message = String(localized: "Reconnecting…")
            reason = .reconnecting
        case let error as EnvironmentAuthError: message = error.localizedDescription
        case let error as ConnectError: message = error.localizedDescription
        case let error as RPCError: message = error.message
        case let error as URLError where [.serverCertificateUntrusted, .serverCertificateHasBadDate,
            .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot, .secureConnectionFailed,
            .appTransportSecurityRequiresSecureConnection].contains(error.code):
            message = URLError(error.code).localizedDescription
        default:
            message = String(localized: "Reconnecting…")
            reason = .reconnecting
        }
        switch error {
        case ConnectError.signedOut, ConnectError.unavailable, EnvironmentAuthError.unauthorized,
             EnvironmentAuthError.approvalPending, EnvironmentAuthError.notPaired:
            reason = .signIn
        default: break
        }
        status = .disconnected(message, reason)
        for (id, request) in requests where !request.canResume {
            requests[id] = nil
            request.results.finish(throwing: RPCError(message))
        }
        if reason == .signIn { return }
        if let authError = error as? EnvironmentAuthError {
            switch authError {
            case .differentEnvironment, .incompatibleServer: return
            default: break
            }
        }
        let limit = switch retryPriority {
        case .idle: backoff
        case .visible: min(backoff, 5)
        case .queued: min(backoff, 2)
        }
        connectIfNeeded(after: .random(in: (limit / 2)...limit), startingAt: startingAt)
        backoff = min(.now < retryQuicklyUntil ? 2 : 30, backoff * 2)
    }
}
