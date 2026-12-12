import Foundation

struct MachineInbox: Sendable {
    struct ProjectSelection: Codable, Equatable {
        let machine: String
        let id: String
        var match: SidebarFilter.ProjectMatch?

        func projects(in machines: [String: [Project]]) -> [String: String] {
            var ids = [machine: id]
            guard let match, let selected = machines[machine]?.first(where: { $0.id == id && $0.raw["archivedAt"] == .null }),
                  case .repository(let key) = selected.sidebarGroup(match).group else { return ids }
            for (host, projects) in machines where host != machine {
                ids[host] = projects.first { $0.raw["archivedAt"] == .null && $0.sidebarGroup(match).group == .repository(key) }?.id
            }
            return ids
        }
    }

    struct ID: Hashable, Sendable {
        let machine: String
        let thread: String
    }

    enum Section: Hashable, Sendable {
        case drafts, attention, pinned, working, recent, snoozed, settled, machines, matches

        case project(machine: String, id: String)

        var title: String {
            switch self {
            case .project: ""
            case .drafts: String(localized: "Drafts")
            case .attention: String(localized: "Needs attention")
            case .pinned: String(localized: "Pinned")
            case .working: String(localized: "Working")
            case .recent: String(localized: "Recent")
            case .snoozed: String(localized: "Snoozed")
            case .settled: String(localized: "Settled")
            case .machines: String(localized: "Machines")
            case .matches: String(localized: "Threads")
            }
        }
    }

    struct Entry: Equatable, Sendable {
        let id: ID
        let section: Section
        let label: SidebarList.Label
        let updated: Date
        let cached: Bool
        let pinOrder: String?
        let query: String?
        let messageID: String?
        var search: (query: String, messageID: String?)? { query.map { ($0, messageID) } }
    }

    struct Heading: Equatable, Sendable {
        let title: String
        let machine: String
        let offline: Bool
        let canCreate: Bool
        let pinned: Bool
    }

    struct Draft: Equatable, Sendable {
        let machine: String
        let preview: SidebarDraft
        let label: SidebarList.Label
        let section: Section
    }

    var projects: [(Section, Heading)] = []
    var drafts: [Draft] = []
    var entries: [Entry] = []
    var offlineMachine: String?
    var olderMachine: String?
    var nextWake: Date?

    static func name(_ machine: SavedEnvironment, among machines: [SavedEnvironment]) -> String {
        identity(machine, among: machines).name
    }

    static func identity(_ machine: SavedEnvironment, among machines: [SavedEnvironment]) -> (name: String, suffix: String?) {
        let others = machines.filter { $0.id != machine.id && $0.name == machine.name }
        guard !others.isEmpty else { return (machine.name, nil) }
        // Connect can change its address while a chat stays open.
        if !machine.isCloud, !others.contains(where: { !$0.isCloud && $0.address == machine.address }) {
            if let port = machine.baseURL.port,
               others.contains(where: { !$0.isCloud && $0.baseURL.host() == machine.baseURL.host() }),
               !others.contains(where: { !$0.isCloud && $0.baseURL.port == port }) {
                return (machine.address, ":\(port)")
            }
            return (machine.address, nil)
        }
        return identity(machine.name, id: machine.id, otherIDs: others.map(\.id))
    }

    static func distinctName(_ name: String, id: String, otherIDs: [String]) -> String {
        identity(name, id: id, otherIDs: otherIDs).name
    }

    private static func identity(_ name: String, id: String, otherIDs: [String]) -> (name: String, suffix: String?) {
        guard !otherIDs.isEmpty else { return (name, nil) }
        var count = 4
        while count < id.count && otherIDs.contains(where: { $0.suffix(count) == id.suffix(count) }) {
            count += 1
        }
        let marker = count < id.count ? "…" : ""
        let suffix = String(id.suffix(count))
        return (name + " · " + marker + suffix, suffix)
    }

