import Foundation

struct ReviewLineDraft: Codable, Equatable, Identifiable {
    let id: UUID
    let head: String
    let path: String
    let oldPath: String?
    let position: JSON
    let startPosition: JSON?
    let code: String
    var body: String

    private static func position(_ line: GitPatch.Line, left: Bool) -> JSON? {
        guard let number = line.number, number > 0 else { return nil }
        let value = JSON.number(Double(number))
        switch line.kind {
        case .addition: return ["kind": "added", "newLine": value]
        case .deletion: return ["kind": "deleted", "oldLine": value]
        case .context:
            guard let old = line.oldNumber, old > 0 else { return nil }
            return ["kind": "context", "newLine": value, "oldLine": .number(Double(old)), "side": left ? "left" : "right"]
        default: return nil
        }
    }

    init?(file: GitPatch, row: Int, through: Int? = nil, head: String, replacing: Self? = nil) {
        let first = min(row, through ?? row)
        let last = max(row, through ?? row)
        guard !file.path.isEmpty, !head.isEmpty, file.lines.indices.contains(first), file.lines.indices.contains(last),
              !file.lines[first...last].contains(where: { $0.kind == .header }) else { return nil }
        let start = file.lines[first], end = file.lines[last]
        let left = start.kind == .deletion || end.kind == .deletion
        guard let position = Self.position(end, left: left), let initial = Self.position(start, left: left) else { return nil }
        self.position = position
        startPosition = first == last ? nil : initial
        id = replacing?.id ?? UUID()
        self.head = head
        path = file.path
        oldPath = file.previousPath
        code = first == last ? String(end.text.prefix(512)) :
            String(start.text.prefix(240)) + (last > first + 1 ? " …\n" : "\n") + String(end.text.prefix(240))
        body = replacing?.body ?? ""
    }

    private func location(_ value: JSON) -> ReviewLocation {
        let old = value["kind"] == "deleted" || value["side"] == "left"
        return ReviewLocation(path: path, old: old, line: value[old ? "oldLine" : "newLine"].int)
    }

    var anchor: ReviewLocation { location(startPosition ?? position) }

    var location: String {
        var first = anchor
        let last = location(position)
        if first.old != last.old, let line = last.line { return first.label + "–\(line)" }
        first.end = last.line
        return first.label
    }

    var payload: JSON {
        var result: JSON = ["path": .string(path), "position": position, "body": .string(body)]
        if let oldPath { result["oldPath"] = .string(oldPath) }
        if let startPosition { result["startPosition"] = startPosition }
        return result
    }
}

struct PendingReview: Equatable {
    var summary = ""
    var comments: [ReviewLineDraft] = []

    mutating func save(_ draft: ReviewLineDraft) {
        if let index = comments.firstIndex(where: { $0.id == draft.id }) {
            comments[index] = draft
        } else {
            comments.append(draft)
        }
    }

    mutating func clearSubmitted(_ sent: Self) {
        if summary == sent.summary { summary = "" }
        comments.removeAll { sent.comments.contains($0) }
    }

    func submission(item: ReviewItem, access: ReviewAccess, verdict: String) -> JSON? {
        let hasSummary = !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        guard access.verdicts.contains(verdict), summary.utf16.count <= 65_536,
              hasSummary || !access.needsSummary(verdict: verdict, hasComments: !comments.isEmpty),
              comments.allSatisfy(access.accepts) else { return nil }
        var input = item.reference
        if let head = access.head { input["expectedHeadSha"] = .string(head) }
        input["verdict"] = .string(verdict)
        input["body"] = .string(summary)
        input["comments"] = .array(comments.map(\.payload))
        return input
    }
}

struct ReviewDrafts {
    private let key: String
    private static func prefix(_ id: String) -> String { "reviewDrafts.\(Data(id.utf8).base64EncodedString())." }

    private init(key: String) { self.key = key }

    static func saved(environmentID: String) -> [PendingReview] {
        let start = prefix(environmentID)
        let keys = UserDefaults.standard.dictionaryRepresentation().keys.filter { $0.hasPrefix(start) }
        return Set(keys.map { $0.hasSuffix(".summary") ? String($0.dropLast(".summary".count)) : $0 })
            .sorted().map { Self(key: $0).current }.filter { !$0.summary.isEmpty || !$0.comments.isEmpty }
    }

    init(environmentID: String, item: ReviewItem) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let reference = (try? encoder.encode(item.reference))?.base64EncodedString() ?? item.key
        key = Self.prefix(environmentID) + reference
    }

    // Editing the summary must not decode and rewrite every inline comment on each keystroke.
    var summary: String {
        get { UserDefaults.standard.string(forKey: key + ".summary") ?? "" }
        nonmutating set { UserDefaults.standard.set(newValue.isEmpty ? nil : newValue, forKey: key + ".summary") }
    }

    var current: PendingReview {
        get {
            let comments = UserDefaults.standard.data(forKey: key).flatMap {
                try? JSONDecoder().decode([ReviewLineDraft].self, from: $0)
            }
            return PendingReview(summary: summary, comments: comments ?? [])
        }
        nonmutating set {
            summary = newValue.summary
            if newValue.comments.isEmpty {
                UserDefaults.standard.removeObject(forKey: key)
            } else if let data = try? JSONEncoder().encode(newValue.comments) {
                UserDefaults.standard.set(data, forKey: key)
            }
        }
    }

    static func remove(environmentID: String) {
        let defaults = UserDefaults.standard
        let prefix = prefix(environmentID)
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
            defaults.removeObject(forKey: key)
        }
    }
}
