import ImageIO
import UIKit

@MainActor
final class BrowserStream {
    private let session = URLSession(configuration: .ephemeral, delegate: RejectRedirects(), delegateQueue: nil)
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var decoder: Task<Void, Never>?
    private var output: AsyncStream<JSON>.Continuation?
    var onEvent: ((JSON) -> Void)?
    var onFrame: ((UIImage) -> Void)?
    var onDisconnect: ((Int) -> Void)?

    deinit {
        reader?.cancel()
        writer?.cancel()
        decoder?.cancel()
        session.invalidateAndCancel()
    }

    func stop() {
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        output?.finish()
        output = nil
        reader?.cancel()
        writer?.cancel()
        decoder?.cancel()
    }

    func send(_ input: JSON) { output?.yield(input) }

    func start(environment: SavedEnvironment, threadID: String, tabID: String, pixels: CGSize) {
        stop()
        reader = Task { [weak self, session] in
            do {
                let url = try await Self.mediaURL(environment.id, session: session, threadID: threadID, tabID: tabID,
                    route: "ws", query: [
                        .init(name: "maxWidth", value: String(Int(pixels.width.rounded()))),
                        .init(name: "maxHeight", value: String(Int(pixels.height.rounded()))),
                        .init(name: "interactive", value: environment.permissions.contains("preview:operate") ? "true" : "false")
                    ])
                try Task.checkCancellation()
                let socket = session.webSocketTask(with: url)
                socket.maximumMessageSize = 16 * 1024 * 1024
                self?.socket = socket
                socket.resume()
                let frames = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingNewest(1))
                defer { frames.continuation.finish() }
                self?.startWorkers(socket: socket, frames: frames.stream)
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    try Task.checkCancellation()
                    switch message {
                    case .data(let bytes):
                        // Empty frames measure latency. Acknowledge them without blanking the page.
                        self?.send(["type": "ack"])
                        if !bytes.isEmpty { frames.continuation.yield(bytes) }
                    case .string(let string):
                        if let event = try? JSON(data: Data(string.utf8)) { self?.onEvent?(event) }
                    @unknown default: break
                    }
                }
            } catch {
                if !Task.isCancelled { self?.onDisconnect?(self?.socket?.closeCode.rawValue ?? 0) }
            }
        }
    }

    private static func mediaURL(_ environmentID: String, session: URLSession, threadID: String, tabID: String,
                                 route: String, query: [URLQueryItem]) async throws -> URL {
        let request = try await EnvironmentAuth.shared.request(
            for: environmentID, path: "/api/auth/websocket-ticket/media", method: "POST"
        )
        let (data, response) = try await session.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status),
              let url = request.url, let ticket = try JSON(data: data)["ticket"].string,
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw EnvironmentAuthError.invalidResponse
        }
        if route == "ws" { parts.scheme = url.scheme == "https" ? "wss" : "ws" }
        parts.path = "/api/preview-stream/" + route
        parts.queryItems = [
            .init(name: "threadId", value: threadID), .init(name: "tabId", value: tabID),
            .init(name: "wsTicket", value: ticket)
        ] + query
        guard let url = parts.url else { throw EnvironmentAuthError.invalidResponse }
        return url
    }

    func upload(_ files: [URL], environmentID: String, threadID: String, tabID: String, chooser: String) async throws {
        let url = try await Self.mediaURL(environmentID, session: session, threadID: threadID, tabID: tabID,
                                          route: "upload", query: [.init(name: "chooser", value: chooser)])
        try await BrowserUpload.send(files, destination: url, session: session)
    }

    func download(_ id: String, name: String, environmentID: String, threadID: String, tabID: String) async throws -> LocalAsset {
        let url = try await Self.mediaURL(environmentID, session: session, threadID: threadID, tabID: tabID,
                                          route: "download", query: [.init(name: "id", value: id)])
        return try await LocalAsset.download(url, name: name, mime: nil)
    }

    private func startWorkers(socket: URLSessionWebSocketTask, frames: AsyncStream<Data>) {
        let inputs = AsyncStream<JSON>.makeStream()
        output = inputs.continuation
        writer = Task.detached {
            do {
                let encoder = JSONEncoder()
                for await input in inputs.stream {
                    try await socket.send(.string(String(decoding: encoder.encode(input), as: UTF8.self)))
                }
            } catch { socket.cancel() }
        }
        decoder = Task.detached(priority: .userInitiated) { [weak self] in
            for await bytes in frames {
                guard !Task.isCancelled,
                      let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
                else { continue }
                await self?.display(image)
            }
        }
    }

    private func display(_ image: CGImage) {
        guard !Task.isCancelled else { return }
        onFrame?(UIImage(cgImage: image))
    }
}
