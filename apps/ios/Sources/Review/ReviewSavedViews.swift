import Foundation

private extension ReviewScope {
    var machineID: String {
        switch self {
        case .machine(let id): id
        case .project(let project): project.machine
        }
    }
}

struct ReviewSavedViews: Codable, Equatable {
    struct View: Codable, Equatable, Identifiable {
        let id: UUID
        var name: String
        var filters: ReviewListFilters
        fileprivate var machines: Set<String>?
    }

    private enum CodingKeys: String, CodingKey {
        case records = "views", selectedID, inboxProject, current, inboxMachines
    }

    private var records: [View] = []
    private var inboxMachines: Set<String>?
    private var selectedID: UUID?
    private var inboxProject: MachineInbox.ProjectSelection?

    var views: [View] {
        guard let inboxMachines else { return records }
        return records.filter { view in
            if let id = view.filters.scope?.machineID { return inboxMachines.contains(id) }
            return !inboxMachines.isDisjoint(with: view.machines ?? [])
        }
    }

    var current = ReviewListFilters() {
        didSet {
            if selectedID == nil { selectedID = views.first { $0.filters == current.trimmed }?.id }
        }
    }

    var selected: View? {
        guard let selectedID else { return nil }
        return views.first { $0.id == selectedID }
    }
    var modified: Bool { selected.map { $0.filters != current.trimmed } ?? false }

    mutating func apply(_ view: View) {
        selectedID = view.id
        current = view.filters
    }

    mutating func enter(_ project: MachineInbox.ProjectSelection?) {
        // An explicit inbox filter takes priority. Don't carry it into an unfiltered inbox.
        guard project != nil || inboxProject != nil else { return }
        let previous = inboxProject
        inboxProject = project
        if project == nil && current.scope != previous.map(ReviewScope.project) { return }
        let scope = project.map(ReviewScope.project)
        guard current.scope != scope else { return }
        selectedID = nil
        current = ReviewListFilters(scope: scope)
    }

