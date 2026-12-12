import CryptoKit
import Foundation

struct GitPatch: Sendable {
    struct Line: Sendable {
        enum Kind { case header, context, addition, deletion, note }
        static let previewLimit = 2_048
        let kind: Kind
        let text: Substring
        // A partial hunk needs both cursors, even on a row that consumes only one side.
        var oldPosition = 0
        var newPosition = 0
        var comparisonRow: Int?

        var oldNumber: Int? { kind == .deletion || kind == .context ? oldPosition : nil }
        var newNumber: Int? { kind == .addition || kind == .context ? newPosition : nil }
        var number: Int? { newNumber ?? oldNumber }
        var shortened: Bool {
            text.utf8.count > Self.previewLimit && text.prefix(Self.previewLimit).endIndex != text.endIndex
        }
    }

    struct WordComparison: Sendable {
        let other: Substring
        let isAddition: Bool

        func ranges(in source: String) -> [NSRange] {
            // Use the displayed text on both sides, including expanded tabs.
            guard !other.isEmpty, source.utf8.count <= 3_000, other.utf8.count <= 3_000 else { return [] }
            let counterpart = other.replacingOccurrences(of: "\t", with: "    ")
            guard source.utf16.count <= 1_000, counterpart.utf16.count <= 1_000 else { return [] }
            let pattern = #/\w+|\s+|./#
            let here = source.matches(of: pattern).map(\.output)
            let there = counterpart.matches(of: pattern).map(\.output)
            // Bound the worst case for punctuation-heavy or generated lines.
            guard here.count + there.count <= 256 else { return [] }
            let (before, after) = isAddition ? (there, here) : (here, there)
            let edits = after.difference(from: before) { $0.utf8.elementsEqual($1.utf8) }
            var ranges: [Range<String.Index>] = []
            for edit in isAddition ? edits.insertions : edits.removals {
                let word: Substring
                switch edit {
                case .insert(_, let token, _), .remove(_, let token, _): word = token
                }
                guard word.first?.isWhitespace == false else { continue }
                if let last = ranges.last, source[last.upperBound..<word.startIndex].utf16.count <= 1 {
                    ranges[ranges.count - 1] = last.lowerBound..<word.endIndex
                } else {
                    guard ranges.count < 4 else { return [] }
                    ranges.append(word.startIndex..<word.endIndex)
                }
            }
            func nonWhitespaceLength(_ text: Substring) -> Int {
                text.reduce(0) { $0 + ($1.isWhitespace ? 0 : $1.utf16.count) }
            }
            // Broad rewrites already have the full-line tint.
            let changed = ranges.reduce(0) { $0 + nonWhitespaceLength(source[$1]) }
            guard changed > 0, changed * 100 <= nonWhitespaceLength(source[...]) * 45 else { return [] }
            return ranges.map { NSRange($0, in: source) }
        }
    }

    var path: String
    var previousPath: String?
    var lines: [Line] = []
    var additions = 0
    var deletions = 0
    var isDeleted = false
    var isSource = false
    var isPartial = false
    var canExpand = false
    private(set) var originalText: Substring?
    private var shortensLines = false
    var textForLongLines: Substring? { shortensLines ? originalText : nil }
    enum Coverage: Sendable {
        case partial, shortened, opened

        var warning: String? {
            switch self {
            case .partial: String(localized: "Partial diff")
            case .shortened: String(localized: "Long lines shortened")
            case .opened: nil
            }
        }

        static func preview(_ files: [GitPatch]) -> Self {
            if files.contains(where: \.isPartial) { return .partial }
            return files.contains { $0.textForLongLines != nil } ? .shortened : .opened
        }
    }

    // A live text reader must keep updating even when the lines get shorter.
    mutating func keepText(_ source: Substring) {
        originalText = source
        shortensLines = lines.contains(where: \.shortened)
    }

    func comparison(at row: Int) -> WordComparison? {
        let line = lines[row]
        guard let other = line.comparisonRow else { return nil }
        return WordComparison(other: lines[other].text, isAddition: line.kind == .addition)
    }

    func location(for line: Line) -> String {
        let source = line.kind == .deletion ? previousPath ?? path : path
        let number = line.number.map { ":\($0)" } ?? ""
        return source + number + (line.kind == .deletion ? " (removed)" : "")
    }

    func quote(_ line: Line) -> String {
        "\(location(for: line))\n> \(line.text)\n\n"
    }

    struct Excerpt {
        let location: String
        let diff: String
        let startIndex: Int
        let endIndex: Int
        let rangeLabel: String
    }

