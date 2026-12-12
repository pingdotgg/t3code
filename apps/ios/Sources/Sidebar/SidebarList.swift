import Foundation

struct SidebarFilter: Codable, Equatable, Sendable {
    enum ProjectMatch: String, Codable { case repository, repositoryPath }
    enum Grouping: String, Codable, CaseIterable {
        case status, project, repository, repositoryPath, none
        var groupsProjects: Bool { self != .status && self != .none }
        var projectMatch: ProjectMatch? {
            switch self {
            case .repository: .repository
            case .repositoryPath: .repositoryPath
            default: nil
            }
        }
    }
    enum Order: String, Codable, CaseIterable { case manual = "updated", activity, created, title }
    enum Scope: String, Codable, CaseIterable { case all, unread, attention, working, pinned, snoozed, settled }
    enum Field: String, Codable, CaseIterable { case project, tags, branch, provider, model, links, preview, time }

    // Search text and the archive screen belong to this visit.
    private enum CodingKeys: CodingKey {
        case projectID, projectMatch, grouping, workingSection, order, scope, fields, wrapTitle, collapsed, scratchID
    }

    var query = ""
    var archived = false
    var projectID: String? {
        didSet { if projectID == nil { projectMatch = nil } }
    }
    var projectMatch: ProjectMatch?
    var grouping: Grouping = .status
    var workingSection: Bool?
    var showsWorkingSection: Bool { workingSection ?? true }
    var order: Order = .manual
    var scope: Scope = .all
    var fields: Set<Field> = [.project, .tags, .branch, .time]
    var wrapTitle = true
    var collapsed: Set<SidebarList.Group> = []
    var scratchID: String?
    // The device layout is shared by all machines. Keep the previous per-machine choices for Reset.
    var rowLayout: ThreadRowLayout?

    static func load(for environmentID: String, defaults: UserDefaults = .standard) -> Self {
        guard let data = defaults.data(forKey: "sidebar/\(environmentID)"),
              let saved = try? JSONDecoder().decode(Self.self, from: data) else { return Self(grouping: .project) }
        return saved
    }

    func save(for environmentID: String, defaults: UserDefaults = .standard) {
        defaults.set(try? JSONEncoder().encode(self), forKey: "sidebar/\(environmentID)")
    }

    func projectIDs(in projects: [Project]) -> Set<String>? {
        guard let projectID else { return nil }
        guard let projectMatch, let selected = projects.first(where: { $0.id == projectID }) else { return [projectID] }
        let group = selected.sidebarGroup(projectMatch).group
        return Set(projects.compactMap { $0.sidebarGroup(projectMatch).group == group ? $0.id : nil })
    }

    func includes(_ thread: ThreadSummary, state: SidebarList.State) -> Bool {
        if archived { return true }
        switch scope {
        case .all: return true
        case .unread: return thread.isUnread
        case .attention: return state == .attention
        case .working: return thread.isRunning
        case .pinned: return thread.isPinned
        case .snoozed: return state == .snoozed
        case .settled: return state == .settled
        }
    }

