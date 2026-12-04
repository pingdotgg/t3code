import Foundation

enum TimelineRequest: Equatable, Sendable {
    case earlier
    case gap(String)
    case work(String)
    case entry(String)
}

// Keep page controls in source coordinates. Filtering and collapsing steps must
// never hide a break in the conversation or join two runs of incomplete history.
struct TimelinePages: Equatable {
    private struct Work: Equatable {
        let id: String
        let cursor: String
        let run: String?
        let first: Int
        let last: Int
    }

    let top: String?
    let gaps: [HistoryGap]
    private var work: [Work] = []
    private(set) var controls: [Int: [TimelineRow.ID]] = [:]

    init(items: [TimelineItem] = [], top: String? = nil, gaps: [HistoryGap] = []) {
        self.top = top
        self.gaps = gaps
        var position = 0
        for gap in gaps {
            while position < items.count {
                let item = items[position]
                if item.id == gap.seamItemID || (item.raw["ordinal"].int ?? -1) >= gap.ordinal { break }
                position += 1
            }
            controls[position, default: []].append(.gap(gap.seamItemID))
        }
        for (index, item) in items.enumerated() {
            let deferred = item.raw["deferredWork"]
            guard let cursor = deferred["cursor"].string, let first = item.raw["ordinal"].int,
                  let last = deferred["lastOrdinal"].int else { continue }
            work.append(Work(id: item.id, cursor: cursor, run: item.runId, first: first, last: last))
            controls[index + 1, default: []].insert(.work(item.id), at: 0)
        }
    }

    var next: TimelineRequest? {
        if let gap = gaps.last { return .gap(gap.seamItemID) }
        if top != nil { return .earlier }
        return work.last.map { .work($0.id) }
    }

    func request(for entry: String?, ordinal: Int? = nil, run: String? = nil) -> TimelineRequest? {
        if let ordinal, let group = work.first(where: {
            $0.first < ordinal && ordinal <= $0.last && (run == nil || $0.run == run)
        }) { return .work(group.id) }
        guard let entry else { return next }
        guard top != nil || !gaps.isEmpty else { return nil }
        return .entry(entry)
    }
}
