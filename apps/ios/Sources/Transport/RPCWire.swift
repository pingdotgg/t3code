import Foundation

struct RPCError: LocalizedError {
    let message: String
    let detail: JSON

    var errorDescription: String? { message }

    init(_ message: String, detail: JSON = .null) {
        self.message = message
        self.detail = detail
    }

    init(cause: JSON) {
        let first = cause[0]
        let failure = first["_tag"] == "Fail" ? first["error"] : first["defect"]
        let fallback = first["_tag"] == "Interrupt" ? String(localized: "The server interrupted the request.") : String(localized: "The request failed.")
        let reason: String?
        switch failure["_tag"] {
        case "PullRequestOperationError": reason = failure["detail"].string
        case "PullRequestUnavailableError": reason = failure["requirement"].string
        default: reason = failure["_tag"].string
        }
        self.init(failure["message"].string ?? failure.string ?? reason ?? fallback, detail: failure)
    }
}

struct RPCFrames {
    static let maximumSize = 64 * 1024 * 1024
    private var pending = Data()

    mutating func decode(_ message: URLSessionWebSocketTask.Message) throws -> [JSON] {
        let bytes: Data
        switch message {
        case .string(let text): bytes = Data(text.utf8)
        case .data(let data): bytes = data
        @unknown default: throw RPCError(String(localized: "Unknown WebSocket frame."))
        }
        guard pending.count + bytes.count <= Self.maximumSize else {
            throw RPCError(String(localized: "The server sent too much data in one message."))
        }

        // With frameParts=1 the server prefixes every part except the last with a record separator.
        if bytes.first == 0x1e {
            pending.append(bytes.dropFirst())
            return []
        }
        let value: JSON
        if pending.isEmpty {
            value = try JSON(data: bytes)
        } else {
            pending.append(bytes)
            defer { pending = Data() }
            value = try JSON(data: pending)
        }
        return value.array ?? [value]
    }
}

// Connect can move a host while a reply is queued. Resolve signed paths on the issuing socket's origin.
struct RPCReply: Sendable {
    let value: JSON
    let origin: URL

    func signedURL(under prefix: String) throws -> URL {
        guard let path = value["relativeUrl"].string, path.hasPrefix(prefix),
              let url = URL(string: path, relativeTo: origin)?.absoluteURL,
              url.path().hasPrefix(prefix), !url.path(percentEncoded: false).split(separator: "/").contains(".."),
              try PairingLink.origin(url) == origin else { throw URLError(.badURL) }
        return url
    }
}

struct RPCRequest {
    enum Delivery: Sendable {
        case reply(RPCReply)
        case value(JSON, socketID: Int)
        case endOfChunk(socketID: Int)
    }

    let id: Int
    let method: String
    var payload: JSON
    let isStream: Bool
    let results: AsyncThrowingStream<Delivery, Error>.Continuation

    var envelope: JSON { Self.envelope(id: id, method: method, payload: payload) }

    static func envelope(id: Int, method: String, payload: JSON) -> JSON {
        ["_tag": "Request", "id": .string(String(id)), "tag": .string(method), "headers": [], "payload": payload]
    }

    var activityScope: JSON? {
        guard isStream, method == "subscribeVcsStatus", payload["includeRemote"].bool != false,
              let cwd = payload["cwd"].string else { return nil }
        return ["type": "vcs-status", "cwd": .string(cwd)]
    }

    mutating func send(to outbox: AsyncStream<JSON>.Continuation) {
        let result = outbox.yield(envelope)
        guard method == "terminal.attach" || method == "terminal.observe", case .enqueued = result else { return }
        // Reconnect must neither start a second shell nor append a delta from an old cursor twice.
        var resume: JSON = ["threadId": payload["threadId"], "terminalId": payload["terminalId"]]
        if method == "terminal.attach" { resume["resume"] = true }
        if let limit = payload.object?["maxHistoryBytes"] { resume["maxHistoryBytes"] = limit }
        payload = resume
    }

    // Some streams execute commands, including git.runStackedAction. Only repeat subscriptions.
    var canResume: Bool {
        guard isStream else { return false }
        switch method {
        case "orchestration.subscribeShell", "orchestration.subscribeThread",
             "orchestration.subscribeCommandOutput", "orchestration.subscribePromptSuggestion",
             "terminal.attach", "terminal.observe", "workflows.counts", "workflows.subscribe",
             "scheduledTasks.subscribe", "peerLinks.subscribeThread", "provider.auth.subscribe",
             "provider.install.subscribe", "pullRequests.subscribeRefreshes",
             "pullRequests.subscribeLinkedThreadRefreshes": return true
        default: return method.hasPrefix("subscribe")
        }
    }

    mutating func enqueue(_ values: [JSON], socketID: Int) {
        var cursor: JSON?
        for value in values {
            guard case .enqueued = results.yield(.value(value, socketID: socketID)) else { return }
            // Reconnect keeps this queue. Discarding the queue also discards its cursor.
            switch method {
            case "orchestration.subscribeThread", "orchestration.subscribeShell":
                if value["kind"] == "snapshot" {
                    if value["resolvedRepositoryIdentityRoots"] != .null { continue }
                    cursor = method == "orchestration.subscribeThread"
                        ? value["snapshotSequence"] : value["snapshot"]["snapshotSequence"]
                } else if value["sequence"].int != nil {
                    cursor = value["sequence"]
                }
            default: break
            }
        }
        if let cursor, cursor.int != nil { payload["afterSequence"] = cursor }
        results.yield(.endOfChunk(socketID: socketID))
    }

    func finish(_ exit: JSON, origin: URL) {
        switch exit["_tag"] {
        case "Success":
            if !isStream { results.yield(.reply(RPCReply(value: exit["value"], origin: origin))) }
            results.finish()
        case "Failure":
            results.finish(throwing: RPCError(cause: exit["cause"]))
        default:
            results.finish(throwing: RPCError(String(localized: "The server sent an invalid result.")))
        }
    }
}