    func nameError(_ input: String, renaming: Bool) -> String? {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return String(localized: "Enter a name for this view.") }
        if name.utf16.count > 80 { return String(localized: "Use 80 characters or fewer.") }
        if views.contains(where: { (!renaming || $0.id != selectedID) && $0.name.lowercased() == name.lowercased() }) {
            return String(localized: "A view with this name already exists.")
        }
        return nil
    }

    mutating func save(_ input: String, renaming: Bool = false) {
        guard nameError(input, renaming: renaming) == nil else { return }
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if renaming {
            guard let index = records.firstIndex(where: { $0.id == selectedID }) else { return }
            records[index].name = name
        } else {
            let view = View(id: UUID(), name: name, filters: current.trimmed,
                            machines: current.scope == nil ? inboxMachines : nil)
            records.append(view)
            selectedID = view.id
        }
    }

    mutating func update() {
        guard let index = records.firstIndex(where: { $0.id == selectedID }) else { return }
        records[index].filters = current.trimmed
        records[index].machines = current.scope == nil ? inboxMachines : nil
    }

    mutating func delete() {
        records.removeAll { $0.id == selectedID }
        selectedID = views.first { $0.filters == current.trimmed }?.id
    }

    private static func prefix(_ id: String) -> String { "reviewViews." + Data(id.utf8).base64EncodedString() + "." }

    static func key(environmentID: String, projectID: String, kind: ReviewKind) -> String {
        prefix(environmentID) + kind.rawValue + "." + Data(projectID.utf8).base64EncodedString()
    }

    static func inboxKey(kind: ReviewKind) -> String { "reviewInbox." + kind.rawValue }

    static func inbox(kind: ReviewKind, machines: Set<String>, paired: Set<String>,
                      defaults: UserDefaults = .standard) -> Self {
        let key = inboxKey(kind: kind)
        var saved = load(key, defaults: defaults)
        if saved.inboxMachines == nil {
            saved = migrateInbox(kind: kind, machines: machines, paired: paired, defaults: defaults)
        }
        let previous = saved.inboxMachines ?? []
        saved.inboxMachines = machines
        saved.records.removeAll { view in
            if let id = view.filters.scope?.machineID { return !paired.contains(id) }
            return view.machines?.isSubset(of: paired) != true
        }
        if saved.selected == nil { saved.selectedID = nil }
        if let id = saved.current.scope?.machineID {
            if !paired.contains(id) {
                saved.current = .init()
                saved.inboxProject = nil
                saved.selectedID = nil
            } else if !machines.contains(id) {
                // Retain the unavailable destination even when the inbox dropped its project filter.
                saved.inboxProject = nil
                if machines.isDisjoint(with: previous) { saved.current = .init(scope: saved.current.scope) }
            }
        } else if !machines.isSubset(of: previous) || !previous.isSubset(of: paired) {
            // Applying a saved all-machines search to a new host requires a tap.
            saved.current = .init()
            saved.selectedID = nil
        }
        return saved
    }

    private static func migrateInbox(kind: ReviewKind, machines: Set<String>, paired: Set<String>,
                                     defaults: UserDefaults) -> Self {
        let key = inboxKey(kind: kind)
        let suffix = "." + kind.rawValue
        let keys = defaults.dictionaryRepresentation().keys.filter {
            $0.hasPrefix("reviewInbox.") && $0.hasSuffix(suffix) && $0 != key
        }
        var migrated: [(key: String, saved: Self)] = []
        for legacy in keys.sorted() {
            let parts = legacy.split(separator: ".").dropFirst().dropLast()
            let ids = Set(parts.compactMap { Data(base64Encoded: String($0)).flatMap { String(data: $0, encoding: .utf8) } })
            guard ids.count == parts.count, !ids.isEmpty, ids.isSubset(of: paired),
                  let data = defaults.data(forKey: legacy),
                  var old = try? JSONDecoder().decode(Self.self, from: data) else { continue }
            old.inboxMachines = ids
            for index in old.records.indices where old.records[index].filters.scope == nil {
                old.records[index].machines = ids
            }
            migrated.append((legacy, old))
        }
        // Restore a unique previous selection. Never guess between different old inboxes.
        let previous = migrated.first { $0.saved.inboxMachines == machines } ??
            (migrated.count == 1 ? migrated.first : nil)
        var saved = previous?.saved ?? Self()
        if previous == nil { saved.inboxMachines = machines }
        saved.records = migrated.flatMap { $0.saved.records }
        saved.persist(key, defaults: defaults)
        if load(key, defaults: defaults) == saved {
            for legacy in migrated { defaults.removeObject(forKey: legacy.key) }
        }
        return saved
    }

    static func load(_ key: String, defaults: UserDefaults = .standard) -> Self {
        guard let data = defaults.data(forKey: key), let saved = try? JSONDecoder().decode(Self.self, from: data)
        else { return Self() }
        return saved
    }

    func persist(_ key: String, defaults: UserDefaults = .standard) {
        if let data = try? JSONEncoder().encode(self) { defaults.set(data, forKey: key) }
    }

    static func remove(environmentID: String, defaults: UserDefaults = .standard) {
        for kind in [ReviewKind.pullRequest, .issue] {
            let key = inboxKey(kind: kind)
            guard defaults.data(forKey: key) != nil else { continue }
            var saved = load(key, defaults: defaults)
            let searched = saved.inboxMachines?.contains(environmentID) == true ||
                saved.selected?.machines?.contains(environmentID) == true
            saved.records.removeAll {
                $0.filters.scope?.machineID == environmentID || $0.machines?.contains(environmentID) == true
            }
            if saved.inboxProject?.machine == environmentID { saved.inboxProject = nil }
            if saved.current.scope?.machineID == environmentID || (saved.current.scope == nil && searched) {
                saved.current = .init()
                saved.selectedID = nil
            }
            saved.inboxMachines?.remove(environmentID)
            if saved.selected == nil { saved.selectedID = nil }
            if saved.records.isEmpty && saved.inboxMachines?.isEmpty != false {
                defaults.removeObject(forKey: key)
            } else {
                saved.persist(key, defaults: defaults)
            }
        }
        let prefix = prefix(environmentID)
        let inboxID = "." + Data(environmentID.utf8).base64EncodedString() + "."
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) ||
            (key.hasPrefix("reviewInbox.") && key.contains(inboxID)) {
            defaults.removeObject(forKey: key)
        }
    }
}