    func excerpt(from anchor: Int, through end: Int) -> Excerpt? {
        guard lines.indices.contains(anchor), lines.indices.contains(end) else { return nil }
        let rows = lines[min(anchor, end)...max(anchor, end)]
        guard let first = rows.first?.number, let last = rows.last?.number else { return nil }
        var diff = ""
        var remaining = 64_000
        // A selection can cross collapsed context. Start a new hunk instead of
        // implying the hidden lines are adjacent to the rows on either side.
        for hunk in rows.split(whereSeparator: { $0.kind == .header }) {
            guard let first = hunk.first(where: { $0.number != nil }) else { continue }
            guard first.oldPosition > 0, first.newPosition > 0 else { return nil }
            var body = ""
            var oldCount = 0, newCount = 0
            for line in hunk where line.number != nil {
                remaining -= line.text.utf16.count + 2
                guard remaining >= 0 else { return nil }
                if line.kind != .addition { oldCount += 1 }
                if line.kind != .deletion { newCount += 1 }
                body += line.kind == .addition ? "\n+" : line.kind == .deletion ? "\n-" : "\n "
                body += line.text
            }
            let old = first.oldPosition - (oldCount == 0 ? 1 : 0)
            let new = first.newPosition - (newCount == 0 ? 1 : 0)
            let header = "@@ -\(old),\(oldCount) +\(new),\(newCount) @@"
            remaining -= header.utf16.count + 1
            guard remaining >= 0 else { return nil }
            if !diff.isEmpty { diff += "\n" }
            diff += header + body
        }
        func span(_ numbers: [Int]) -> String {
            guard let first = numbers.first, let last = numbers.last else { return "" }
            return first == last ? "\(first)" : "\(first)–\(last)"
        }
        let before = span(rows.compactMap(\.oldNumber))
        let after = span(rows.compactMap { $0.kind == .deletion ? nil : $0.number })
        let old = "\(previousPath ?? path):\(before)"
        let new = "\(path):\(after)"
        let location = after.isEmpty ? old + " (removed)" : rows.contains { $0.kind == .deletion } ? "\(old) → \(new)" : new
        // Shared review offsets count numbered rows only, including unchanged context.
        let start = lines[..<rows.startIndex].count { $0.number != nil }
        let count = rows.count { $0.number != nil }
        let marker = before.isEmpty ? "+" : after.isEmpty ? "-" : ""
        let range = first > last ? "\(count) lines" : first == last ? "\(marker)\(first)" : "\(marker)\(first) to \(marker)\(last)"
        return Excerpt(location: location, diff: diff, startIndex: start, endIndex: start + count - 1, rangeLabel: range)
    }

    // A reading position can use a nearby line. A comment needs one exact match,
    // including the sign, whitespace and Unicode spelling of each complete row.
    struct ReviewRows {
        private var body = Data([10])
        private var rows: [Int] = []

        init(_ file: GitPatch) {
            for (row, line) in file.lines.enumerated() where line.number != nil {
                rows.append(row)
                body.append(line.kind == .addition ? 43 : line.kind == .deletion ? 45 : 32)
                body.append(contentsOf: line.text.utf8)
                body.append(10)
            }
        }

        func match(_ diff: String) -> ClosedRange<Int>? {
            var selected = Data([10])
            var count = 0
            for line in diff.utf8.split(separator: 10) where line.first != 64 {
                selected.append(contentsOf: line)
                selected.append(10)
                count += 1
            }
            guard count > 0, let found = body.range(of: selected),
                  body.range(of: selected, options: .backwards) == found else { return nil }
            let start = body[..<found.lowerBound].count { $0 == 10 }
            guard rows.indices.contains(start + count - 1) else { return nil }
            return rows[start]...rows[start + count - 1]
        }
    }

    // A unique line such as "return nil" can disappear in one function and
    // appear in another. Keep the nearby code private to the saved draft.
    func reviewContext(around range: ClosedRange<Int>) -> Data? {
        guard !lines[range].contains(where: { $0.kind == .header }) else { return nil }
        func neighbor(_ indices: some Sequence<Int>) -> String {
            for index in indices {
                let line = lines[index]
                if line.kind == .header { break }
                guard line.number != nil, line.text.contains(where: { $0.isLetter || $0.isNumber }) else { continue }
                let sign = line.kind == .addition ? "+" : line.kind == .deletion ? "-" : " "
                return sign + line.text
            }
            return ""
        }
        let preceding = lines.indices[..<range.lowerBound].reversed()
        let before = neighbor(preceding.prefix(3))
        let after = neighbor(lines.indices.dropFirst(range.upperBound + 1).prefix(3))
        let header = preceding.first { lines[$0].kind == .header }.map { lines[$0].text } ?? ""
        let scope = header.dropFirst(2).range(of: "@@").map { String(header[$0.upperBound...]) } ?? ""
        guard !before.isEmpty || !after.isEmpty || !scope.isEmpty else { return nil }
        // A one-line note can follow inserted lines, but not a different site in the base file.
        let base = range.count == 1 ? String(lines[range.lowerBound].oldPosition) : ""
        return Data(SHA256.hash(data: Data([base, scope, before, after].joined(separator: "\n").utf8)))
    }

