import UIKit

extension TimelineItem {
    var isStep: Bool { kind == .tool || kind == .reasoning }

    enum Steer: String, Codable {
        case direct = "steer"
        case promoted = "promoted_queued_to_steer"
    }

    var steer: Steer? {
        guard kind == .user, let intent = raw["inputIntent"].string else { return nil }
        return Steer(rawValue: intent)
    }
}

private extension TimelineItem {
    var failed: Bool { status == "failed" || status == "error" }

    func groups(with other: TimelineItem) -> Bool {
        isStep && other.isStep && runId == other.runId
    }

    var stepTitle: String {
        if let title, !title.isEmpty { return title }
        switch kind {
        case .reasoning: return isStreaming ? String(localized: "Thinking") : String(localized: "Reasoning")
        case .tool: return String(localized: "Tool")
        case .plan: return String(localized: "Plan")
        default: return String(localized: "Activity")
        }
    }

    var stepIcon: String {
        if kind == .reasoning { return "brain" }
        switch raw["type"].string {
        case "command_execution": return "t3-terminal"
        case "file_change": return "t3-square-pen"
        case "file_search": return "magnifyingglass"
        case "web_search": return "t3-globe"
        case "subagent": return "person.2"
        case "checkpoint": return "bookmark"
        default:
            let input = raw["input"]
            if input["command"].string != nil { return "t3-terminal" }
            if input["query"].string != nil { return "magnifyingglass" }
            if input["path"].string != nil || input["filePath"].string != nil || input["file_path"].string != nil {
                return "doc"
            }
            return "wrench"
        }
    }

    func stepTitle(relativeTo cwd: String?) -> String {
        let title = stepTitle
        guard let cwd, kind == .tool, raw["type"] == "file_change" || raw["type"] == "dynamic_tool" else { return title }
        let input = raw["input"]
        guard input["command"] == .null, input["query"] == .null else { return title }

        // The host owns these paths. Only Windows treats backslashes as separators.
        let windows = cwd.hasPrefix("\\\\") || cwd.hasPrefix("//") || cwd.dropFirst().first == ":"
        var root = windows ? cwd.replacingOccurrences(of: "\\", with: "/") : cwd
        guard root.hasPrefix("/") || (windows && root.dropFirst(2).first == "/") else { return title }
        while root.last == "/" { root.removeLast() }
        let label = windows ? title.replacingOccurrences(of: "\\", with: "/") : title
        guard let match = label.range(of: root + "/", options: windows ? .caseInsensitive : .literal) else { return title }

        // A search query or command can also start with the checkout path.
        let prefix = label[..<match.lowerBound]
        var action = prefix
        if let quote = action.last, "\"'`".contains(quote) { action.removeLast() }
        switch action {
        case "":
            let path = title.trimmingCharacters(in: CharacterSet(charactersIn: "\"'`"))
            guard raw["type"] == "file_change" ||
                ["path", "filePath", "file_path"].contains(where: { input[$0].string == path }) else { return title }
        case "Read ", "Edit ", "Edited ", "Write ", "Wrote ", "Create ", "Created ", "Delete ", "Deleted ",
             "Update ", "Updated ", "Add ", "Added ", "Remove ", "Removed ": break
        default: return title
        }
        let relative = label[match.upperBound...]
        guard !relative.isEmpty, relative.first != "/", !relative.hasPrefix(".."), !relative.contains("/..") else { return title }
        return String(prefix + (windows ? title.suffix(relative.count) : relative))
    }
}

struct TimelineRow {
    enum ID: Hashable, Codable {
        case history
        case gap(String)
        case work(String)
        case group(String)
        case item(String)

        var request: TimelineRequest? {
            switch self {
            case .history: .earlier
            case .gap(let id): .gap(id)
            case .work(let id): .work(id)
            case .group, .item: nil
            }
        }
    }

    let id: ID
    let range: Range<Int>
    let expanded: Bool

    func matchesAnchor(_ previous: ID, in items: [TimelineItem]) -> Bool {
        if id == previous { return true }
        guard case .group = id, case .group(let first) = previous else { return false }
        return items[range].contains { $0.id == first }
    }

