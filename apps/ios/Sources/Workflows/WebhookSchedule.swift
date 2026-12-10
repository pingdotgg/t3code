import Foundation

// The URL can start a task. Keep it in the live subscription, outside editable task data.
struct WebhookAddress: Equatable {
    let taskID: String
    let createdAt: String
    let subscription: RPCSubscription
    let revision: String?
    let url: URL
    let origin: String
    let reachability: String

    init?(task: JSON, environment: SavedEnvironment, subscription: RPCSubscription) {
        let endpoint = task["webhook"]
        guard environment.permissions.contains("orchestration:operate"),
              task["schedule"]["type"] == "webhook", let id = task["id"].string, !id.isEmpty,
              let createdAt = task["createdAt"].string,
              let path = endpoint["path"].string, path.hasPrefix("/api/hooks/") else { return nil }
        let suffix = path.dropFirst("/api/hooks/".count)
        let parts = suffix.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2, parts[0].removingPercentEncoding?.utf8.elementsEqual(id.utf8) == true,
              parts[1].wholeMatch(of: #/[A-Za-z0-9_-]+/#) != nil else { return nil }
        let address: URL
        if let relay = endpoint["url"].string {
            guard let value = URL(string: relay, encodingInvalidCharacters: false),
                  value.scheme == "https", value.path().hasSuffix("/" + suffix) else { return nil }
            address = value
            reachability = String(localized: "Public URL via T3 Connect")
        } else {
            guard endpoint.object?["url"] == .null,
                  let value = URL(string: path, relativeTo: environment.baseURL)?.absoluteURL,
                  value.path() == path, (try? PairingLink.origin(value)) == environment.baseURL else { return nil }
            address = value
            reachability = BrowserAddress.isLoopback(value)
                ? String(localized: "Only this machine can use this URL.")
                : String(localized: "The sender needs network access to this machine.")
        }
        guard address.query() == nil, address.fragment() == nil,
              let base = try? PairingLink.origin(address) else { return nil }
        self.taskID = id
        self.createdAt = createdAt
        self.subscription = subscription
        revision = endpoint["revision"].string?.wholeMatch(of: #/[0-9a-f]{64}/#).map { String($0.output) }
        url = address
        origin = String(base.absoluteString.dropLast())
    }
}

struct WebhookFilter: Equatable {
    static let operators = [
        ("equals", String(localized: "Equals")),
        ("notEquals", String(localized: "Does not equal")),
        ("in", String(localized: "Is one of")),
        ("startsWith", String(localized: "Starts with")),
        ("exists", String(localized: "Exists"))
    ]

    var path: String
    var operation: String
    var value: String

    init(_ raw: JSON = [:]) {
        path = raw["path"].string ?? ""
        operation = raw["op"].string ?? "equals"
        value = raw["value"].string ?? raw["value"].array?.compactMap(\.string).joined(separator: ", ") ?? ""
    }

    var label: String { Self.operators.first { $0.0 == operation }?.1 ?? operation }

    var payload: JSON? {
        let path = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ["body", "headers", "query"].contains(where: { path == $0 || path.hasPrefix($0 + ".") }) else { return nil }
        var result: JSON = ["path": .string(path), "op": .string(operation)]
        switch operation {
        case "exists": break
        case "in":
            let values = value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            guard !values.isEmpty else { return nil }
            result["value"] = .array(values.map(JSON.string))
        case "equals", "notEquals", "startsWith": result["value"] = .string(value)
        default: return nil
        }
        return result
    }
}

enum WebhookSchedule {
    static func validKey(_ text: String) -> Bool {
        if text.isEmpty { return true }
        let token = #/\{\{\s*(?:request|(?:body|headers|query)(?:\.\s*[^.\s{}][^.{}]*)*)\s*\}\}/#
        let remainder = text.replacing(token, with: "")
        return remainder != text && !remainder.contains("{{") && !remainder.contains("}}")
    }

    static func payload(_ schedule: JSON, previous: JSON?) -> JSON {
        var result: JSON = ["type": "webhook"]
        let signature = schedule["signature"]
        if signature != .null {
            result["signature"] = ["header": signature["header"], "encoding": signature["encoding"], "prefix": signature["prefix"]]
        } else {
            result["signature"] = .null
        }
        if let age = schedule.object?["maxDeliveryAgeMinutes"] { result["maxDeliveryAgeMinutes"] = age }
        if let dedupe = schedule.object?["dedupe"] { result["dedupe"] = dedupe }
        // An omitted filter list preserves the server's current filters. An empty list clears them.
        if let filters = schedule.object?["filters"], filters != previous?["filters"] { result["filters"] = filters }
        return result
    }
}
