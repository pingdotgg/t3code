import UIKit

final class MachineCompose: UITableViewController, UISearchResultsUpdating {
    struct Source: Equatable {
        let machine: SavedEnvironment
        let projects: [Project]
        let scratchRoot: String?
        let unavailable: String?
        let drafts: [Row]

        @MainActor static func current(_ workspace: WorkspaceController) -> Self {
            let sidebar = workspace.sidebar
            let unavailable: String?
            if !sidebar.canDraft {
                unavailable = String(localized: "Read only")
            } else if !sidebar.canWrite {
                unavailable = sidebar.statusMessage ?? String(localized: "Connecting…")
            } else {
                unavailable = nil
            }
            let shell = sidebar.displayedShell
            let scratchRoot = sidebar.scratchWorkspaceRoot
            let drafts = SidebarDraft.routes(sidebar.drafts, shell: shell, tags: sidebar.tagVisibility).map { draft, route in
                let name: String
                switch route {
                case .project(let project, _):
                    name = project.isScratch(root: scratchRoot) ? String(localized: "No project") : project.title
                case .reply(let thread):
                    name = thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title
                case .local:
                    name = String(localized: "Saved on this device")
                }
                return Row(title: draft.title, detail: draft.label(destination: name).detail, icon: "square.and.pencil",
                           target: .draft(draft.id))
            }
            return Self(machine: workspace.environment, projects: sidebar.canDraft ? shell.projects : [],
                        scratchRoot: scratchRoot, unavailable: unavailable, drafts: drafts)
        }
    }

    enum Target: Equatable {
        case scratch, add, project(String), draft(String)
    }

    struct Row: Equatable {
        let title: String
        let detail: String?
        let icon: String
        let target: Target?
    }

    struct Section {
        let machine: SavedEnvironment
        let name: String
        var rows: [Row]

        @MainActor init(_ source: Source, among machines: [SavedEnvironment]) {
            machine = source.machine
            name = MachineInbox.name(machine, among: machines)
            let active = source.projects.filter { $0.raw["archivedAt"] == .null }
            rows = source.drafts
            if let reason = source.unavailable {
                rows.insert(Row(title: reason, detail: nil, icon: "info.circle", target: nil), at: 0)
            } else {
                if source.scratchRoot != nil {
                    rows.append(Row(title: String(localized: "No project"), detail: nil, icon: "text.bubble", target: .scratch))
                }
                rows.append(Row(title: String(localized: "Add project"), detail: nil, icon: "folder.badge.plus", target: .add))
            }
            let projects = active.filter { !$0.isScratch(root: source.scratchRoot) }.sorted { a, b in
                let pinned = a.raw["pinnedAt"] != .null
                if pinned != (b.raw["pinnedAt"] != .null) { return pinned }
                return a.title.localizedStandardCompare(b.title) == .orderedAscending
            }
            rows += projects.map {
                Row(title: $0.title, detail: $0.workspaceRoot, icon: $0.raw["pinnedAt"] != .null ? "pin" : "folder",
                    target: .project($0.id))
            }
        }

        func matching(_ words: [String]) -> Self? {
            let remaining = words.filter {
                !name.localizedStandardContains($0) && !machine.name.localizedStandardContains($0)
            }
            guard !remaining.isEmpty else { return self }
            var result = self
            result.rows = rows.filter { row in
                remaining.allSatisfy { row.title.localizedStandardContains($0) || row.detail?.localizedStandardContains($0) == true }
            }
            return result.rows.isEmpty ? nil : result
        }
    }

    private let activate: (String, @escaping (WorkspaceController) -> Void) -> Void
    private var machines: [WorkspaceController] = []
    private var sources: [Source] = []
    private var sections: [Section] = []
    private var visible: [Section] = []

    init(machines: [WorkspaceController], activate: @escaping (String, @escaping (WorkspaceController) -> Void) -> Void) {
        self.activate = activate
        super.init(style: .plain)
        configure(machines: machines)
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(machines: [WorkspaceController]) {
        self.machines = machines
        let next = machines.map(Source.current)
        guard next != sources else { return }
        sources = next
        let hosts = next.map(\.machine)
        sections = next.map { Section($0, among: hosts) }
        if let search = navigationItem.searchController { updateSearchResults(for: search) }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "New thread")
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "destination")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.navigationController?.presentingViewController?.dismiss(animated: true)
        })
        let search = UISearchController(searchResultsController: nil)
        search.obscuresBackgroundDuringPresentation = false
        search.searchResultsUpdater = self
        search.searchBar.placeholder = String(localized: "Search")
        navigationItem.searchController = search
        navigationItem.preferredSearchBarPlacement = .stacked
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
        updateSearchResults(for: search)
    }

    func updateSearchResults(for searchController: UISearchController) {
        let words = (searchController.searchBar.text ?? "").split(whereSeparator: \.isWhitespace).map(String.init)
        visible = sections.compactMap { $0.matching(words) }
        var empty = UIContentUnavailableConfiguration.empty()
        empty.text = words.isEmpty ? String(localized: "No active connection") : String(localized: "No matches")
        contentUnavailableConfiguration = visible.isEmpty ? empty : nil
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { visible.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        visible[section].name
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        visible[section].rows.count
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "destination", for: path)
        let row = visible[path.section].rows[path.row]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.color = row.target == nil ? .secondaryLabel : .label
        content.textProperties.numberOfLines = 2
        content.secondaryText = row.detail
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.numberOfLines = 1
        content.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
        content.image = UIImage(systemName: row.icon)
        cell.contentConfiguration = content
        cell.backgroundColor = .black
        cell.selectionStyle = row.target == nil ? .none : .default
        cell.accessibilityTraits = row.target == nil ? .staticText : .button
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        let section = visible[path.section]
        guard let target = section.rows[path.row].target else { return }
        let id = section.machine.id
        navigationController?.presentingViewController?.dismiss(animated: true) { [activate] in
            activate(id) { workspace in
                guard workspace.environment.id == id else { return }
                switch target {
                case .add:
                    guard workspace.sidebar.canWrite else { return }
                    workspace.newProject()
                case .scratch:
                    guard workspace.sidebar.canWrite else { return }
                    workspace.newScratchThread()
                case .project(let id):
                    guard let project = workspace.project(id), project.raw["archivedAt"] == .null,
                          !project.isScratch(root: workspace.sidebar.scratchWorkspaceRoot) else {
                        workspace.reportFailure(WorkspaceError.unavailable)
                        return
                    }
                    workspace.startFreshDraft(project)
                case .draft(let id):
                    workspace.openDraft(id)
                }
            }
        }
    }

    override func tableView(_ tableView: UITableView, canEditRowAt path: IndexPath) -> Bool {
        if case .draft = visible[path.section].rows[path.row].target { return true }
        return false
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        let section = visible[path.section]
        guard case .draft(let id) = section.rows[path.row].target,
              let workspace = machines.first(where: { $0.environment.id == section.machine.id }),
              let draft = SavedDraft.read(id, environmentID: section.machine.id),
              draft.canDiscard(open: workspace.openDraftIDs) else { return nil }
        let discard = UIContextualAction(style: .normal, title: String(localized: "Discard")) { [weak self, weak workspace] _, _, done in
            done(true)
            guard let self, let workspace else { return }
            draft.confirmDiscard(from: self, workspace: workspace)
        }
        discard.image = UIImage(systemName: "trash")
        discard.backgroundColor = .systemRed
        let actions = UISwipeActionsConfiguration(actions: [discard])
        actions.performsFirstActionWithFullSwipe = false
        return actions
    }
}
