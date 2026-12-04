import UIKit

final class SidebarProjects: UITableViewController, UISearchResultsUpdating {
    enum Mode { case filter, compose, settings, review }

    var onPick: ((Project?) -> Void)?
    var onScratch: (() -> Void)?
    var onResumeDraft: ((Project, String?) -> Void)?
    var openDraftIDs: () -> Set<String>? = { nil }
    private enum Action { case all, scratch, add }
    private let mode: Mode
    private let actions: [Action]
    private let projects: [Project]
    private var drafts: [ProjectDraft]
    private let selectedID: String?
    private var visible: [Project]
    private var visibleDrafts: [ProjectDraft]

    init(projects: [Project], mode: Mode, selectedID: String?, offersScratch: Bool = false, drafts: [ProjectDraft] = []) {
        self.mode = mode
        self.selectedID = selectedID
        self.drafts = drafts
        visibleDrafts = drafts
        actions = switch mode {
        case .filter: [.all]
        case .compose: offersScratch ? [.scratch, .add] : [.add]
        case .settings, .review: []
        }
        self.projects = projects.sorted { lhs, rhs in
            func order(_ project: Project) -> Int {
                if mode == .compose, project.id == selectedID { return -1 }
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
        view.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        title = switch mode {
        case .compose: String(localized: "New thread")
        case .filter: String(localized: "Filter by project")
        case .settings: String(localized: "Project settings")
        case .review: String(localized: "Choose a project")
        }
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.navigationController?.presentingViewController?.dismiss(animated: true)
        })
        guard !projects.isEmpty || !drafts.isEmpty else { return }
        let search = UISearchController(searchResultsController: nil)
        search.obscuresBackgroundDuringPresentation = false
        search.searchResultsUpdater = self
        search.searchBar.placeholder = drafts.isEmpty ? String(localized: "Search projects") : String(localized: "Search")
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
        visibleDrafts = query.isEmpty ? drafts : drafts.filter {
            $0.title.localizedStandardContains(query) || $0.detail.localizedStandardContains(query)
        }
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 3 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        switch section {
        case 0: actions.count
        case 1: visibleDrafts.count
        default: visible.count
        }
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        guard !visibleDrafts.isEmpty else { return nil }
        if section == 1 { return String(localized: "Drafts") }
        if section == 2, !visible.isEmpty { return String(localized: "New thread") }
        return nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "project") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "project")
        var content = UIListContentConfiguration.subtitleCell()
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
        content.secondaryTextProperties.numberOfLines = 1
        cell.accessoryType = .none
        switch indexPath.section {
        case 0:
            switch actions[indexPath.row] {
            case .all:
                content.text = String(localized: "All projects")
                content.image = UIImage(systemName: "folder")
                if selectedID == nil { cell.accessoryType = .checkmark }
            case .scratch:
                content.text = String(localized: "No project")
                content.image = UIImage(systemName: "text.bubble")
            case .add:
                content.text = String(localized: "Add project")
                content.image = UIImage(systemName: "folder.badge.plus")
            }
        case 1:
            let draft = visibleDrafts[indexPath.row]
            content.text = draft.title
            content.textProperties.numberOfLines = 1
            content.secondaryText = draft.detail
            content.image = UIImage(systemName: "square.and.pencil")
        default:
            let project = visible[indexPath.row]
            content.text = project.title
            content.secondaryText = project.workspaceRoot
            let symbol = project.raw["pinnedAt"] != .null ? "pin" : "folder"
            content.image = UIImage(systemName: project.raw["archivedAt"] != .null ? "archivebox" : symbol)
            cell.accessoryType = mode == .filter && selectedID == project.id ? .checkmark : .none
        }
        cell.contentConfiguration = content
        cell.backgroundColor = .black
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let presenter = navigationController?.presentingViewController
        switch indexPath.section {
        case 0 where actions[indexPath.row] == .scratch:
            presenter?.dismiss(animated: true, completion: onScratch)
        case 1:
            let draft = visibleDrafts[indexPath.row]
            presenter?.dismiss(animated: true) { [onResumeDraft] in onResumeDraft?(draft.project, draft.key) }
        default:
            let project = indexPath.section == 0 ? nil : visible[indexPath.row]
            presenter?.dismiss(animated: true) { [onPick] in onPick?(project) }
        }
    }

    override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
        guard indexPath.section == 1, let open = openDraftIDs() else { return false }
        return visibleDrafts[indexPath.row].canDiscard(open: open)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard self.tableView(tableView, canEditRowAt: indexPath) else { return nil }
        let draft = visibleDrafts[indexPath.row]
        let discard = UIContextualAction(style: .normal, title: String(localized: "Discard")) { [weak self] _, _, done in
            done(true)
            self?.confirmDiscard(draft)
        }
        discard.image = UIImage(systemName: "trash")
        discard.backgroundColor = .systemRed
        let actions = UISwipeActionsConfiguration(actions: [discard])
        actions.performsFirstActionWithFullSwipe = false
        return actions
    }

    private func confirmDiscard(_ draft: ProjectDraft) {
        let alert = UIAlertController(title: String(localized: "Discard draft?"),
                                      message: draft.title + "\n" + draft.detail, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
            guard let self else { return }
            guard let open = openDraftIDs(), draft.discard(open: open) else {
                reportFailure(ComposerProblem("Couldn’t discard this draft."))
                return
            }
            drafts.removeAll { $0.id == draft.id }
            visibleDrafts.removeAll { $0.id == draft.id }
            tableView.reloadData()
        })
        frontController.present(alert, animated: true)
    }
}
