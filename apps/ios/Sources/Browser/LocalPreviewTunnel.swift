import Foundation
import Network

struct LocalPreviewTarget: Sendable {
    // Real iPhones bypass WebKit proxies for localhost. This reserved name only
    // resolves through our private SOCKS connection to the selected machine.
    static let host = "t3lo.test"
    let original: URL
    let url: URL
    let port: UInt16

    init?(_ value: String) {
        guard let address = BrowserAddress.normalize(value), address.scheme?.lowercased() == "http",
              BrowserAddress.isLoopback(address), let number = address.port,
              let port = UInt16(exactly: number), port != 0,
              var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        original = address
        self.port = port
        parts.host = Self.host
        if parts.path.isEmpty { parts.path = "/" }
        guard let url = parts.url else { return nil }
        self.url = url
    }

    func allows(_ url: URL?) -> Bool {
        guard let url, url.scheme == "http", url.host == Self.host, url.user == nil, url.password == nil else { return false }
        return (url.port ?? 80) == Int(port)
    }
}

@MainActor
final class LocalPreviewTunnel {
    private let listener: NWListener
    private let session: URLSession
    private var jobs: [ObjectIdentifier: Task<Void, Never>] = [:]
    private let password = UUID().uuidString

    init(target: LocalPreviewTarget, environment: SavedEnvironment, rpc: RPCClient, socketID: Int) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 15
        session = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
        let access = TunnelAccess(environment: environment, rpc: rpc, socketID: socketID, port: target.port, session: session)
        listener.newConnectionHandler = { [weak self, password, session] connection in
            Task { @MainActor [weak self] in
                guard let self, jobs.count < 48 else { connection.cancel(); return }
                let key = ObjectIdentifier(connection)
                let bridge = PreviewConnection(connection: connection, access: access, port: target.port, password: password)
                connection.start(queue: .global(qos: .userInitiated))
                jobs[key] = Task { [weak self] in
                    defer { self?.jobs[key] = nil }
                    await withTaskCancellationHandler {
                        try? await bridge.run(session: session)
                    } onCancel: { connection.cancel() }
                }
            }
        }
    }

    func start(ready: @escaping (ProxyConfiguration) -> Void, failed: @escaping () -> Void) {
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                guard let port = listener.port else { failed(); return }
                var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: port))
                proxy.applyCredential(username: "preview", password: password)
                proxy.allowFailover = false
                ready(proxy)
            case .failed: failed()
            default: break
            }
        }
        listener.start(queue: .main)
    }

    deinit {
        listener.cancel()
        for job in jobs.values { job.cancel() }
        session.invalidateAndCancel()
    }
}

// A page can open many sockets in parallel. Share a ticket only within this page and route.
private actor TunnelAccess {
    private let environment: SavedEnvironment
    private let rpc: RPCClient
    private let socketID: Int
    private let port: UInt16
    private let session: URLSession
    private var ticket: Task<(URL, Date), Error>?

    init(environment: SavedEnvironment, rpc: RPCClient, socketID: Int, port: UInt16, session: URLSession) {
        self.environment = environment
        self.rpc = rpc
        self.socketID = socketID
        self.port = port
        self.session = session
    }

    func endpoint() async throws -> URL {
        guard await rpc.connectedSocketID == socketID else { throw RPCSubscription.changed }
        if let ticket, let (url, expires) = try? await ticket.value, expires.timeIntervalSinceNow > 15 { return url }
        let next = Task { [environment, session, port] in
            var request = try await EnvironmentAuth.shared.request(
                for: environment.id, path: "/api/auth/websocket-ticket/media", method: "POST")
            guard let url = request.url, try PairingLink.origin(url) == environment.baseURL,
                  var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw RPCSubscription.changed }
            request.timeoutInterval = 10
            let (data, response) = try await session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw EnvironmentAuthError.unauthorized }
            let result = try JSON(data: data)
            guard let value = result["ticket"].string, !value.isEmpty, let expires = result["expiresAt"].workspaceDate
            else { throw EnvironmentAuthError.invalidResponse }
            parts.scheme = url.scheme == "https" ? "wss" : "ws"
            parts.path = "/api/preview/tunnel"
            parts.queryItems = [.init(name: "wsTicket", value: value), .init(name: "port", value: String(port))]
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let endpoint = parts.url else { throw EnvironmentAuthError.invalidResponse }
            return (endpoint, expires)
        }
        ticket = next
        let (endpoint, _) = try await next.value
        guard await rpc.connectedSocketID == socketID else { throw RPCSubscription.changed }
        return endpoint
    }
}

