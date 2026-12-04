import Foundation

// The wire limits count UTF-16 units, as in the shared JavaScript query parser.
func reviewListText(_ text: String, limit: Int = 200) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    var units = trimmed.utf16.prefix(limit)
    if let last = units.last, (0xD800...0xDBFF).contains(last) { units = units.dropLast() }
    return String(decoding: units, as: UTF16.self).trimmingCharacters(in: .whitespacesAndNewlines)
}

enum ReviewListQualifier: String, Codable {
    case author, draft, review, checks
}

// Keep this grammar in sync with packages/client-runtime/src/pullRequestQuery.ts.
// A comma joins alternatives within one label group. Separate groups must all match.
struct ReviewListQuery {
    private static let quoted = #""(?:[^"\\]|\\"(?![\s,]|$)|\\)*""#
    private static let quotedParts = try! NSRegularExpression(pattern: quoted)
    private static let tokens = try! NSRegularExpression(pattern: #"(?:[^\s"]|"# + quoted + ")+")
    private static let names = try! NSRegularExpression(pattern: #"(?:[^,"]|"# + quoted + ")+")
    private static let ignored: Set<String> = [
        "archived", "assignee", "base", "closed", "commenter", "comments", "created", "head", "in",
        "interactions", "involves", "language", "linked", "mentions", "merged", "milestone", "no",
        "org", "project", "reactions", "repo", "review-involves", "review-requested", "reviewed-by",
        "sort", "state", "team", "team-review-requested", "team-review-requested-user", "updated",
        "user", "user-review-requested",
    ]

    private(set) var text = ""
    private(set) var values: [ReviewListQualifier: String]
    private(set) var labels: [[String]] = []
    private(set) var excluded: [String] = []
    private var spans: [ReviewListQualifier: [NSRange]] = [:]

    static func isViewer(_ name: String) -> Bool { ["me", "@me"].contains(name.lowercased()) }

    private static func unquote(_ source: String) -> String {
        guard source.contains("\"") else { return source.trimmingCharacters(in: .whitespacesAndNewlines) }
        let result = NSMutableString(string: source)
        for part in quotedParts.matches(in: source, range: NSRange(source.startIndex..., in: source)).reversed() {
            let inner = result.substring(with: NSRange(location: part.range.location + 1, length: part.range.length - 2))
            result.replaceCharacters(in: part.range, with: inner.replacingOccurrences(of: #"\""#, with: "\""))
        }
        return (result as String).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    init(_ query: String, menu: ReviewListFilters = .init()) {
        values = menu.values
        labels = menu.labels.sorted().map { [$0] }
        let picked = Set(labels.map { $0.map { $0.lowercased() } })
        var typedGroups = Set<[String]>()
        var excludedNames = Set<String>()
        var authors = Set<String>()
        var words: [String] = []
        let source = query as NSString
        for match in Self.tokens.matches(in: query, range: NSRange(location: 0, length: source.length)) {
            let token = source.substring(with: match.range)
            let negative = token.hasPrefix("-")
            let pair = token.dropFirst(negative ? 1 : 0).split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, pair[0].wholeMatch(of: #/[A-Za-z][A-Za-z0-9_-]*/#) != nil else {
                words.append(token)
                continue
            }
            let key = pair[0].lowercased()
            let raw = String(pair[1])
            let value = Self.unquote(raw)
            let lower = value.lowercased()
            guard !value.isEmpty else { words.append(token); continue }
            var scalar: (ReviewListQualifier, String)?
            switch key {
            case "author":
                if negative { continue }
                let login = reviewListText(value)
                authors.insert(Self.isViewer(login) ? "me" : login.lowercased())
                scalar = (.author, login)
            case "is":
                guard lower == "draft" else { continue }
                scalar = (.draft, negative ? "hide" : "only")
            case "draft":
                if lower == "true" || lower == "false" {
                    scalar = (.draft, (lower == "true") != negative ? "only" : "hide")
                }
            case "review":
                let aliases = ["changes_requested": "changes-requested", "required": "review-required"]
                let review = aliases[lower] ?? lower
                if ["approved", "changes-requested", "review-required", "none"].contains(review) {
                    if negative { continue }
                    scalar = (.review, review)
                }
            case "status", "checks":
                if key == "status" && lower == "pending" { continue }
                let checks = ["success": "passing", "failure": "failing"][lower] ?? lower
                if ["passing", "failing"].contains(checks) {
                    if negative { continue }
                    scalar = (.checks, checks)
                }
            default:
                if Self.ignored.contains(key) || (key == "type" && !negative && lower == "pr") { continue }
                if key != "label" && value.hasPrefix("/") { words.append(token); continue }
                let prefix = key == "label" ? "" : String(pair[0]) + ":"
                let list = prefix + raw
                var seen = Set<String>()
                var group: [String] = []
                for part in Self.names.matches(in: list, range: NSRange(list.startIndex..., in: list)) {
                    var name = Self.unquote((list as NSString).substring(with: part.range))
                    if name.isEmpty || name == prefix { continue }
                    if !name.contains(":") { name = prefix + name }
                    name = reviewListText(name)
                    if seen.insert(name.lowercased()).inserted { group.append(name) }
                    if group.count == 10 { break }
                }
                guard !group.isEmpty else { words.append(token); continue }
                if negative {
                    for name in group where excluded.count < 10 && excludedNames.insert(name.lowercased()).inserted {
                        excluded.append(name)
                    }
                } else if typedGroups.count < 10 {
                    let key = seen.sorted()
                    if typedGroups.insert(key).inserted && !picked.contains(key) { labels.append(group) }
                }
                continue
            }
            if let (field, value) = scalar {
                if field != .author || spans[field] == nil { values[field] = value }
                spans[field, default: []].append(match.range)
            } else {
                words.append(token)
            }
        }
        if authors.count > 1 { values[.author] = menu.values[.author] }
        text = reviewListText(words.joined(separator: " "))
    }

    func removing(_ field: ReviewListQualifier, from query: String) -> String {
        guard let ranges = spans[field] else { return query }
        let result = NSMutableString(string: query)
        for range in ranges.reversed() {
            var end = NSMaxRange(range)
            while end < result.length, let scalar = UnicodeScalar(result.character(at: end)),
                  CharacterSet.whitespacesAndNewlines.contains(scalar) { end += 1 }
            result.deleteCharacters(in: NSRange(location: range.location, length: end - range.location))
        }
        return (result as String).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var payload: JSON {
        var result: JSON = [:]
        for (field, value) in values { result[field.rawValue] = .string(value) }
        if !labels.isEmpty { result["labels"] = .array(labels.prefix(10).map { .array($0.map(JSON.string)) }) }
        if !excluded.isEmpty { result["excludedLabels"] = .array(excluded.map(JSON.string)) }
        return result
    }
}