    static func build(_ items: [TimelineItem], earlier: Bool, open: inout Set<ID>, filter: TimelineFilter = .init(),
                      pages: TimelinePages = .init()) -> [Self] {
        var rows: [Self] = earlier ? [Self(id: .history, range: 0..<0, expanded: false)] : []
        _ = append(items, from: 0, open: &open, to: &rows, filter: filter, pages: pages)
        return rows
    }

    // Only the last group can cross the append boundary. Return true when an
    // expanded standalone step keeps its cell and gains a group header above it.
    static func append(_ items: [TimelineItem], from offset: Int, open: inout Set<ID>, to rows: inout [Self],
                       filter: TimelineFilter = .init(), pages: TimelinePages = .init()) -> Bool {
        var start = offset
        var joining: Int?
        if offset > 0, offset < items.count, pages.controls[offset] == nil,
           filter.includes(items[offset]), filter.includes(items[offset - 1]),
           items[offset].groups(with: items[offset - 1]) {
            let last = rows.count - 1
            if case .item = rows[last].id, offset > 1, pages.controls[offset - 1] == nil,
               filter.includes(items[offset - 2]), items[offset - 1].groups(with: items[offset - 2]) {
                // The last row belongs to an expanded group.
                joining = rows.lastIndex { $0.range.count > 1 }
            } else {
                joining = last
            }
            if let joining { start = rows[joining].range.lowerBound }
        }
        var insertedHeader = false
        while start <= items.count {
            if offset == 0 || start > offset, let controls = pages.controls[start] {
                for id in controls {
                    if case .work = id, filter.mode == .zen || filter.mode == .hideAll { continue }
                    rows.append(Self(id: id, range: start..<start, expanded: false))
                }
            }
            guard start < items.count else { break }
            let item = items[start]
            guard filter.includes(item) else { start += 1; continue }
            var end = max(start + 1, offset)
            if item.isStep {
                while end < items.count, pages.controls[end] == nil, item.groups(with: items[end]), filter.includes(items[end]) {
                    // An older page can change the first step of an open group.
                    if !open.isEmpty, open.remove(.group(items[end].id)) != nil { open.insert(.group(item.id)) }
                    end += 1
                }
                if end == start + 1, !open.isEmpty {
                    // A single expanded step can gain a group on either side.
                    if open.contains(.item(item.id)) { open.insert(.group(item.id)) }
                    else { open.remove(.group(item.id)) }
                }
            }
            if end - start > 1 {
                let group = ID.group(item.id)
                if let index = joining {
                    let previous = rows[index]
                    if case .item = previous.id {
                        if previous.expanded { open.insert(group) }
                        if open.contains(group) {
                            rows.append(previous)
                            insertedHeader = true
                        }
                    }
                    rows[index] = Self(id: group, range: start..<end, expanded: open.contains(group))
                    joining = nil
                } else {
                    rows.append(Self(id: group, range: start..<end, expanded: open.contains(group)))
                }
                if !open.contains(group) {
                    start = end
                    continue
                }
            }
            for index in max(start, offset)..<end {
                let id = ID.item(items[index].id)
                rows.append(Self(id: id, range: index..<(index + 1), expanded: open.contains(id)))
            }
            start = end
        }
        return insertedHeader
    }

    func body(in items: [TimelineItem]) -> TimelineItem? {
        guard case .item = id else { return nil }
        let item = items[range.lowerBound]
        return item.isStep && !expanded ? nil : item
    }

    func userExpansion(in items: [TimelineItem], metrics: TimelineMetrics, text: TimelineText?) -> Bool? {
        guard let item = body(in: items), item.kind == .user, let text,
              text.size.height >= 2 * foldedHeight(item, metrics) else { return nil }
        return expanded
    }

    private func foldedHeight(_ item: TimelineItem, _ metrics: TimelineMetrics) -> CGFloat {
        item.sender?.folds == true ? 3 * metrics.line : metrics.foldedHeight
    }

    struct Header: Equatable {
        enum Disclosure: String {
            case details = "chevron.forward"
            case collapsed = "chevron.down"
            case expanded = "chevron.up"
        }

        let title: String
        let icon: String
        var disclosure: Disclosure?
        var failed = false
        var active = false
        var enabled = true
        var action = false
        var checkpointTime: Date?
    }