private struct PreviewConnection: Sendable {
    let connection: NWConnection
    let access: TunnelAccess
    let port: UInt16
    let password: String

    func run(session: URLSession) async throws {
        defer { connection.cancel() }
        let timeout = DispatchWorkItem { connection.cancel() }
        DispatchQueue.global().asyncAfter(deadline: .now() + 15, execute: timeout)
        defer { timeout.cancel() }
        try await authenticate()
        let url = try await access.endpoint()
        try Task.checkCancellation()
        let socket = session.webSocketTask(with: URLRequest(url: url, timeoutInterval: 15))
        socket.maximumMessageSize = 16 * 1024 * 1024
        socket.resume()
        defer { socket.cancel(with: .goingAway, reason: nil) }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            socket.sendPing { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
        try await write(Data([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        timeout.cancel()
        try await withThrowingTaskGroup(of: Void.self) { group in
            defer {
                connection.cancel()
                socket.cancel()
                group.cancelAll()
            }
            group.addTask {
                try await socket.send(.data(requestHeaders()))
                while let bytes = try await read() { try await socket.send(.data(bytes)) }
            }
            group.addTask {
                while case let .data(bytes) = try await socket.receive() { try await write(bytes) }
            }
            _ = try await group.next()
        }
    }

    // Require SOCKS5 password authentication even on loopback. A second app
    // that finds this ephemeral listener must not be able to use the session.
    private func authenticate() async throws {
        let greeting = try await exact(2)
        guard greeting[0] == 5, greeting[1] > 0, try await exact(Int(greeting[1])).contains(2)
        else { throw URLError(.userAuthenticationRequired) }
        try await write(Data([5, 2]))
        let name = try await exact(2)
        guard name == [1, 7], try await exact(7).elementsEqual("preview".utf8),
              try await exact(1)[0] == password.utf8.count, try await exact(password.utf8.count).elementsEqual(password.utf8)
        else { throw URLError(.userAuthenticationRequired) }
        try await write(Data([1, 0]))
        let host = LocalPreviewTarget.host.utf8
        guard try await exact(5) == [5, 1, 0, 3, UInt8(host.count)], try await exact(host.count).elementsEqual(host),
              try await exact(2) == [UInt8(port >> 8), UInt8(port & 255)]
        else { throw URLError(.unsupportedURL) }
    }

    // Send localhost to dev servers that restrict Host. A fresh connection per
    // HTTP request leaves the body, downloads and upgraded WebSocket frames intact.
    private func requestHeaders() async throws -> Data {
        var bytes = Data()
        let separator = Data("\r\n\r\n".utf8)
        while bytes.count < 64 * 1024, let chunk = try await read() {
            bytes.append(chunk)
            guard let end = bytes.range(of: separator) else { continue }
            guard end.upperBound <= 64 * 1024, let header = String(data: bytes[..<end.lowerBound], encoding: .isoLatin1) else { break }
            var lines = header.components(separatedBy: "\r\n")
            let upgrade = lines.contains { $0.lowercased().hasPrefix("upgrade:") }
            for index in lines.indices {
                let lower = lines[index].lowercased()
                if lower.hasPrefix("host:") || lower.hasPrefix("origin:") || lower.hasPrefix("referer:") {
                    lines[index] = lines[index].replacingOccurrences(of: LocalPreviewTarget.host, with: "localhost")
                }
            }
            if !upgrade {
                lines.removeAll { $0.lowercased().hasPrefix("connection:") }
                lines.append("Connection: close")
            }
            guard var result = lines.joined(separator: "\r\n").data(using: .isoLatin1) else { break }
            result.append(bytes[end.lowerBound...])
            return result
        }
        throw URLError(.badServerResponse)
    }

    private func exact(_ count: Int) async throws -> [UInt8] {
        guard let data = try await read(minimum: count, maximum: count), data.count == count
        else { throw URLError(.badServerResponse) }
        return Array(data)
    }

    private func read(minimum: Int = 1, maximum: Int = 65536) async throws -> Data? {
        try await withCheckedThrowingContinuation { continuation in
            connection.receive(minimumIncompleteLength: minimum, maximumLength: maximum) { bytes, _, _, error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume(returning: bytes?.isEmpty == false ? bytes : nil) }
            }
        }
    }

    private func write(_ data: Data) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }
}
