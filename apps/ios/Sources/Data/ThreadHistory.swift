import Foundation

struct HistoryGap: Equatable, Sendable {
    let seamItemID: String
    var cursor: String
    var ordinal: Int = .max
    var afterOrdinal: Int = -1
}

struct HistorySeam {
    let id: String
    let ordinal: Int

    init?(_ item: JSON) {
        // The server can include an earlier stop request so its result can render.
        guard item["type"] != "run_interrupt_request",
              let id = item["id"].string, let ordinal = item["ordinal"].int else { return nil }
        self.id = id
        self.ordinal = ordinal
    }
}

extension ThreadDetail {
    // Each gap is open at both ends. A page can split one gap and close several others.
    // Keep the original seam even if a live edit hides it or inserts a row above it.
    mutating func advanceHistory(_ items: [JSON], requested: String, next: String?, detached: Bool,
                                 top: inout HistorySeam?) {
        if !detached && historyGaps.isEmpty {
            historyCursor = next
            hasMoreHistory = next != nil
            top = next == nil ? nil : (items.lazy.compactMap(HistorySeam.init).first ?? top)
            return
        }

        let range = items.compactMap(HistorySeam.init)
        var gaps: [HistoryGap] = []
        if let cursor = historyCursor {
            let requestedTop = requested == cursor && !detached
            let first = range.first
            let reachesTop = first.map { $0.ordinal < (top?.ordinal ?? .max) } ?? false
            if next == nil || requestedTop || reachesTop {
                if !requestedTop, let seam = top, let last = range.last, last.ordinal < seam.ordinal {
                    gaps.append(HistoryGap(seamItemID: seam.id, cursor: cursor, ordinal: seam.ordinal,
                                           afterOrdinal: last.ordinal))
                }
                historyCursor = next
                hasMoreHistory = next != nil
                top = next == nil ? nil : (reachesTop ? first : top)
            }
        }
        for gap in historyGaps {
            let requestedGap = requested == gap.cursor && !detached
            let coversStart = next == nil || (range.first?.ordinal ?? .max) <= gap.afterOrdinal
            let coversEnd = requestedGap || (range.last?.ordinal ?? -1) >= gap.ordinal
            func inside(_ row: HistorySeam) -> Bool {
                row.ordinal > gap.afterOrdinal && row.ordinal < gap.ordinal
            }
            if let first = range.first(where: inside) {
                if !coversStart, let next {
                    gaps.append(HistoryGap(seamItemID: first.id, cursor: next, ordinal: first.ordinal,
                                           afterOrdinal: gap.afterOrdinal))
                }
                if !coversEnd, let last = range.last(where: inside) {
                    var lower = gap
                    lower.afterOrdinal = last.ordinal
                    gaps.append(lower)
                }
            } else if !coversStart || !coversEnd {
                // A positional cursor can return only overlap after new activity.
                var remaining = gap
                if requestedGap, let next { remaining.cursor = next }
                gaps.append(remaining)
            }
        }
        historyGaps = gaps
    }
}