    func header(in items: [TimelineItem], loading: Bool, cwd: String? = nil) -> Header? {
        switch id {
        case .history:
            return Header(title: loading ? String(localized: "Loading earlier messages…") : String(localized: "Load earlier messages"),
                          icon: "arrow.up", enabled: !loading, action: true)
        case .gap:
            return Header(title: loading ? String(localized: "Loading…") : String(localized: "Load missing messages"),
                          icon: "arrow.up.and.down", enabled: !loading, action: true)
        case .work:
            return Header(title: loading ? String(localized: "Loading…") : String(localized: "Load more steps"),
                          icon: "list.bullet", enabled: !loading, action: true)
        case .group:
            let last = items[range.upperBound - 1]
            let title = last.isStreaming ? last.stepTitle(relativeTo: cwd) : String(localized: "\(range.count) steps")
            return Header(title: title, icon: last.isStreaming ? last.stepIcon : "list.bullet",
                          disclosure: expanded ? .expanded : .collapsed, failed: last.failed, active: last.isStreaming)
        case .item:
            let item = items[range.lowerBound]
            switch item.kind {
            case .user: return item.sender?.header()
            case .tool, .reasoning:
                let disclosure: Header.Disclosure
                switch item.raw["type"].string {
                case "subagent": disclosure = .details
                case "command_execution", "dynamic_tool", "file_change", "web_search", "file_search":
                    disclosure = expanded ? .expanded : .details
                default: disclosure = expanded ? .expanded : .collapsed
                }
                return Header(title: item.stepTitle(relativeTo: cwd), icon: item.stepIcon,
                              disclosure: disclosure, failed: item.failed, active: item.isStreaming,
                              checkpointTime: item.raw["type"] == "checkpoint" ? item.createdAt : nil)
            case .plan:
                return Header(title: item.stepTitle, icon: "checklist")
            case .system:
                if let notice = MCPSignInNotice(item) {
                    return Header(title: notice.name, icon: "person.crop.circle", enabled: false)
                }
                if let request = ThreadPrompt.appRequest(item.raw), request.kind == .secret || request.kind == .link {
                    return item.title.map {
                        Header(title: $0, icon: request.kind == .secret ? "lock" : "link",
                               action: request.pending && item.raw["requestFromOtherThread"] != true)
                    }
                }
                return item.title.map { Header(title: $0, icon: "info.circle", failed: item.failed) }
            case .assistant where item.text.isEmpty && item.isStreaming:
                return Header(title: String(localized: "Working"), icon: "ellipsis", active: true)
            default: return nil
            }
        }
    }

    func height(in items: [TimelineItem], metrics: TimelineMetrics, text: TimelineText?) -> CGFloat {
        guard let item = body(in: items) else { return metrics.actionHeight }
        let headerHeight = header(in: items, loading: false) == nil ? 0 : metrics.actionHeight
        // Acknowledging a steer must leave the bubble and the reading position in place.
        let receipt = item.steer == nil ? 0 : metrics.line
        let hasText = !item.text.isEmpty
        guard hasText || !item.attachments.isEmpty else { return max(1, headerHeight + receipt) }
        let padding: CGFloat = item.kind == .user ? 38 + receipt : 20
        let attachments = item.attachments.reduce(CGFloat.zero) { $0 + metrics.attachmentHeight($1) }
        let bodyHeight = hasText ? (text?.size.height ?? estimatedHeight(item, metrics)) : 0
        if let expanded = userExpansion(in: items, metrics: metrics, text: text) {
            return headerHeight + padding + (expanded ? bodyHeight : foldedHeight(item, metrics)) + metrics.actionHeight + attachments
        }
        return headerHeight + padding + bodyHeight + attachments
    }

    private func estimatedHeight(_ item: TimelineItem, _ metrics: TimelineMetrics) -> CGFloat {
        let bytes = item.text.utf8
        let wrapped = 1 + bytes.count / max(1, Int(metrics.width / (metrics.line * 0.38)))
        guard item.kind == .assistant else { return metrics.line * CGFloat(min(12, wrapped)) }
        // A long answer can fill the first screen on its own. Reserving only a few
        // lines flashes the previous prompt before the Markdown worker finishes.
        var lines = min(96, wrapped)
        if lines < 96, bytes.count > 12 {
            var breaks = 0
            for byte in bytes.prefix(4096) where byte == 10 {
                breaks += 1
                if breaks == 192 { break }
            }
            lines = max(lines, breaks / 2)
        }
        return metrics.line * CGFloat(lines)
    }
}
