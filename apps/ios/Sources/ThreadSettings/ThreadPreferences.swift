import Foundation

struct ThreadTool: Equatable {
    enum Kind: String, CaseIterable {
        case mcpServers, skills

        func matches(_ left: String, _ right: String) -> Bool {
            self == .skills ? left.lowercased() == right.lowercased() : left == right
        }
    }

    let kind: Kind
    let name: String
    let inherited: Bool?
    let detail: String?

    static func list(_ result: JSON, overrides: JSON, kind: Kind) -> [Self] {
        var tools = (result[kind.rawValue].array ?? []).compactMap { row -> Self? in
            guard let name = row["name"].string, let enabled = row["settingsEnabled"].bool else { return nil }
            let detail = kind == .skills ? row["description"].string : row["summary"].string
            return Self(kind: kind, name: name, inherited: enabled, detail: detail)
        }
        // A removed server or skill may still have an override. Keep it reachable for reset.
        for name in (overrides[kind.rawValue].object ?? [:]).keys.sorted() {
            if !tools.contains(where: { kind.matches($0.name, name) }) {
                tools.append(Self(kind: kind, name: name, inherited: nil, detail: nil))
            }
        }
        return tools
    }

    func choice(in overrides: JSON) -> Bool? {
        overrides[kind.rawValue].object?.first { kind.matches($0.key, name) }?.value.bool
    }

    func changing(_ overrides: JSON, to value: Bool?) -> JSON {
        var result = overrides.object ?? [:]
        var group = (result[kind.rawValue]?.object ?? [:]).filter { !kind.matches($0.key, name) }
        if let value { group[name] = .bool(value) }
        result[kind.rawValue] = group.isEmpty ? nil : .object(group)
        return .object(result)
    }
}

struct ThreadPreferences: Equatable {
    let id: String
    let tags: [String]
    let autoSettle: Bool
    let overrides: JSON
    let running: Bool
    let archived: Bool
    let moved: Bool

    init(_ thread: ThreadSummary) {
        id = thread.id
        tags = thread.raw["tags"].array?.compactMap(\.string) ?? []
        autoSettle = thread.raw["autoSettleDisabledAt"] == .null
        overrides = .object(thread.raw["toolOverrides"].object ?? [:])
        running = thread.isRunning
        archived = thread.archivedAt != nil
        moved = ["departing", "departed"].contains(thread.raw["handoff"]["state"].string)
    }

    // Match JavaScript trim(), including its handling of BOM, NEL, and zero-width space.
    private static let tagWhitespace = CharacterSet.whitespacesAndNewlines
        .subtracting(CharacterSet(charactersIn: "\u{85}\u{200B}"))
        .union(CharacterSet(charactersIn: "\u{FEFF}"))

    static func tag(_ input: String) -> String? {
        let name = input.trimmingCharacters(in: tagWhitespace)
        guard !name.isEmpty, name.utf16.count <= 64,
              !name.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { return nil }
        return name
    }

    func contains(_ tag: String) -> Bool {
        // The host compares exact spellings. Swift String equality folds canonical equivalents.
        tags.contains { $0.utf8.elementsEqual(tag.utf8) }
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.autoSettle == rhs.autoSettle && lhs.overrides == rhs.overrides &&
        lhs.running == rhs.running && lhs.archived == rhs.archived && lhs.moved == rhs.moved &&
        lhs.tags.elementsEqual(rhs.tags) { $0.utf8.elementsEqual($1.utf8) }
    }

    enum Change {
        case tag(String, Bool)
        case autoSettle(Bool)
        case tool(ThreadTool, Bool?)
        case resetTools
    }

    struct Pending {
        let change: Change
        let command: JSON
        var observedSequence = -1
        private(set) var committedSequence: Int?

        mutating func acknowledge(_ result: JSON) throws {
            guard let sequence = result["sequence"].int, sequence >= 0 else { throw CocoaError(.coderReadCorrupt) }
            committedSequence = sequence
        }

        func finished(in current: ThreadPreferences) -> Bool {
            guard let committedSequence else { return false }
            // A coalesced snapshot can already include a later reversal. A tool edit can also
            // precede a session detach that advances the receipt without a visible update.
            return observedSequence >= committedSequence || current.reflects(change)
        }
    }

    func reflects(_ change: Change) -> Bool {
        switch change {
        case let .tag(value, tagged):
            guard let tag = Self.tag(value) else { return false }
            return contains(tag) == tagged
        case let .autoSettle(enabled): return autoSettle == enabled
        case let .tool(tool, value): return tool.choice(in: overrides) == value
        case .resetTools: return !ThreadTool.Kind.allCases.contains { overrides[$0.rawValue].object?.isEmpty == false }
        }
    }

    func command(_ change: Change) -> JSON? {
        guard !moved else { return nil }
        var command: JSON = ["commandId": .string(UUID().uuidString), "threadId": .string(id)]
        switch change {
        case let .tag(value, tagged):
            guard let tag = Self.tag(value), contains(tag) != tagged else { return nil }
            command["type"] = "thread.tag.set"
            command["tag"] = .string(tag)
            command["tagged"] = .bool(tagged)
        case let .autoSettle(enabled):
            guard !archived, autoSettle != enabled else { return nil }
            command["type"] = "thread.auto-settle.set"
            command["enabled"] = .bool(enabled)
        case .tool, .resetTools:
            guard !running else { return nil }
            // The wire command replaces every switch. Merge into the latest live values.
            var next = overrides
            if case let .tool(tool, value) = change {
                guard tool.inherited != nil || value == nil else { return nil }
                next = tool.changing(overrides, to: value)
            } else {
                var fields = overrides.object ?? [:]
                for kind in ThreadTool.Kind.allCases { fields.removeValue(forKey: kind.rawValue) }
                next = .object(fields)
            }
            guard next != overrides else { return nil }
            command["type"] = "thread.tool-overrides.set"
            command["expectedToolOverrides"] = overrides
            command["toolOverrides"] = next
        }
        return command
    }
}
