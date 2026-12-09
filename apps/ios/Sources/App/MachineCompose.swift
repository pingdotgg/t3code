import UIKit

final class MachineCompose: UITableViewController {
    struct Source: Equatable {
        let machine: SavedEnvironment
        let projects: [Project]
        let scratchRoot: String?
        let unavailable: String?
        let drafts: [Row]

        @MainActor static func current(_ workspace: WorkspaceController, includeDrafts: Bool = true) -> Self {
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
            let saved = includeDrafts ? sidebar.drafts : []
            let drafts = SidebarDraft.routes(saved, shell: shell, tags: sidebar.tagVisibility).map { draft, route in
                let name = route.destination(scratchRoot: scratchRoot)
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

        @MainActor init(_ source: Source, among machines: [SavedEnvironment], projectsOnly: Bool = false) {
            machine = source.machine
            let host = MachineInbox.name(machine, among: machines)
            name = projectsOnly && source.unavailable != nil ? host + " · " + String(localized: "Offline") : host
            let active = source.projects.filter { $0.raw["archivedAt"] == .null }
            let projects = active.filter { !$0.isScratch(root: source.scratchRoot) }.sorted { a, b in
                let pinned = a.raw["pinnedAt"] != .null
                if pinned != (b.raw["pinnedAt"] != .null) { return pinned }
                return a.title.localizedStandardCompare(b.title) == .orderedAscending
            }
            rows = projects.map {
                Row(title: $0.title, detail: $0.workspaceRoot, icon: $0.raw["pinnedAt"] != .null ? "pin" : "folder",
                    target: .project($0.id))
            }
            guard !projectsOnly else { return }
            var actions = source.drafts
            if let reason = source.unavailable {
                actions.insert(Row(title: reason, detail: nil, icon: "info.circle", target: nil), at: 0)
            } else {
                if source.scratchRoot != nil {
                    actions.append(Row(title: String(localized: "No project"), detail: nil, icon: "text.bubble", target: .scratch))
                }
                actions.append(Row(title: String(localized: "Add project"), detail: nil, icon: "folder.badge.plus", target: .add))
            }
            rows = actions + rows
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

    private let copying: (source: WorkspaceController, draft: SavedDraft, index: Int)?
    var isCopying: Bool { copying != nil }
    private let activate: (String, @escaping (WorkspaceController) -> Void) -> Void
    private var machines: [WorkspaceController] = []
    private var sources: [Source] = []
    private var sections: [Section] = []
    private var visible: [Section] = []
    private let search = NavigationSearchField()

    init(machines: [WorkspaceController], copying: (source: WorkspaceController, draft: SavedDraft, index: Int)? = nil,
         activate: @escaping (String, @escaping (WorkspaceController) -> Void) -> Void) {
        self.copying = copying
        self.activate = activate
        super.init(style: .plain)
        configure(machines: machines)
    }

    required init?(coder: NSCoder) { fatalError() }

    func configure(machines: [WorkspaceController]) {
        self.machines = machines
        let next = machines.map { Source.current($0, includeDrafts: !isCopying) }
        guard next != sources else { return }
        sources = next
        let hosts = next.map(\.machine)
        sections = next.map { Section($0, among: hosts, projectsOnly: isCopying) }.filter { !$0.rows.isEmpty }
        if isViewLoaded { filter() }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = isCopying ? String(localized: "Choose a project") : String(localized: "New thread")
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "destination")
        search.placeholder = title
        search.addTarget(self, action: #selector(filter), for: .editingChanged)
        search.addTarget(search, action: #selector(UIResponder.resignFirstResponder), for: .editingDidEndOnExit)
        if navigationController?.viewControllers.first === self {
            navigationItem.titleView = search.header { [weak self] in
                self?.navigationController?.presentingViewController?.dismiss(animated: true)
            }
        } else {
            navigationItem.titleView = search
        }
        filter()
    }

    @objc private func filter() {
        let words = (search.text ?? "").split(whereSeparator: \.isWhitespace).map(String.init)
        visible = sections.compactMap { $0.matching(words) }
        var empty = UIContentUnavailableConfiguration.empty()
        let missing = isCopying ? String(localized: "No projects yet") : String(localized: "No active connection")
        empty.text = words.isEmpty ? missing : String(localized: "No matches")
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
        if let copying {
            tableView.deselectRow(at: path, animated: true)
            guard case .project(let projectID) = target, let nav = navigationController, nav.view.isUserInteractionEnabled else { return }
            guard let machine = machines.first(where: { $0.environment.id == id }),
                  let project = machine.draftProject(projectID) else {
                reportFailure(ComposerProblem("This item is no longer available."))
                return
            }
            nav.isModalInPresentation = true
            nav.view.isUserInteractionEnabled = false
            let cell = tableView.cellForRow(at: path)
            let progress = UIActivityIndicatorView(style: .medium)
            progress.startAnimating()
            cell?.accessoryView = progress
            performAction {
                defer {
                    cell?.accessoryView = nil
                    nav.isModalInPresentation = false
                    nav.view.isUserInteractionEnabled = true
                }
                let draft = try await copying.draft.copy(messageAt: copying.index, from: copying.source, to: machine, project: project)
                nav.presentingViewController?.dismiss(animated: true) { [activate = self.activate] in
                    activate(id) { destination in
                        if destination === machine { destination.openDraft(draft) }
                    }
                }
            }
            return
        }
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
              draft.queuedCount == 0, draft.canDiscard(open: workspace.openDraftIDs) else { return nil }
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
