import Foundation

struct MachineInbox: Sendable {
    struct ID: Hashable, Sendable {
        let machine: String
        let thread: String
    }

    enum Section: Hashable, Sendable {
        case attention, pinned, working, recent, saved, machines

        case project(machine: String, id: String, title: String)

        var title: String {
            switch self {
            case .project(_, _, let title): title
            case .attention: String(localized: "Needs attention")
            case .pinned: String(localized: "Pinned")
            case .working: String(localized: "Working")
            case .recent: String(localized: "Recent")
            case .saved: String(localized: "Saved previews")
            case .machines: String(localized: "Machines")
            }
        }
    }

    struct Entry: Equatable, Sendable {
        let id: ID
        let section: Section
        let label: SidebarList.Label
        let updated: Date
        let pinOrder: String?
        let query: String?
        let messageID: String?
        var search: (query: String, messageID: String?)? { query.map { ($0, messageID) } }
    }

    var entries: [Entry] = []
    var nextWake: Date?

    static func name(_ machine: SavedEnvironment, among machines: [SavedEnvironment]) -> String {
        let others = machines.filter { $0.id != machine.id && $0.name == machine.name }
        guard !others.isEmpty else { return machine.name }
        // Connect can change its address while a chat stays open.
        if !machine.isCloud, !others.contains(where: { !$0.isCloud && $0.address == machine.address }) {
            return machine.address
        }
        return distinctName(machine.name, id: machine.id, otherIDs: others.map(\.id))
    }

    static func distinctName(_ name: String, id: String, otherIDs: [String]) -> String {
        guard !otherIDs.isEmpty else { return name }
        var count = 4
        while count < id.count && otherIDs.contains(where: { $0.suffix(count) == id.suffix(count) }) {
            count += 1
        }
        let marker = count < id.count ? "…" : ""
        return name + " · " + marker + id.suffix(count)
    }

    @concurrent static func build(machine: SavedEnvironment, shell: ShellSnapshot, tags: SidebarTags,
                                  query: String, matches: [ThreadSummary], name: String? = nil, now: Date = Date()) async -> Self {
        guard machine.permissions.contains("orchestration:read"), tags.environmentID == machine.id,
              tags.hidden != nil else { return Self() }
        var filter = SidebarFilter()
        filter.grouping = .none
        let name = name ?? machine.name
        filter.query = query
        let list = await SidebarList.build(shell: shell, filter: filter, matches: shell.isCached ? [] : matches,
                                           now: now, tags: tags)
        let projects = Dictionary(shell.projects.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        var result = Self(nextWake: list.nextWake)
        for (id, label) in list.labels {
            if Task.isCancelled { return Self() }
            guard let thread = list.threads[id] else { continue }
            let section: Section
            if shell.isCached {
                guard shell.cachedThreadIDs.contains(id) else { continue }
                section = .saved
            } else {
                switch label.state {
                case .attention: section = .attention
                case .settled where query.isEmpty, .snoozed where query.isEmpty: continue
                case _ where thread.isPinned: section = .pinned
                case .working: section = .working
                default:
                    if query.isEmpty, let project = projects[thread.projectId] {
                        section = .project(machine: machine.id, id: thread.projectId, title: project)
                    } else { section = .recent }
                }
            }
            let detail: String
            if case .project = section {
                detail = filter.detail(thread, project: nil, snippet: nil)
            } else {
                detail = [name, label.detail].filter { !$0.isEmpty }.joined(separator: " · ")
            }
            let scoped = SidebarList.Label(title: label.title, detail: detail, date: label.date,
                                           state: label.state, unread: label.unread, wrapTitle: true)
            let messageQuery = list.messageQueries[id]
            result.entries.append(Entry(id: ID(machine: machine.id, thread: id), section: section, label: scoped,
                                        updated: thread.dates.activityAt ?? thread.dates.createdAt ?? thread.updatedAt ?? .distantPast,
                                        pinOrder: section == .pinned ? thread.raw["pinOrderKey"].string : nil,
                                        query: messageQuery, messageID: messageQuery == nil ? nil : thread.searchMessageID))
        }
        return result
    }

    @concurrent static func grouped(_ machines: [Self]) async -> [Section: [Entry]] {
        Dictionary(grouping: machines.flatMap(\.entries), by: \.section).mapValues { entries in
            entries.sorted { lhs, rhs in
                if lhs.pinOrder != rhs.pinOrder {
                    guard let left = lhs.pinOrder else { return false }
                    guard let right = rhs.pinOrder else { return true }
                    return left < right
                }
                if lhs.updated != rhs.updated { return lhs.updated > rhs.updated }
                if lhs.id.machine != rhs.id.machine { return lhs.id.machine < rhs.id.machine }
                return lhs.id.thread < rhs.id.thread
            }
        }
    }

    struct Display: Sendable {
        var sections: [Section: [ID]] = [:]
        var order: [Section] = []
        var entries: [ID: Entry] = [:]

        @concurrent func replacing(with inboxes: [MachineInbox]) async -> (next: Self, moved: Bool, changed: [ID]) {
            let groups = await MachineInbox.grouped(inboxes)
            var next = Self()
            var changed: [ID] = []
            for (section, rows) in groups {
                next.sections[section] = rows.map(\.id)
                for row in rows {
                    if let old = entries[row.id], old.label != row.label { changed.append(row.id) }
                    next.entries[row.id] = row
                }
            }
            let projects = groups.compactMap { section, rows -> Entry? in
                guard case .project = section else { return nil }
                return rows.first
            }.sorted {
                if $0.updated != $1.updated { return $0.updated > $1.updated }
                if $0.id.machine != $1.id.machine { return $0.id.machine < $1.id.machine }
                return $0.id.thread < $1.id.thread
            }
            next.order = [.attention, .pinned, .working] + projects.map(\.section) + [.recent, .saved]
            return (next, next.sections != sections || next.order != order, changed)
        }
    }
}
