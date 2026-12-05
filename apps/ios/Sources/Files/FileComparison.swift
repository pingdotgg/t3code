import Foundation

enum FileComparison {
    static func keep(_ draft: FileEdits.Draft, against reviewed: WorkspaceDocument) -> FileEdits.Draft? {
        guard reviewed.editable else { return nil }
        return .init(original: reviewed.text, text: draft.text)
    }

    // Compare UTF-8 bytes so normalization, CRLF and the final newline count as changes.
    // For a large replacement, show the entire changed span instead of an unbounded diff.
    static func patch(path: String, server: String, draft: String) -> GitPatch {
        let old = server.utf8.split(separator: 10, omittingEmptySubsequences: false).map { Array($0) }
        let new = draft.utf8.split(separator: 10, omittingEmptySubsequences: false).map { Array($0) }
        var result = GitPatch(path: path)
        var first = 0, oldEnd = old.count, newEnd = new.count
        while first < oldEnd, first < newEnd, old[first] == new[first] { first += 1 }
        while oldEnd > first, newEnd > first, old[oldEnd - 1] == new[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }
        var removed = IndexSet(), added = IndexSet()
        if oldEnd - first + newEnd - first > 2_000 {
            removed.insert(integersIn: first..<oldEnd)
            added.insert(integersIn: first..<newEnd)
        } else {
            for change in new[first..<newEnd].difference(from: old[first..<oldEnd]) {
                switch change {
                case .remove(let offset, _, _): removed.insert(first + offset)
                case .insert(let offset, _, _): added.insert(first + offset)
                }
            }
        }
        result.deletions = removed.count
        result.additions = added.count

        func display(_ line: [UInt8]) -> Substring {
            String(decoding: line, as: UTF8.self).replacingOccurrences(of: "\r", with: "␍")[...]
        }
        var i = first, j = first, unchanged = first
        func context(_ offsets: Range<Int>) {
            for offset in offsets {
                result.lines.append(.init(kind: .context, number: j + offset + 1, text: display(old[i + offset]),
                                          oldNumber: i + offset + 1))
            }
        }
        while i < oldEnd || j < newEnd {
            if !removed.contains(i), !added.contains(j) {
                i += 1
                j += 1
                unchanged += 1
                continue
            }
            if result.lines.isEmpty || unchanged > 4 {
                if !result.lines.isEmpty { context(-unchanged..<(-unchanged + 2)) }
                unchanged = min(2, unchanged)
                let header = "@@ -\(i - unchanged + 1) +\(j - unchanged + 1) @@"
                result.lines.append(.init(kind: .header, number: nil, text: header[...]))
            }
            context(-unchanged..<0)
            unchanged = 0
            while removed.contains(i) {
                result.lines.append(.init(kind: .deletion, number: i + 1, text: display(old[i]), oldNumber: i + 1))
                i += 1
            }
            while added.contains(j) {
                result.lines.append(.init(kind: .addition, number: j + 1, text: display(new[j])))
                j += 1
            }
        }
        if result.lines.isEmpty {
            result.lines.append(.init(kind: .note, number: nil, text: String(localized: "No changes")[...]))
        } else {
            context(0..<min(2, old.count - i))
        }
        return result
    }
}