    // Additions and deletions can share a line number. Follow the text if
    // another edit moved it, then fall back to the same side and line number.
    func row(matching line: Line, near row: Int) -> Int? {
        if lines.indices.contains(row), lines[row].kind == line.kind, lines[row].text == line.text { return row }
        var nearest: Int?
        var sameNumber: Int?
        for (index, candidate) in lines.enumerated() where candidate.kind == line.kind {
            if let number = line.number, candidate.number == number { sameNumber = index }
            guard candidate.text == line.text else { continue }
            if candidate.number != nil, candidate.number == line.number { return index }
            if let nearest, abs(nearest - row) <= abs(index - row) { continue }
            nearest = index
        }
        return nearest ?? sameNumber ?? lines.indices.last.map { min(row, $0) }
    }

    static func parse(_ diff: String, folder: String = "", fallback: String = "",
                      partial: Bool = false, canExpand: Bool = false) -> [GitPatch] {
        var files: [GitPatch] = []
        var file = GitPatch(path: fallback)
        var old = 0
        var new = 0
        var inHunk = false
        var nextDeletion: Int?
        let prefix = folder.isEmpty || folder == "." ? "" : folder + "/"
        // A few MiB of single-character rows can otherwise create millions of line records.
        let lineLimit = 128_000
        // A byte limit can cut a changed line in half. Never offer the fragment as a complete line.
        var end = partial ? (diff.lastIndex { $0 == "\n" || $0 == "\r\n" } ?? diff.startIndex) : diff.endIndex
        var rows = diff[..<end].split(maxSplits: lineLimit, whereSeparator: { $0 == "\n" || $0 == "\r\n" })
        let clipped = rows.count > lineLimit
        if clipped { end = rows.removeLast().startIndex }
        var fileStart = diff.startIndex
        func finish(at end: String.Index) {
            guard !file.lines.isEmpty else { return }
            file.previousPath = file.previousPath.flatMap { $0 == file.path ? nil : prefix + $0 }
            file.path = prefix + file.path
            file.isPartial = partial || clipped
            file.keepText(diff[fileStart..<end])
            files.append(file)
        }

        for line in rows {
            if line.hasPrefix("diff --git ") {
                finish(at: line.startIndex)
                fileStart = line.startIndex
                inHunk = false
                let paths = line.dropFirst(11)
                let quoted = paths.range(of: " \"b/", options: .backwards).map {
                    String(unquote(paths[paths.index(after: $0.lowerBound)...]).dropFirst(2))
                }
                let guess = quoted ?? paths.range(of: " b/", options: .backwards).map { String(paths[$0.upperBound...]) }
                file = GitPatch(path: fallback.isEmpty ? guess ?? String(paths) : fallback)
                continue
            }
            if line.hasPrefix("@@ ") {
                let fields = line.split(separator: " ", maxSplits: 3)
                func start(_ range: Substring) -> Int {
                    let number = Int(range.dropFirst().prefix { $0.isNumber }) ?? 0
                    return range.hasSuffix(",0") ? number &+ 1 : number
                }
                guard fields.count >= 3 else { continue }
                old = start(fields[1])
                new = start(fields[2])
                inHunk = true
                nextDeletion = nil
                file.lines.append(.init(kind: .header, text: line))
            } else if inHunk && line.first == "+" {
                let row = file.lines.count
                file.lines.append(.init(kind: .addition, text: line.dropFirst(), oldPosition: old, newPosition: new, comparisonRow: nextDeletion))
                if let removed = nextDeletion {
                    file.lines[removed].comparisonRow = row
                    nextDeletion = file.lines[removed + 1].kind == .deletion ? removed + 1 : nil
                }
                file.additions += 1
                new &+= 1
            } else if inHunk && line.first == "-" {
                if file.lines.last?.kind != .deletion { nextDeletion = file.lines.count }
                file.lines.append(.init(kind: .deletion, text: line.dropFirst(), oldPosition: old, newPosition: new))
                file.deletions += 1
                old &+= 1
            } else if inHunk && line.first == " " {
                nextDeletion = nil
                file.lines.append(.init(kind: .context, text: line.dropFirst(), oldPosition: old, newPosition: new))
                old &+= 1
                new &+= 1
            } else if !inHunk && (line.hasPrefix("--- ") || line.hasPrefix("+++ ")) {
                let path = unquote(line.dropFirst(4).prefix { $0 != "\t" })
                if path != "/dev/null" {
                    file.path = path.hasPrefix("a/") || path.hasPrefix("b/") ? String(path.dropFirst(2)) : path
                    if line.hasPrefix("--- ") { file.previousPath = file.path }
                } else if line.hasPrefix("+++ ") {
                    file.isDeleted = true
                }
            } else if !line.hasPrefix("index ") {
                if !inHunk && line.hasPrefix("deleted file mode ") { file.isDeleted = true }
                if line.hasPrefix("rename from ") { file.previousPath = unquote(line.dropFirst(12)) }
                if line.hasPrefix("rename to ") { file.path = unquote(line.dropFirst(10)) }
                file.lines.append(.init(kind: .note, text: line))
            }
        }
        if clipped || partial {
            let notice = clipped ? String(localized: "Partial diff") : String(localized: "The server returned a partial diff.")
            file.lines.append(.init(kind: .note, text: Substring(notice)))
        }
        finish(at: end)
        if canExpand, partial, !clipped, files.count == 1 { files[0].canExpand = true }
        return files
    }