    @concurrent static func build(machine: SavedEnvironment, shell: ShellSnapshot, tags: SidebarTags,
                                  matches: [ThreadSummary], name: String? = nil, now: Date = Date(),
                                  drafts: [SidebarDraft] = [], scratchRoot: String? = nil,
                                  filter: SidebarFilter = .init(grouping: .project)) async -> Self {
        guard machine.permissions.contains("orchestration:read"), tags.environmentID == machine.id else { return Self() }
        let name = name ?? machine.name
        let writable = machine.permissions.contains("orchestration:operate")
        let list = await SidebarList.build(shell: shell, filter: filter, matches: shell.isCached ? [] : matches,
                                           now: now, tags: tags, drafts: writable ? drafts : [], scratchRoot: scratchRoot,
                                           environmentLabel: name)
        let projects = Dictionary(shell.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var result = Self(offlineMachine: shell.isCached ? machine.id : nil, nextWake: list.nextWake)
        let source = shell.isCached ? name + " · " + String(localized: "Offline") : name
        func scoped(_ label: SidebarList.Label, in section: Section) -> SidebarList.Label {
            if case .project = section { return label }
            let named = label.arranged?.joined().contains { $0.item == .machine && !$0.iconOnly } == true
            let context = named ? (shell.isCached ? String(localized: "Offline") : "") : source
            let detail = [context, label.detail].filter { !$0.isEmpty }.joined(separator: " · ")
            return .init(title: label.title, detail: detail, date: label.date, state: label.state,
                         unread: label.unread, wrapTitle: label.wrapTitle, hasDraft: label.hasDraft, excerpt: label.excerpt,
                         arranged: label.arranged)
        }

        var section = Section.recent
        for row in list.rows {
            if Task.isCancelled { return Self() }
            switch row {
            case .group(.project(let id)):
                guard let project = projects[id] else { section = .recent; continue }
                section = .project(machine: machine.id, id: id)
                let heading = Heading(title: list.groupNames[.project(id)] ?? project.title, machine: name,
                                      offline: shell.isCached, canCreate: writable && list.composeProjects.contains(id),
                                      pinned: project.raw["pinnedAt"] != .null)
                result.projects.append((section, heading))
            case .group(.drafts): section = .drafts
            case .group(.attention): section = .attention
            case .group(.pinned): section = .pinned
            case .group(.working): section = .working
            case .group(.snoozed): section = .snoozed
            case .group(.settled): section = .settled
            case .draft(let id):
                guard let draft = list.drafts[id], let label = list.draftLabels[id] else { continue }
                result.drafts.append(Draft(machine: machine.id, preview: draft, label: scoped(label, in: section), section: section))
            case .thread(let id):
                guard let label = list.labels[id], let thread = list.threads[id] else { continue }
                // Search has no project headings, but urgent results still come first.
                var destination = section
                if !filter.query.isEmpty && !filter.archived {
                    if label.state == .attention { destination = .attention }
                    else if thread.isPinned { destination = .pinned }
                    else if label.state == .working { destination = .working }
                }
                let messageQuery = list.messageQueries[id]
                result.entries.append(Entry(id: ID(machine: machine.id, thread: id), section: destination,
                                            label: scoped(label, in: destination),
                                            updated: thread.archivedAt ?? (destination == .settled ? thread.settledAt : nil)
                                                ?? thread.dates.activityAt ?? thread.dates.createdAt ?? thread.updatedAt ?? .distantPast,
                                            cached: shell.isCached, pinOrder: destination == .pinned ? thread.raw["pinOrderKey"].string : nil,
                                            query: messageQuery, messageID: messageQuery == nil ? nil : thread.searchMessageID))
            case .older where !shell.isCached: result.olderMachine = machine.id
            default: break
            }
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
        var projects: [Section: Heading] = [:]
        var drafts: [String: Draft] = [:]
        var draftIDs: [Section: [String]] = [:]
        var offlineMachines: Set<String> = []
        var olderMachines: [String] = []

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
            var pinned: [Section] = [], projects: [Section] = []
            for inbox in inboxes {
                if let id = inbox.offlineMachine { next.offlineMachines.insert(id) }
                if let id = inbox.olderMachine { next.olderMachines.append(id) }
                for (section, heading) in inbox.projects {
                    next.projects[section] = heading
                    if next.sections[section] == nil { next.sections[section] = [] }
                    if heading.pinned { pinned.append(section) } else { projects.append(section) }
                }
                for draft in inbox.drafts {
                    next.drafts[draft.preview.id] = draft
                    next.draftIDs[draft.section, default: []].append(draft.preview.id)
                    if next.sections[draft.section] == nil { next.sections[draft.section] = [] }
                }
            }
            // A project's first matching thread can be on a later page.
            if !next.olderMachines.isEmpty, next.sections[.settled] == nil { next.sections[.settled] = [] }
            next.order = [.drafts, .attention, .pinned, .working] + pinned + projects + [.recent, .snoozed, .settled]
            let moved = next.sections != sections || next.order != order || next.projects != self.projects ||
                next.drafts != drafts || next.draftIDs != draftIDs || next.olderMachines != olderMachines ||
                next.offlineMachines != offlineMachines
            return (next, moved, changed)
        }
    }
}
