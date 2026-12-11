import Foundation

struct ThreadRowLayout: Codable, Equatable, Sendable {
    enum Item: String, Codable, CaseIterable {
        case title, projectIcon, project, machine, branch, tags, pullRequest, issues, provider, model, agents, preview, time, spacer
    }

    static let didChange = Notification.Name("ThreadRowLayout.didChange")
    private static let key = "threadRowLayout"
    @MainActor private(set) static var current = load(from: .standard)

    var lines: [[Item]]
    var wrapTitle: Bool
    var compactMachine = false
    var compactBranch = false
    var keepHeight = false

    init(filter: SidebarFilter = .init()) {
        wrapTitle = filter.wrapTitle
        var top: [Item] = [.title]
        if filter.fields.contains(.time) { top += [.spacer, .time] }
        var middle: [Item] = []
        if filter.fields.contains(.project) { middle.append(.project) }
        if filter.fields.contains(.tags) { middle.append(.tags) }
        if filter.fields.contains(.branch) { middle.append(.branch) }
        if filter.fields.contains(.provider) { middle.append(.provider) }
        if filter.fields.contains(.model) { middle.append(.model) }
        if filter.fields.contains(.links) { middle += [.pullRequest, .issues] }
        let bottom: [Item] = filter.fields.contains(.preview) ? [.preview] : []
        let used = Set(top + middle + bottom)
        lines = [top, middle, bottom, Item.allCases.filter { $0 != .spacer && !used.contains($0) }]
    }

    static func load(from defaults: UserDefaults) -> Self? {
        guard let data = defaults.data(forKey: key), var layout = try? JSONDecoder().decode(Self.self, from: data),
              layout.lines.count == 4, !layout.lines[3].contains(.title) else { return nil }
        let items = layout.lines.joined().filter { $0 != .spacer }
        let used = Set(items)
        guard used.count == items.count, used.contains(.title) else { return nil }
        layout.lines[3] += Item.allCases.filter { $0 != .spacer && !used.contains($0) }
        return layout
    }

    @MainActor static func save(_ value: Self?) {
        guard value != current else { return }
        UserDefaults.standard.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: key)
        current = value
        NotificationCenter.default.post(name: didChange, object: nil)
    }

    mutating func move(from line: Int, at index: Int, to target: Int, at position: Int) {
        let item = lines[line][index]
        guard target != 3 || item != .title else { return }
        lines[line].remove(at: index)
        if target != 3 || item != .spacer {
            lines[target].insert(item, at: min(position, lines[target].count))
        }
    }

    struct Part: Equatable, Sendable {
        let item: Item
        let text: String
        var symbol: String?
        var iconOnly = false
        var reserveTwoLines = false
    }

    // Resolve fields off the main thread. Only visible cells need fonts, icons and date formatting.
    func content(_ thread: ThreadSummary, project: String, machine: String) -> [[Part]] {
        func part(_ item: Item) -> Part? {
            switch item {
            case .title: return Part(item: item, text: "", reserveTwoLines: wrapTitle && keepHeight)
            case .time, .spacer: return Part(item: item, text: "")
            case .project: return Part(item: item, text: project)
            case .projectIcon: return Part(item: item, text: project, symbol: "t3-folder", iconOnly: true)
            case .machine: return Part(item: item, text: machine, symbol: "t3-monitor", iconOnly: compactMachine)
            case .branch:
                guard let branch = thread.branch, !branch.isEmpty else { return nil }
                return Part(item: item, text: branch, symbol: thread.worktreePath == nil ? "t3-git-branch" : "arrow.triangle.branch",
                            iconOnly: compactBranch)
            case .tags:
                let tags = thread.sidebarTags
                return tags.isEmpty ? nil : Part(item: item, text: tags.map { "#\($0)" }.joined(separator: " "))
            case .pullRequest:
                let links = thread.raw["pullRequests"].array
                let pull = links?.first { $0["source"] != "stack-dismissed" } ?? thread.raw["linkedPullRequest"]
                return pull["number"].int.map { Part(item: item, text: "#\($0)", symbol: "t3-git-pull-request") }
            case .issues:
                let keys = thread.raw["issues"].array?.compactMap { $0["displayKey"].string } ?? []
                return keys.isEmpty ? nil : Part(item: item, text: keys.joined(separator: " "), symbol: "t3-circle-dot")
            case .provider: return thread.modelSelection?["instanceId"].string.map { Part(item: item, text: $0) }
            case .model: return thread.modelSelection?["model"].string.map { Part(item: item, text: $0) }
            case .agents:
                guard let count = thread.raw["runningSubagentCount"].int, count > 0 else { return nil }
                return Part(item: item, text: count.formatted(), symbol: "person.2")
            case .preview:
                guard let preview = thread.preview, !preview.isEmpty else { return nil }
                return Part(item: item, text: String(preview.prefix(200)))
            }
        }
        return lines.prefix(3).compactMap { line in
            guard !line.isEmpty else { return nil }
            var fields: [Part] = []
            for item in line where item != .spacer || fields.last?.item != .spacer {
                if let field = part(item) { fields.append(field) }
            }
            guard !fields.allSatisfy({ $0.item == .spacer }) else { return keepHeight ? [] : nil }
            if !line.contains(.spacer) { fields.append(Part(item: .spacer, text: "")) }
            return fields
        }
    }
}
