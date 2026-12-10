import Foundation

// The shared v1 marker carries its own quote. It never supplies a server URL.
struct AssistantCitation: Sendable {
    static let marker = "[Assistant quote](t3-citation://v1/"
    static let maxCommentLength = 8000
    let machine: String
    let thread: String
    let message: String
    let text: String
    let prefix: String
    let suffix: String
    let start: Int
    let comment: String?
    private let sourceWithoutComment: String

    init?(_ source: String) {
        guard source.hasPrefix(Self.marker), source.hasSuffix(")"), source.utf16.count <= 256_187,
              let separator = source.firstIndex(of: "?"), !source.contains("#"),
              !source.dropFirst(Self.marker.count).dropLast().contains(where: { $0 == ")" || $0.isWhitespace }) else { return nil }
        let path = source[..<separator].dropFirst(Self.marker.count).split(separator: "/", omittingEmptySubsequences: false)
        let ids = path.compactMap { $0.removingPercentEncoding }
        guard path.count == 3, ids.count == 3, ids.allSatisfy({
            !$0.isEmpty && $0.utf16.count <= 4096 && $0 == $0.trimmingCharacters(in: .whitespacesAndNewlines)
                && $0.rangeOfCharacter(from: .controlCharacters) == nil
        }) else { return nil }
        func decode(_ value: Substring) -> String? {
            value.replacingOccurrences(of: "+", with: " ").removingPercentEncoding
        }
        var query: [String: String] = [:]
        let fields = source[separator...].dropFirst().dropLast().split(separator: "&", omittingEmptySubsequences: false)
        var commentField: Substring?
        for part in fields {
            let pair = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, let name = decode(pair[0]), query[name] == nil, let value = decode(pair[1]) else { return nil }
            query[name] = value
            if name == "comment" { commentField = part }
        }
        func offset(_ key: String) -> Int? {
            guard let value = query[key], value.utf8.count <= 16, value.utf8.allSatisfy({ (48...57).contains($0) }),
                  let number = Int(value), number <= 9_007_199_254_740_991 else { return nil }
            return number
        }
        guard query.count == (query["comment"] == nil ? 5 : 6),
              let start = offset("start"), let end = offset("end"), start < end,
              let text = query["text"], text.utf16.count <= 8000, text.contains(where: { !$0.isWhitespace }),
              let prefix = query["prefix"], prefix.utf16.count <= 32,
              let suffix = query["suffix"], suffix.utf16.count <= 32,
              (query["comment"]?.utf16.count ?? 0) <= Self.maxCommentLength else { return nil }
        (machine, thread, message) = (ids[0], ids[1], ids[2])
        self.text = text
        self.start = start
        self.prefix = prefix
        self.suffix = suffix
        comment = query["comment"]
        // Keep the original selector and escaping, including links saved by other clients.
        if let commentField {
            sourceWithoutComment = source[...separator] + fields.filter { $0 != commentField }.joined(separator: "&") + ")"
        } else {
            sourceWithoutComment = source
        }
    }

    func source(withComment note: String) -> String {
        note.isEmpty ? sourceWithoutComment : sourceWithoutComment.dropLast() + "&comment=\(Self.escape(note)))"
    }

    private static func escape(_ value: String) -> String {
        let safe = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~")
        return value.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
    }

    var label: String {
        let note = comment?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !note.isEmpty else { return Self.preview(text) }
        return "“\(Self.preview(text, limit: 28))” · \(Self.preview(note, limit: 40))"
    }

    func matchesLabel(_ value: String?) -> Bool {
        if value == label { return true }
        // Earlier drafts used only the comment as the visible text.
        guard let note = comment?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty else { return false }
        return value == Self.preview(note)
    }

    private static func preview(_ value: String, limit: Int = 64) -> String {
        let preview = flatten(value)
        guard preview.utf16.count > limit else { return preview }
        return clip(preview.utf16.prefix(limit)) + "…"
    }

    private static func flatten(_ value: String) -> String {
        value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    }

    private static func clip(_ units: Substring.UTF16View) -> String {
        var slice = units[...]
        if let first = slice.first, (0xdc00...0xdfff).contains(first) { slice = slice.dropFirst() }
        if let last = slice.last, (0xd800...0xdbff).contains(last) { slice = slice.dropLast() }
        return String(decoding: slice, as: UTF16.self)
    }

    static func selection(_ range: NSRange, in body: String, machine: String, thread: String, message: String) -> String? {
        guard (1...8000).contains(range.length), let span = Range(range, in: body) else { return nil }
        let quote = String(body[span])
        guard quote.contains(where: { !$0.isWhitespace }) else { return nil }
        var before = flatten(String(body[..<span.lowerBound]))
        if before.last == " ", quote.first?.isWhitespace == true { before.removeLast() }
        let start = before.utf16.count
        let end = start + flatten(quote).utf16.count
        let normalized = flatten(body)
        let prefix = clip(before.utf16.suffix(32))
        let suffix = clip(normalized.utf16.dropFirst(end).prefix(32))
        let path = [machine, thread, message].map(escape).joined(separator: "/")
        let source = marker + path + "?text=\(escape(quote))&start=\(start)&end=\(end)&prefix=\(escape(prefix))&suffix=\(escape(suffix)))"
        return Self(source) == nil ? nil : source
    }
}

extension TimelineItem {
    var textForSharing: String {
        guard kind == .user, sender == nil, let original = raw["text"].string,
              original.contains(AssistantCitation.marker) else { return text }
        let message = ComposerReference.decode(original, context: raw["context"])
        guard let references = message.references, message.text.utf8.elementsEqual(text.utf8) else { return text }
        let result = NSMutableString(string: text)
        for reference in references.reversed() where reference.record["kind"] == "assistant-citation" {
            guard let source = reference.record["source"].string, let quote = AssistantCitation(source) else { continue }
            var passage = quote.text
            if let note = quote.comment, !note.isEmpty { passage += "\n" + String(localized: "Comment") + "\n" + note }
            result.replaceCharacters(in: reference.range, with: passage)
        }
        return result as String
    }

    func isCitationSource(_ message: String) -> Bool {
        kind == .assistant && raw["type"] == "assistant_message"
            && (raw["messageId"].string ?? id).utf8.elementsEqual(message.utf8)
    }
}
