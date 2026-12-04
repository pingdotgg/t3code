import Foundation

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