    // Git quotes non-ASCII paths as octal UTF-8 bytes.
    private static func unquote(_ value: Substring) -> String {
        guard value.first == "\"", value.last == "\"" else { return String(value) }
        var bytes = value.dropFirst().dropLast().utf8[...]
        var result: [UInt8] = []
        while let byte = bytes.popFirst() {
            guard byte == 92, let escape = bytes.popFirst() else {
                result.append(byte)
                continue
            }
            if (48...55).contains(escape) {
                var octal = escape - 48
                for _ in 0..<2 {
                    guard let next = bytes.first, (48...55).contains(next) else { break }
                    octal = (octal &* 8) &+ (next - 48)
                    bytes.removeFirst()
                }
                result.append(octal)
            } else {
                result.append([110: 10, 116: 9, 114: 13][escape] ?? escape)
            }
        }
        return String(decoding: result, as: UTF8.self)
    }
}

struct GitReviewFile: Sendable {
    let path: String
    let previousPath: String?
    let parentSHA: String?
    let additions: Int
    let deletions: Int
    let request: JSON

    init?(file: JSON, source: JSON, cwd: String) {
        guard let name = file["path"].string, !name.isEmpty, let kind = source["kind"].string else { return nil }
        path = name
        previousPath = file["previousPath"].string
        parentSHA = kind == "commit" ? source["baseRef"].string : nil
        additions = file["additions"].int ?? 0
        deletions = file["deletions"].int ?? 0
        var spec: JSON = ["path": .string(name), "previousPath": file["previousPath"], "sourceKind": .string(kind)]
        if file["changeType"].string != nil { spec["changeType"] = file["changeType"] }
        var input: JSON = ["cwd": .string(cwd), "file": spec]
        if kind == "commit" { input["commitSha"] = source["headRef"] }
        if kind == "branch-range" {
            if source["baseRef"].string != nil { input["baseRef"] = source["baseRef"] }
            if source["mergeBase"].string != nil { input["mergeBase"] = source["mergeBase"] }
        }
        request = input
    }
}

struct GitTurn: Equatable {
    let ordinal: Int
    var hasFiles = false
    var additions = 0
    var deletions = 0

    static func summaries(_ checkpoints: [JSON]) -> [Self] {
        // A tracked repository can have a checkpoint for the same run with no app ordinal.
        let runs = Dictionary(grouping: checkpoints.filter { $0["runId"].string != nil }) { $0["runId"] }
        return runs.values.compactMap { records in
            guard let ordinal = records.lazy.compactMap({ $0["appRunOrdinal"].int }).first, ordinal > 0 else { return nil }
            var turn = Self(ordinal: ordinal)
            var available = false
            for record in records {
                let files = record["files"].array ?? []
                let totals = record["filesTotal"]
                if !files.isEmpty || (totals["count"].int ?? 0) > 0 { turn.hasFiles = true }
                if record["status"].string == "ready" { available = true }
                for stat in totals == .null ? files : [totals] {
                    turn.additions += stat["additions"].int ?? 0
                    turn.deletions += stat["deletions"].int ?? 0
                }
            }
            return available || turn.hasFiles ? turn : nil
        }.sorted { $0.ordinal > $1.ordinal }
    }
}
