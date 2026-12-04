import Foundation

extension ThreadSummary {
    var activeKey: String {
        if let manual = raw["activeOrderKey"].string { return manual }
        let anchor = max(dates.createdAt ?? .distantPast, dates.unsettledAt ?? .distantPast)
        return SidebarOrder.impliedKey(anchor)
    }
}

// These keys sync across clients. Keep the byte order and midpoint rules in sync with
// packages/client-runtime/src/state/threadSort.ts and packages/shared/src/pinOrderKey.ts.
struct SidebarOrder: Equatable, Sendable {
    let pinned: Bool
    private(set) var ids: [String]
    private(set) var keys: [String: String]
    private let reserved: Set<String>

    init(pinned: Bool, ids: [String], all: [ThreadSummary]) {
        self.pinned = pinned
        self.ids = ids
        let visible = Set(ids)
        var keys: [String: String] = [:]
        var reserved = Set<String>()
        let field = pinned ? "pinOrderKey" : "activeOrderKey"
        for thread in all {
            if visible.contains(thread.id) {
                keys[thread.id] = pinned ? thread.raw[field].string : thread.activeKey
            } else if let key = thread.raw[field].string {
                reserved.insert(key)
            }
        }
        self.keys = keys
        self.reserved = reserved
    }

    mutating func move(from: Int, to: Int) {
        guard from != to, ids.indices.contains(from), ids.indices.contains(to) else { return }
        let moved = ids.remove(at: from)
        ids.insert(moved, at: to)
        let before = to > 0 ? keys[ids[to - 1]] : nil
        let after = to + 1 < ids.count ? keys[ids[to + 1]] : nil
        if (to == 0 || before != nil) && (to == ids.count - 1 || after != nil) {
            var next = Self.between(before, after)
            while let key = next, reserved.contains(key) { next = Self.between(key, after) }
            if let next { keys[moved] = next; return }
        }

        // Equal neighbors or old pins without keys leave no gap. Space just the visible rows.
        let count = ids.count + reserved.count
        var width = 2
        var space = 26 * 26
        while space <= (count + 1) * 2 { width += 1; space *= 26 }
        let step = Double(space) / Double(count + 1)
        var i = 0
        for id in ids {
            var key: String
            repeat {
                i += 1
                let value = Int((Double(i) * step).rounded())
                key = Self.digits(value.isMultiple(of: 26) ? value + 1 : value, width: width)
            } while reserved.contains(key)
            keys[id] = key
        }
    }

    func changes(from original: Self) -> [(id: String, key: String)] {
        guard ids != original.ids else { return [] }
        return ids.compactMap { id in
            guard let key = keys[id], key != original.keys[id] else { return nil }
            return (id, key)
        }
    }

    static func impliedKey(_ date: Date) -> String {
        let maximum = 141_167_095_653_375 // 26^10 - 1
        let ms = Int(min(Double(maximum), max(0, (date.timeIntervalSince1970 * 1000).rounded())))
        return "0" + digits(maximum - ms, width: 10) + "n"
    }

    private static func digits(_ value: Int, width: Int) -> String {
        var value = value
        var bytes = [UInt8](repeating: 97, count: width)
        for i in bytes.indices.reversed() {
            bytes[i] += UInt8(value % 26)
            value /= 26
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    static func topPinKey(in threads: [ThreadSummary]) -> String? {
        let first = threads.lazy.filter(\.isPinned).compactMap { $0.raw["pinOrderKey"].string }.min()
        return between(nil, first)
    }

    static func between(_ before: String?, _ after: String?) -> String? {
        let low = before ?? ""
        let high = after ?? ""
        guard high.isEmpty || low < high else { return nil }
        func digits(_ key: String) -> ArraySlice<UInt8>? {
            let bytes = Array(key.utf8).dropFirst(key.hasPrefix("0") ? 1 : 0)
            guard key.isEmpty || (!bytes.isEmpty && bytes.last != 97 && bytes.allSatisfy({ (97...122).contains($0) })) else { return nil }
            return bytes
        }
        guard var a = digits(low), var b = digits(high) else { return nil }
        var result: [UInt8] = []
        if low.hasPrefix("0") || high.hasPrefix("0") {
            result.append(48)
            if !high.hasPrefix("0") { b = [] }
        }
        while true {
            let left = a.first ?? 97
            let right = b.first ?? 123
            if left == right {
                result.append(left)
                a = a.dropFirst()
                b = b.dropFirst()
            } else if right - left > 1 {
                result.append(left + (right - left + 1) / 2)
                break
            } else if b.count > 1 {
                result.append(right)
                break
            } else {
                result.append(left)
                a = a.dropFirst()
                b = []
            }
        }
        return String(decoding: result, as: UTF8.self)
    }
}
