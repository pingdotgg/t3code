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
        var hasSharedLines = false
        var canKeepBoth: Bool { !draft.isEmpty && !server.isEmpty && !hasSharedLines }
    }

    let draft: [Line]
    let server: [Line]
    let changes: [Change]

    init(server: String, draft: String, choosingLines: Bool = false) {
        self.server = Self.lines(server)
        self.draft = Self.lines(draft)
        let blocks = Self.compare(self.server, self.draft)
        changes = choosingLines ? blocks.flatMap { change -> [Change] in
            // Let nearby settings be picked independently without turning a large
            // replacement into hundreds of required decisions.
            guard (2...4).contains(change.draft.count), change.draft.count == change.server.count,
                  !change.hasSharedLines else { return [change] }
            return zip(change.draft, change.server).map { local, remote in
                Change(draft: local..<(local + 1), server: remote..<(remote + 1))
            }
        } : blocks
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
        var removed = IndexSet(), added = IndexSet()
        let old = server[first..<oldEnd], new = draft[first..<newEnd]
        if old.count + new.count <= 2_000 {
            for change in new.difference(from: old) {
                switch change {
                case .remove(let offset, _, _): removed.insert(first + offset)
                case .insert(let offset, _, _): added.insert(first + offset)
                }
            }
        } else if let edits = sparseEdits(old, new) {
            (removed, added) = edits
        } else {
            let shared = old.count < new.count ? !Set(old).isDisjoint(with: new) : !Set(new).isDisjoint(with: old)
            return [Change(draft: new.indices, server: old.indices, hasSharedLines: shared)]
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

    // Bounded Myers search. Each diagonal keeps the path that matched furthest
    // after this many edits. Distant edits can span any number of unchanged lines.
    private static func sparseEdits(_ old: ArraySlice<Line>, _ new: ArraySlice<Line>) -> (IndexSet, IndexSet)? {
        struct Path {
            var i: Int
            var j: Int
            var removed = IndexSet()
            var added = IndexSet()
        }
        let limit = 64
        guard abs(old.count - new.count) <= limit else { return nil }
        var paths = [0: Path(i: old.startIndex, j: new.startIndex)]
        for distance in 1...limit {
            var next: [Int: Path] = [:]
            for diagonal in stride(from: -distance, through: distance, by: 2) {
                let remove = paths[diagonal - 1].flatMap { $0.i < old.endIndex ? $0 : nil }
                let add = paths[diagonal + 1].flatMap { $0.j < new.endIndex ? $0 : nil }
                var path: Path
                if let remove, remove.i >= (add?.i ?? -1) {
                    path = remove
                    path.removed.insert(path.i)
                    path.i += 1
                } else if let add {
                    path = add
                    path.added.insert(path.j)
                    path.j += 1
                } else { continue }
                while path.i < old.endIndex, path.j < new.endIndex, old[path.i] == new[path.j] {
                    path.i += 1
                    path.j += 1
                }
                if path.i == old.endIndex, path.j == new.endIndex { return (path.removed, path.added) }
                next[diagonal] = path
            }
            paths = next
        }
        return nil
    }

    func combined(_ change: Change) -> [Line]? {
        guard change.canKeepBoth else { return nil }
        var lines = Array(draft[change.draft])
        if let last = lines.last, last.bytes.last != 10 {
            let terminated = draft.last { $0.bytes.last == 10 } ?? server.first { $0.bytes.last == 10 }
            var bytes = Array(last.bytes)
            if terminated?.bytes.suffix(2).elementsEqual([13, 10]) == true { bytes.append(13) }
            bytes.append(10)
            lines[lines.count - 1] = Line(bytes: bytes[...])
        }
        lines.append(contentsOf: server[change.server])
        return lines
    }

    func merge(_ choices: [Choice?]) -> String? {
        guard choices.count == changes.count else { return nil }
        var bytes: [UInt8] = []
        var start = 0
        for (change, choice) in zip(changes, choices) {
            guard let choice else { return nil }
            for line in draft[start..<change.draft.lowerBound] { bytes.append(contentsOf: line.bytes) }
            switch choice {
            case .draft:
                for line in draft[change.draft] { bytes.append(contentsOf: line.bytes) }
            case .server:
                for line in server[change.server] { bytes.append(contentsOf: line.bytes) }
            case .both:
                guard let lines = combined(change) else { return nil }
                for line in lines { bytes.append(contentsOf: line.bytes) }
            }
            start = change.draft.upperBound
        }
        for line in draft[start...] { bytes.append(contentsOf: line.bytes) }
        return String(decoding: bytes, as: UTF8.self)
    }
}
