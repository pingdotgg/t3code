import Foundation

struct ReviewSavedViews: Codable, Equatable {
    struct View: Codable, Equatable, Identifiable {
        let id: UUID
        var name: String
        var filters: ReviewListFilters
    }

    private(set) var views: [View] = []
    private var selectedID: UUID?
    private var inboxProject: MachineInbox.ProjectSelection?
    var current = ReviewListFilters() {
        didSet {
            if selectedID == nil { selectedID = views.first { $0.filters == current.trimmed }?.id }
        }
    }

    var selected: View? { views.first { $0.id == selectedID } }
    var modified: Bool { selected.map { $0.filters != current.trimmed } ?? false }

    mutating func apply(_ view: View) {
        selectedID = view.id
        current = view.filters
    }

    mutating func enter(_ project: MachineInbox.ProjectSelection?) {
        // An explicit inbox filter takes priority. Don't carry it into an unfiltered inbox.
        guard project != nil || inboxProject != nil else { return }
        inboxProject = project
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
            guard let index = views.firstIndex(where: { $0.id == selectedID }) else { return }
            views[index].name = name
        } else {
            let view = View(id: UUID(), name: name, filters: current.trimmed)
            views.append(view)
            selectedID = view.id
        }
    }

    mutating func update() {
        guard let index = views.firstIndex(where: { $0.id == selectedID }) else { return }
        views[index].filters = current.trimmed
    }

    mutating func delete() {
        views.removeAll { $0.id == selectedID }
        selectedID = views.first { $0.filters == current.trimmed }?.id
    }

    private static func prefix(_ id: String) -> String { "reviewViews." + Data(id.utf8).base64EncodedString() + "." }

    static func key(environmentID: String, projectID: String, kind: ReviewKind) -> String {
        prefix(environmentID) + kind.rawValue + "." + Data(projectID.utf8).base64EncodedString()
    }

    static func inboxKey(machines: [String], kind: ReviewKind) -> String {
        let ids = machines.sorted().map { Data($0.utf8).base64EncodedString() }
        return "reviewInbox." + ids.joined(separator: ".") + "." + kind.rawValue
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
        let prefix = prefix(environmentID)
        let inboxID = "." + Data(environmentID.utf8).base64EncodedString() + "."
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(prefix) ||
            (key.hasPrefix("reviewInbox.") && key.contains(inboxID)) {
            defaults.removeObject(forKey: key)
        }
    }
}
