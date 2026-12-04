import Foundation

struct ReviewLocation: Hashable {
    let path: String
    var old = false
    var line: Int?
    var end: Int?

    var label: String {
        guard let line else { return path }
        let range = end.map { $0 == line ? "" : "–\($0)" } ?? ""
        return "\(path):\(line)\(range)" + (old ? String(localized: " (old)") : "")
    }

    private func number(_ row: GitPatch.Line) -> Int? {
        old ? row.oldNumber : (row.kind == .deletion ? nil : row.number)
    }

    func row(in file: GitPatch) -> Int? {
        guard let line else { return nil }
        let last = end ?? line
        return file.lines.firstIndex { row in
            guard let value = number(row) else { return false }
            return value >= line && value <= last
        }
    }

    func preview(in file: GitPatch) -> String? {
        guard let anchor = row(in: file), let last = end ?? line else { return nil }
        var start = anchor
        if file.lines[start].kind == .addition {
            while start > 0, anchor - start < 5, file.lines[start - 1].kind == .deletion { start -= 1 }
        }
        var finish = anchor
        for index in file.lines.indices.dropFirst(anchor + 1) {
            let row = file.lines[index]
            if row.kind == .header || (number(row) ?? 0) > last { break }
            if number(row) != nil { finish = index }
            if index - start >= 20 { break }
        }
        let incomplete = (number(file.lines[finish]) ?? 0) < last
        if file.lines[finish].kind == .deletion {
            while finish + 1 < file.lines.count, finish - start < 20, file.lines[finish + 1].kind == .addition { finish += 1 }
        }
        var rows = file.lines[start...finish].prefix(20).map { row -> String in
            let sign = row.kind == .addition ? "+" : row.kind == .deletion ? "−" : " "
            let text = row.text.prefix(180)
            return sign + " " + text + (text.endIndex == row.text.endIndex ? "" : "…")
        }
        if finish - start >= 20 || incomplete { rows.append("…") }
        return rows.joined(separator: "\n")
    }
}

// Index page cursors, not patches. A single retained line can otherwise keep an entire diff page alive.
actor ReviewFileLookup {
    private enum Source: Hashable {
        case page(String?)
        case omitted(String)
    }

    private let reference: JSON
    private let load: @Sendable (JSON) async throws -> ReviewChangesPage
    private var sources: [String: Source] = [:]
    private var next: Source? = .page(nil)
    private var canLoadOmitted = false

    init(environmentID: String, reference: JSON) {
        self.init(reference: reference) { try await ReviewChangesPage.load(environmentID: environmentID, payload: $0) }
    }

    init(reference: JSON, load: @escaping @Sendable (JSON) async throws -> ReviewChangesPage) {
        self.reference = reference
        self.load = load
    }

    func previews(_ locations: [ReviewLocation]) async throws -> [ReviewLocation: String] {
        var result: [ReviewLocation: String] = [:]
        let byPath = Dictionary(grouping: locations, by: \.path)
        try await read(paths: Set(byPath.keys), includeOmitted: false) { path, patch in
            for location in byPath[path] ?? [] { result[location] = location.preview(in: patch) }
        }
        return result
    }

    func file(_ path: String) async throws -> [GitPatch] {
        var result: [GitPatch] = []
        try await read(paths: [path], includeOmitted: true) { _, patch in result = [patch] }
        guard !result.isEmpty else {
            throw NSError(domain: "Review", code: 2, userInfo: [
                NSLocalizedDescriptionKey: String(localized: "This file is unavailable in the diff. Open the pull request in the browser.")
            ])
        }
        return result
    }

    private func read(paths: Set<String>, includeOmitted: Bool, found: (String, GitPatch) -> Void) async throws {
        var missing = paths
        var visited = Set<Source>()
        while !missing.isEmpty {
            try Task.checkCancellation()
            guard let source = missing.lazy.compactMap({ self.sources[$0] }).first ?? next,
                  visited.insert(source).inserted else { break }
            var payload = reference
            switch source {
            case .page(let cursor):
                if let cursor { payload["cursor"] = .string(cursor) }
            case .omitted(let path):
                guard includeOmitted, canLoadOmitted else {
                    missing.remove(path)
                    continue
                }
                payload["path"] = .string(path)
            }
            let page = try await load(payload)
            try Task.checkCancellation()
            if next == source { next = page.cursor.map { .page($0) } }
            canLoadOmitted = canLoadOmitted || page.canLoadOmitted
            for file in page.files {
                guard let patch = file.patch else {
                    sources[file.path] = .omitted(file.path)
                    continue
                }
                for name in [file.path, patch.previousPath].compactMap({ $0 }) {
                    if case .page = source { sources[name] = source }
                    if missing.remove(name) != nil { found(name, patch) }
                }
            }
        }
    }
}
