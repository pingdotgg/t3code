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
        self.init(failure["message"].string ?? failure.string ?? failure["_tag"].string ?? fallback, detail: failure)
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

struct RPCRequest {
    enum Delivery: Sendable {
        case value(JSON)
        case endOfChunk(socketID: Int)
    }

    let id: Int
    let method: String
    var payload: JSON
    let isStream: Bool
    let results: AsyncThrowingStream<Delivery, Error>.Continuation

    var envelope: JSON {
        ["_tag": "Request", "id": .string(String(id)), "tag": .string(method), "headers": [], "payload": payload]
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
            guard case .enqueued = results.yield(.value(value)) else { return }
            // Reconnect keeps this queue. Discarding the queue also discards its cursor.
            switch method {
            case "terminal.attach" where value["type"] == "snapshot":
                payload["resume"] = true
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

    func finish(_ exit: JSON) {
        switch exit["_tag"] {
        case "Success":
            if !isStream { results.yield(.value(exit["value"])) }
            results.finish()
        case "Failure":
            results.finish(throwing: RPCError(cause: exit["cause"]))
        default:
            results.finish(throwing: RPCError(String(localized: "The server sent an invalid result.")))
        }
    }
}
