import Foundation

struct MachineInbox: Sendable {
    struct ID: Hashable, Sendable {
        let machine: String
        let thread: String
    }

    enum Section: CaseIterable, Sendable {
        case attention, working, recent, saved, machines

        var title: String {
            switch self {
            case .attention: String(localized: "Needs attention")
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
        let query: String?
        let messageID: String?
    }

    var entries: [Entry] = []
    var nextWake: Date?

    static func name(_ machine: SavedEnvironment, among machines: [SavedEnvironment]) -> String {
        machines.contains { $0.id != machine.id && $0.name == machine.name } ? machine.address : machine.name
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
        var result = Self(nextWake: list.nextWake)
        for (id, label) in list.labels {
            if Task.isCancelled { return Self() }
            let section: Section
            if shell.isCached {
                guard shell.cachedThreadIDs.contains(id) else { continue }
                section = .saved
            } else {
                switch label.state {
                case .attention: section = .attention
                case .working: section = .working
                case .settled where query.isEmpty, .snoozed where query.isEmpty: continue
                default: section = .recent
                }
            }
            let detail = [name, label.detail].filter { !$0.isEmpty }.joined(separator: " · ")
            let scoped = SidebarList.Label(title: label.title, detail: detail, date: label.date,
                                           state: label.state, unread: label.unread, wrapTitle: true)
            let messageQuery = list.messageQueries[id]
            let thread = list.threads[id]
            result.entries.append(Entry(id: ID(machine: machine.id, thread: id), section: section, label: scoped,
                                        updated: thread?.dates.activityAt ?? thread?.dates.createdAt ?? thread?.updatedAt ?? .distantPast,
                                        query: messageQuery, messageID: messageQuery == nil ? nil : thread?.searchMessageID))
        }
        return result
    }

    @concurrent static func grouped(_ machines: [Self]) async -> [Section: [Entry]] {
        Dictionary(grouping: machines.flatMap(\.entries), by: \.section).mapValues { entries in
            entries.sorted { lhs, rhs in
                if lhs.updated != rhs.updated { return lhs.updated > rhs.updated }
                if lhs.id.machine != rhs.id.machine { return lhs.id.machine < rhs.id.machine }
                return lhs.id.thread < rhs.id.thread
            }
        }
    }
}