    func detail(_ thread: ThreadSummary, project: String?, snippet: String?) -> String {
        var parts: [String] = []
        if fields.contains(.project), let project { parts.append(project) }
        if fields.contains(.tags) { parts.append(thread.sidebarTags.map { "#\($0)" }.joined(separator: " ")) }
        if let snippet, !snippet.isEmpty {
            parts.append(String(snippet.prefix(200)))
        } else {
            if fields.contains(.branch), let branch = thread.branch { parts.append(branch) }
            if fields.contains(.provider), let provider = thread.modelSelection?["instanceId"].string { parts.append(provider) }
            if fields.contains(.model), let model = thread.modelSelection?["model"].string { parts.append(model) }
            if fields.contains(.links) {
                let links = (thread.raw["pullRequests"].array ?? []).filter { $0["source"] != "stack-dismissed" }
                let pr = links.first ?? thread.raw["linkedPullRequest"]
                if let number = pr["number"].int { parts.append("#\(number)") }
                if let issue = thread.raw["issues"][0]["displayKey"].string { parts.append(issue) }
            }
            if fields.contains(.preview), let preview = thread.preview { parts.append(String(preview.prefix(200))) }
        }
        return parts.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

extension Project {
    func sidebarGroup(_ match: SidebarFilter.ProjectMatch?) -> (group: SidebarList.Group, name: String) {
        guard let match else { return (.project(id), title) }
        let identity = raw["repositoryIdentity"]
        let origin = identity["origin"]
        guard let key = origin["canonicalKey"].string ?? identity["canonicalKey"].string,
              !key.isEmpty else { return (.project(id), title) }
        let name = origin["displayName"].string ?? origin["canonicalKey"].string ?? identity["displayName"].string ?? key
        if match == .repositoryPath, let root = identity["rootPath"].string,
           let path = relativeProjectPath(from: root) {
            return (.repository("\(key)::\(path)"), "\(name)/\(path)")
        }
        return (.repository(key), name)
    }

    private func relativeProjectPath(from root: String) -> String? {
        // These paths belong to the server. Windows checkouts can use either separator.
        let windows = root.hasPrefix("\\\\") || root.dropFirst().first == ":"
        func components(_ path: String) -> [Substring] {
            let normalized = windows ? path.lowercased().replacingOccurrences(of: "\\", with: "/") : path
            return normalized.split(separator: "/")
        }
        guard !root.isEmpty else { return nil }
        let base = components(root)
        let folder = components(workspaceRoot)
        guard folder.count > base.count, folder.starts(with: base) else { return nil }
        return folder.dropFirst(base.count).joined(separator: "/")
    }
}

extension ThreadSummary {
    var canMarkUnread: Bool { !isUnread && raw["latestRunCompletedAt"] != .null }

    var canSnooze: Bool {
        (!needsAttention || raw["pendingRuntimeRequest"]["kind"] == "user_input") &&
            (raw["pendingGuestMessageCount"].int ?? 0) == 0
    }

    func sidebarState(at now: Date) -> SidebarList.State {
        if activeSnooze(at: now) != nil { return .snoozed }
        if needsAttention { return .attention }
        if isSettled { return .settled }
        if isRunning { return .working }
        if status == "failed" { return .failed }
        if isUnread { return .unread }
        return isPinned ? .pinned : .idle
    }

    private func activeSnooze(at now: Date) -> Date? {
        guard let wake = snoozedUntil, wake > now, canSnooze else { return nil }
        // Snoozing a question hides that question. A later request must be visible.
        if needsAttention {
            guard let asked = raw["pendingRuntimeRequest"]["createdAt"].workspaceDate,
                  let snoozed = raw["snoozedAt"].workspaceDate, asked <= snoozed else { return nil }
        }
        if status == "failed", let failed = dates.completedAt,
           failed > (raw["snoozedAt"].workspaceDate ?? .distantPast) { return nil }
        return wake
    }
}

struct SidebarList: Sendable {
    enum Group: Hashable, Codable, Sendable {
        case drafts, pinned, attention, active, working, snoozed, settled, project(String), repository(String)
    }

    enum Row: Hashable, Sendable {
        case connection(String), searchStatus(String), hideAgain
        case group(Group), draft(String), thread(String), older(loading: Bool)
    }

    enum State: Sendable {
        case idle, unread, pinned, working, attention, failed, snoozed, settled, archived, draft
    }

    struct Label: Equatable, Sendable {
        struct Excerpt: Equatable, Sendable {
            let text: String
            let byUser: Bool
            let highlights: [NSRange]
        }
        let title: String
        var metadata: String
        let date: Date?
        let state: State
        let unread: Bool
        let wrapTitle: Bool
        var hasDraft = false
        var excerpt: Excerpt?
        var arranged: [[ThreadRowLayout.Part]]?
        var machine: String?
        var duplicateName = false

        var detail: String {
            guard let machine else { return metadata }
            return metadata.isEmpty ? machine : machine + " · " + metadata
        }
    }

    private struct Entry {
        let id: String
        let date: Date
        let orderKey: String?
        let title: String

        static func newer(_ a: Self, _ b: Self) -> Bool {
            a.date == b.date ? a.id < b.id : a.date > b.date
        }
    }

    var rows: [Row] = []
    var drafts: [String: SidebarDraft] = [:]
    var draftLabels: [String: Label] = [:]
    var threads: [String: ThreadSummary] = [:]
    var labels: [String: Label] = [:]
    var messageQueries: [String: String] = [:]
    var counts: [Group: Int] = [:]
    var arrangeable: [Group: [String]] = [:]
    var groupNames: [Group: String] = [:]
    var composeProjects: Set<String> = []
    var collapsed: Set<Group> = []
    var nextWake: Date?
    var hasHiddenRows = false

    var showsEmptyState: Bool {
        rows.allSatisfy { row in
            switch row {
            case .connection, .hideAgain: true
            default: false
            }
        }
    }

    func thread(at index: Int) -> ThreadSummary? {
        guard index >= 0 else { return nil }
        var remaining = index
        for row in rows {
            guard case .thread(let id) = row else { continue }
            if remaining == 0 { return threads[id] }
            remaining -= 1
        }
        return nil
    }

    static func build(
        shell: ShellSnapshot, filter: SidebarFilter, matches: [ThreadSummary], now: Date,
        tags: SidebarTags = SidebarTags(environmentID: "", hidden: []),
        drafts: [SidebarDraft] = [], scratchRoot: String? = nil, environmentLabel: String = "", previousRows: [Row] = []
    ) async -> Self {
        var list = Self()
        list.collapsed = filter.collapsed
        var projectNames: [String: String] = [:]
        var projectGroups: [String: Group] = [:]
        var pinnedGroups: Set<Group> = []
        let projectIDs = filter.projectIDs(in: shell.projects)
        let query = ThreadSearchQuery(filter.query)
        let words = query.terms
        let localTerms = words.filter { !query.contains($0, in: environmentLabel) }
        let showProjects = filter.grouping.groupsProjects && words.isEmpty
        let showAll = !filter.archived && filter.scope == .all
        var projectOrder: [Group: Int] = [:]
        var groups: [Group: [Entry]] = [:]
        for project in shell.projects {
            guard projectIDs?.contains(project.id) != false else { continue }
            let scratch = project.isScratch(root: scratchRoot)
            let title = scratch ? String(localized: "No project") : project.title
            projectNames[project.id] = title
            let available = project.raw["archivedAt"] == .null
            guard showProjects else { continue }
            let (group, name) = project.sidebarGroup(filter.grouping.projectMatch)
            list.groupNames[group] = scratch ? title : name
            projectGroups[project.id] = group
            if projectOrder[group] == nil { projectOrder[group] = projectOrder.count }
            if project.raw["pinnedAt"] != .null { pinnedGroups.insert(group) }
            if available && !scratch && !filter.archived {
                list.composeProjects.insert(project.id)
                if showAll { groups[group] = [] }
            }
        }

        let manual = filter.order == .manual && filter.grouping == .status && !filter.archived && words.isEmpty
        let hits = Dictionary(matches.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // A search response can arrive after a live rename or archive. Keep the live row.
        var seen: Set<String> = []
        let all = tags.hidden == nil ? [] : matches.isEmpty ? shell.threads : shell.threads + matches
        let hidden = tags.hiddenIDs(in: all, isCached: shell.isCached)
        list.hasHiddenRows = !hidden.isEmpty
        var draftRows: [Group: [Row]] = [:]
        var replies: [String: SidebarDraft] = [:]
        for (draft, route) in SidebarDraft.routes(drafts, shell: shell, tags: tags, rows: all, hidden: hidden) {
            let group: Group
            let name: String?
            switch route {
            case .reply(let thread):
                replies[thread.id] = draft
                continue
            case .project(let project, _):
                guard showAll, let title = projectNames[project.id] else { continue }
                group = projectGroups[project.id] ?? .active
                name = group == .project(project.id) ? nil : title
            case .local:
                guard showAll, projectIDs == nil else { continue }
                group = .drafts
                name = String(localized: "Saved on this device")
            }
            let label = draft.label(destination: name, wrapTitle: filter.rowLayout?.wrapTitle ?? filter.wrapTitle)
            let fields = [label.title, label.detail, String(localized: "Draft")]
            guard localTerms.allSatisfy({ word in fields.contains { query.contains(word, in: $0) } }) else { continue }
            list.drafts[draft.id] = draft
            list.draftLabels[draft.id] = label
            draftRows[group, default: []].append(.draft(draft.id))
        }
        for var thread in all {
            if Task.isCancelled { return Self() }
            let reply = replies[thread.id]
            guard !shell.isCached || shell.cachedThreadIDs.contains(thread.id) || reply != nil,
                  !hidden.contains(thread.id), seen.insert(thread.id).inserted, (thread.archivedAt != nil) == filter.archived,
                  projectIDs?.contains(thread.projectId) != false else { continue }
            let project = projectNames[thread.projectId] ?? String(localized: "Unknown project")
            let hit = hits[thread.id]
            var excerpt: Label.Excerpt?
            if words.isEmpty {
                if thread.isNestedThread && !thread.needsAttention { continue }
            } else {
                var fields = [thread.title, project, thread.branch ?? ""] + thread.sidebarTags.map { "#\($0)" }
                if let reply { fields += [String(localized: "Draft"), reply.title] }
                let missing = localTerms.filter { word in !fields.contains { query.contains(word, in: $0) } }
                let preview = thread.preview ?? ""
                guard hit != nil || missing.allSatisfy({ query.contains($0, in: preview) }) else { continue }
                let find = hit?.searchSnippet != nil ? query.findText : missing.joined(separator: " ")
                if !missing.isEmpty && (hit?.searchSnippet != nil || preview.localizedStandardContains(find)) {
                    list.messageQueries[thread.id] = find
                    thread.searchMessageID = hit?.searchMessageID
                    if let hit, let snippet = hit.searchSnippet {
                        excerpt = .init(text: snippet, byUser: hit.searchByUser, highlights: query.highlights(in: snippet))
                    }
                }
            }

            let group: Group
            let state: State = filter.archived ? .archived : thread.sidebarState(at: now)
            switch state {
            case .archived: group = .active
            case .snoozed:
                group = .snoozed
                if let wake = thread.snoozedUntil, wake < SidebarSnooze.indefinite {
                    list.nextWake = min(wake, list.nextWake ?? .distantFuture)
                }
            case .attention: group = .attention
            case .settled: group = .settled
            default:
                let working = state == .working && filter.showsWorkingSection
                group = thread.isPinned ? .pinned : working ? .working : .active
            }

            guard filter.includes(thread, state: state) else { continue }
            let created = thread.dates.createdAt
            let activity = thread.dates.activityAt ?? created ?? thread.updatedAt
            let date: Date?
            switch state {
            case .snoozed: date = thread.snoozedUntil
            case .settled: date = thread.settledAt ?? activity
            case .archived: date = thread.archivedAt
            default: date = filter.order == .created ? created ?? activity : activity
            }
            let section: Group = switch words.isEmpty ? filter.grouping : .none {
            case .project where group != .active: group
            case .project, .repository, .repositoryPath: projectGroups[thread.projectId] ?? .project(thread.projectId)
            case .status: group
            case .none: .active
            }
            let snippet = excerpt == nil ? hit?.preview : nil
            let arranged = filter.rowLayout?.content(thread, project: project, machine: environmentLabel)
            var detail = arranged == nil
                ? filter.detail(thread, project: section == .project(thread.projectId) ? nil : project, snippet: snippet)
                : String((snippet ?? "").prefix(200))
            if let reply {
                detail = [reply.queued ? String(localized: "Queued") : String(localized: "Draft"), excerpt == nil ? reply.title : "", detail]
                    .filter { !$0.isEmpty }.joined(separator: " · ")
            }
            if let action = shell.queuedTriage[thread.id] {
                detail = [String(localized: "Queued"), action, detail].filter { !$0.isEmpty }.joined(separator: " · ")
            }
            list.labels[thread.id] = Label(
                title: thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title,
                metadata: detail,
                date: (filter.rowLayout.map { !$0.lines[3].contains(.time) } ?? filter.fields.contains(.time)) ? date.map {
                    $0 >= SidebarSnooze.indefinite ? $0 : Date(timeIntervalSince1970: floor($0.timeIntervalSince1970 / 60) * 60)
                } : nil,
                state: state, unread: thread.isUnread, wrapTitle: filter.rowLayout?.wrapTitle ?? filter.wrapTitle,
                hasDraft: reply != nil, excerpt: excerpt, arranged: arranged
            )
            list.threads[thread.id] = thread
            let key: String?
            if manual && section == .active { key = thread.activeKey }
            else if manual && section == .pinned { key = thread.raw["pinOrderKey"].string }
            else { key = nil }
            let sortDate = filter.order == .created || (manual && section == .pinned) ? created : date
            groups[section, default: []].append(Entry(id: thread.id, date: sortDate ?? .distantPast, orderKey: key, title: thread.title))
        }

        let more = shell.hasOlderSettled && !filter.archived && words.isEmpty &&
            [.all, .settled, .unread].contains(filter.scope)
        for group in groups.keys {
            if filter.order == .title {
                groups[group]?.sort {
                    let comparison = $0.title.localizedStandardCompare($1.title)
                    return comparison == .orderedSame ? $0.id < $1.id : comparison == .orderedAscending
                }
            } else if group == .snoozed && filter.order != .created {
                groups[group]?.sort { Entry.newer($1, $0) }
            } else if manual && (group == .active || group == .pinned) {
                groups[group]?.sort {
                    switch ($0.orderKey, $1.orderKey) {
                    case let (a?, b?): return a == b ? $0.id.localizedCompare($1.id) == .orderedAscending : a < b
                    case (.some, nil): return true
                    case (nil, .some): return false
                    case (nil, nil): return Entry.newer($0, $1)
                    }
                }
                if let entries = groups[group], entries.count > 1 { list.arrangeable[group] = entries.map(\.id) }
            } else {
                groups[group]?.sort(by: Entry.newer)
            }
        }
        var order: [Group] = [.drafts, .attention, .pinned, .active, .working, .snoozed, .settled]
        let sections = Set(groups.keys).union(draftRows.keys)
        if showProjects {
            let sorted = sections.filter { group in
                switch group {
                case .project, .repository: true
                default: false
                }
            }.sorted { lhs, rhs in
                let pinned = pinnedGroups.contains(lhs)
                if pinned != pinnedGroups.contains(rhs) { return pinned }
                if filter.order == .title {
                    let comparison = (list.groupNames[lhs] ?? "").localizedStandardCompare(list.groupNames[rhs] ?? "")
                    if comparison != .orderedSame { return comparison == .orderedAscending }
                } else if filter.order != .manual {
                    let left = groups[lhs]?.first?.date ?? .distantPast
                    let right = groups[rhs]?.first?.date ?? .distantPast
                    if left != right { return left > right }
                }
                // A thread moving into Working must not move its project. Keep the shell's order.
                let left = projectOrder[lhs] ?? .max, right = projectOrder[rhs] ?? .max
                if left != right { return left < right }
                return (groups[lhs]?.first?.id ?? "") < (groups[rhs]?.first?.id ?? "")
            }
            order = [.drafts, .attention, .pinned, .working] + sorted + [.snoozed, .settled]
        }
        for group in order {
            let ids = groups[group] ?? []
            guard sections.contains(group) || (more && group == .settled && filter.grouping == .status) else { continue }
            let singleInbox = group == .active && sections.count == 1 && !more && !filter.collapsed.contains(group)
            if words.isEmpty && (filter.grouping.groupsProjects || (filter.grouping == .status && !filter.archived && !singleInbox)) {
                list.rows.append(.group(group))
                list.counts[group] = ids.count + (draftRows[group]?.count ?? 0)
                if filter.collapsed.contains(group) { continue }
            }
            list.rows.append(contentsOf: draftRows[group] ?? [])
            list.rows.append(contentsOf: ids.map { .thread($0.id) })
        }
        if more && (filter.grouping != .status || !filter.collapsed.contains(.settled)) {
            list.rows.append(.older(loading: false))
        }
        if !words.isEmpty { list.rows = ThreadSearchQuery.keepingOrder(list.rows, after: previousRows) }
        return list
    }

    func changedRows(from old: Self) async -> [Row] {
        rows.filter { row in
            switch row {
            case .draft(let id): return old.draftLabels[id] != draftLabels[id]
            case .thread(let id):
                return old.labels[id] != nil && old.labels[id] != labels[id]
            case .group(let group):
                if old.counts[group] != counts[group] || old.collapsed.contains(group) != collapsed.contains(group) {
                    return true
                }
                if case .project(let id) = group, old.composeProjects.contains(id) != composeProjects.contains(id) { return true }
                return old.groupNames[group] != groupNames[group]
            default: return false
            }
        }
    }
}
