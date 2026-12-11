import UIKit

final class SidebarProjects: UITableViewController, UISearchResultsUpdating {
    enum Mode: Equatable { case filter, settings, review, move(includeScratch: Bool, machine: String) }

    static func filterAction(machine: String, projects: [Project], selectedID: String?,
                             present: @escaping (UINavigationController) -> Void,
                             pick: @escaping (Project?) -> Void) -> UIAction {
        let project = projects.count == 1 ? projects[0] : projects.first { $0.id == selectedID }
        return UIAction(title: machine, subtitle: project?.title, state: selectedID == nil ? .off : .on) { _ in
            if projects.count == 1 { pick(projects[0]); return }
            let picker = SidebarProjects(projects: projects, mode: .filter, selectedID: selectedID)
            picker.onPick = pick
            present(UINavigationController(rootViewController: picker))
        }
    }

    var onPick: ((Project?) -> Void)?
    private let mode: Mode
    private let projects: [Project]
    private let selectedID: String?
    private var visible: [Project]

    init(projects: [Project], mode: Mode, selectedID: String?) {
        self.mode = mode
        self.selectedID = selectedID
        self.projects = projects.sorted { lhs, rhs in
            func order(_ project: Project) -> Int {
                if project.raw["archivedAt"] != .null { return 2 }
                return project.raw["pinnedAt"] != .null ? 0 : 1
            }
            if order(lhs) != order(rhs) { return order(lhs) < order(rhs) }
            return lhs.title.localizedStandardCompare(rhs.title) == .orderedAscending
        }
        visible = self.projects
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .onDrag
        switch mode {
        case .filter: title = String(localized: "Filter by project")
        case .settings: title = String(localized: "Project settings")
        case .review: title = String(localized: "Choose a project")
        case .move(_, let machine):
            navigationItem.setTitle(String(localized: "Choose a project"), machine: visibleApprovalText(machine))
        }
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.navigationController?.presentingViewController?.dismiss(animated: true)
        })
        guard !projects.isEmpty else { return }
        let search = UISearchController(searchResultsController: nil)
        search.obscuresBackgroundDuringPresentation = false
        search.searchResultsUpdater = self
        search.searchBar.placeholder = String(localized: "Search projects")
        navigationItem.searchController = search
        navigationItem.preferredSearchBarPlacement = .stacked
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
    }

    func updateSearchResults(for searchController: UISearchController) {
        let query = searchController.searchBar.text ?? ""
        visible = query.isEmpty ? projects : projects.filter {
            $0.title.localizedStandardContains(query) || $0.workspaceRoot.localizedStandardContains(query)
        }
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        guard section == 0 else { return visible.count }
        if case .move(let scratch, _) = mode { return scratch ? 1 : 0 }
        return mode == .filter ? 1 : 0
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "project") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "project")
        var content = UIListContentConfiguration.subtitleCell()
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
        content.secondaryTextProperties.numberOfLines = 1
        cell.accessoryType = .none
        if indexPath.section == 0 {
            content.text = mode == .filter ? String(localized: "All projects") : String(localized: "No project")
            content.image = UIImage(systemName: "folder")
            if mode == .filter, selectedID == nil { cell.accessoryType = .checkmark }
        } else {
            let project = visible[indexPath.row]
            content.text = project.title
            content.secondaryText = project.workspaceRoot
            let symbol = project.raw["pinnedAt"] != .null ? "pin" : "folder"
            content.image = UIImage(systemName: project.raw["archivedAt"] != .null ? "archivebox" : symbol)
            cell.accessoryType = mode == .filter && selectedID == project.id ? .checkmark : .none
        }
        cell.contentConfiguration = content
        cell.backgroundColor = .appBackground
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard let presenter = navigationController?.presentingViewController else { return }
        let project = indexPath.section == 0 ? nil : visible[indexPath.row]
        let pick = onPick
        onPick = nil
        if mode == .filter {
            // Refresh the list behind the sheet as it slides away.
            presenter.dismiss(animated: true)
            pick?(project)
        } else {
            presenter.dismiss(animated: true) { pick?(project) }
        }
    }
}
