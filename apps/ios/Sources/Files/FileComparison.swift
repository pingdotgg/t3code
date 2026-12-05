import Foundation

struct FileComparison: Sendable {
    enum Choice: Sendable { case draft, server, both }

    // Canonically equivalent Swift strings can have different bytes. Keep each
    // terminator with its line so taking one side also preserves its final newline.
    struct Line: Hashable, Sendable {
        let bytes: ArraySlice<UInt8>
        var text: String { String(decoding: bytes, as: UTF8.self) }
    }

    struct Change: Sendable {
        let draft: Range<Int>
        let server: Range<Int>
        var canKeepBoth: Bool { !draft.isEmpty && !server.isEmpty }
    }

    let draft: [Line]
    let server: [Line]
    let changes: [Change]

    init(server: String, draft: String) {
        self.server = Self.lines(server)
        self.draft = Self.lines(draft)
        changes = Self.compare(self.server, self.draft)
    }

    private static func lines(_ text: String) -> [Line] {
        let bytes = Array(text.utf8)
        var result: [Line] = []
        var start = 0
        for end in bytes.indices where bytes[end] == 10 {
            result.append(Line(bytes: bytes[start...end]))
            start = end + 1
        }
        if start < bytes.count { result.append(Line(bytes: bytes[start...])) }
        return result
    }

    private static func compare(_ server: [Line], _ draft: [Line]) -> [Change] {
        var first = 0, oldEnd = server.count, newEnd = draft.count
        while first < oldEnd, first < newEnd, server[first] == draft[first] { first += 1 }
        while oldEnd > first, newEnd > first, server[oldEnd - 1] == draft[newEnd - 1] {
            oldEnd -= 1
            newEnd -= 1
        }
        // Bound the cost of diffing unrelated files. The entire changed span
        // is still available for review and both unchanged ends stay intact.
        guard oldEnd - first + newEnd - first <= 2_000 else {
            return [Change(draft: first..<newEnd, server: first..<oldEnd)]
        }
        var removed = IndexSet(), added = IndexSet()
        for change in draft[first..<newEnd].difference(from: server[first..<oldEnd]) {
            switch change {
            case .remove(let offset, _, _): removed.insert(first + offset)
            case .insert(let offset, _, _): added.insert(first + offset)
            }
        }
        var result: [Change] = []
        var i = first, j = first
        while i < oldEnd || j < newEnd {
            if !removed.contains(i), !added.contains(j) {
                i += 1
                j += 1
                continue
            }
            let old = i, new = j
            while removed.contains(i) { i += 1 }
            while added.contains(j) { j += 1 }
            result.append(Change(draft: new..<j, server: old..<i))
        }
        return result
    }

    func merge(_ choices: [Choice?]) -> String? {
        guard choices.count == changes.count else { return nil }
        var bytes: [UInt8] = []
        var start = 0
        for (change, choice) in zip(changes, choices) {
            guard let choice else { return nil }
            for line in draft[start..<change.draft.lowerBound] { bytes.append(contentsOf: line.bytes) }
            if choice != .server {
                for line in draft[change.draft] { bytes.append(contentsOf: line.bytes) }
            }
            if choice == .both {
                guard change.canKeepBoth else { return nil }
                if bytes.last != 10 {
                    // Two unterminated alternatives must remain separate lines.
                    let terminated = draft.last { $0.bytes.last == 10 } ?? server.first { $0.bytes.last == 10 }
                    if terminated?.bytes.suffix(2).elementsEqual([13, 10]) == true { bytes.append(13) }
                    bytes.append(10)
                }
            }
            if choice != .draft {
                for line in server[change.server] { bytes.append(contentsOf: line.bytes) }
            }
            start = change.draft.upperBound
        }
        for line in draft[start...] { bytes.append(contentsOf: line.bytes) }
        return String(decoding: bytes, as: UTF8.self)
    }
}
