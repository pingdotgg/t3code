import Foundation

struct GitPatch: Sendable {
    struct Line: Sendable {
        enum Kind { case header, context, addition, deletion, note }
        let kind: Kind
        let number: Int?
        let text: Substring
        var oldNumber: Int?
    }

    var path: String
    var previousPath: String?
    var lines: [Line] = []
    var additions = 0
    var deletions = 0
    var isDeleted = false

    func location(for line: Line) -> String {
        let source = line.kind == .deletion ? previousPath ?? path : path
        let number = line.number.map { ":\($0)" } ?? ""
        return source + number + (line.kind == .deletion ? " (removed)" : "")
    }

    func quote(_ line: Line) -> String {
        "\(location(for: line))\n> \(line.text)\n\n"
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

    static func parse(_ diff: String, folder: String = "", fallback: String = "") -> [GitPatch] {
        var files: [GitPatch] = []
        var file = GitPatch(path: fallback)
        var old = 0
        var new = 0
        var inHunk = false
        let prefix = folder.isEmpty || folder == "." ? "" : folder + "/"
        func finish() {
            guard !file.lines.isEmpty else { return }
            file.previousPath = file.previousPath.flatMap { $0 == file.path ? nil : prefix + $0 }
            file.path = prefix + file.path
            files.append(file)
        }

        for line in diff.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
            if line.hasPrefix("diff --git ") {
                finish()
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
                    Int(range.dropFirst().prefix { $0.isNumber }) ?? 0
                }
                guard fields.count >= 3 else { continue }
                old = start(fields[1])
                new = start(fields[2])
                inHunk = true
                file.lines.append(.init(kind: .header, number: nil, text: line))
            } else if inHunk && line.first == "+" {
                file.lines.append(.init(kind: .addition, number: new, text: line.dropFirst()))
                file.additions += 1
                new &+= 1
            } else if inHunk && line.first == "-" {
                file.lines.append(.init(kind: .deletion, number: old, text: line.dropFirst(), oldNumber: old))
                file.deletions += 1
                old &+= 1
            } else if inHunk && line.first == " " {
                file.lines.append(.init(kind: .context, number: new, text: line.dropFirst(), oldNumber: old))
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
                file.lines.append(.init(kind: .note, number: nil, text: line))
            }
        }
        finish()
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
    let additions: Int
    let deletions: Int
    let request: JSON

    init?(file: JSON, source: JSON, cwd: String) {
        guard let name = file["path"].string, !name.isEmpty, let kind = source["kind"].string else { return nil }
        path = name
        previousPath = file["previousPath"].string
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
