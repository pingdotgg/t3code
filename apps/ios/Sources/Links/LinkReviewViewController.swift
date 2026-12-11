import UIKit

final class LinkReviewViewController: UITableViewController, UISearchResultsUpdating {
    private enum Action: Equatable {
        case open(String), draft(String), change(SavedEnvironment)
    }

    private struct Row: Equatable {
        var title: String
        var detail: String? = nil
        var icon: String? = nil
        var action: Action? = nil
    }

    private let link: ConversationLink
    private let environment: SavedEnvironment
    private let onThread: (String, String?) -> Void
    private let onNew: (Project, String, ChatSelection?) -> Void
    private let onSwitch: (SavedEnvironment) -> Void
    private var projects: [Project]
    private var thread: ThreadSummary?
    private var catalog: ProviderCatalog?
    private var saved: [SavedEnvironment]?
    private var rows: [Row] = []
    private var query = ""

    init(link: ConversationLink, environment: SavedEnvironment, projects: [Project], threads: [ThreadSummary],
         catalog: ProviderCatalog?, onThread: @escaping (String, String?) -> Void,
         onNew: @escaping (Project, String, ChatSelection?) -> Void, onSwitch: @escaping (SavedEnvironment) -> Void) {
        self.link = link
        self.environment = environment
        self.projects = projects
        self.thread = link.linkedThread(in: threads)
        self.catalog = catalog
        self.onThread = onThread
        self.onNew = onNew
        self.onSwitch = onSwitch
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = link.text == nil ? String(localized: "Open link") : String(localized: "Review prompt")
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        render()
        Task { [weak self] in
            do {
                let saved = try await EnvironmentAuth.shared.saved()
                self?.saved = saved
                self?.render()
            } catch {
                self?.saved = []
                self?.render()
                self?.reportFailure(error)
            }
        }
    }

    func update(projects: [Project], threads: [ThreadSummary], catalog: ProviderCatalog?) {
        let current = link.linkedThread(in: threads)
        guard self.projects != projects || self.catalog != catalog || thread?.id != current?.id || thread?.title != current?.title else { return }
        self.projects = projects
        self.catalog = catalog
        thread = current
        if isViewLoaded { render() }
    }

    private var canWrite: Bool { environment.permissions.contains("orchestration:operate") }

    private func render() {
        var next: [Row] = []
        if link.removedHiddenCharacters {
            next.append(Row(title: String(localized: "Hidden characters were removed. Check the text carefully."), icon: "exclamationmark.triangle"))
        }
        if let text = link.text { next.append(Row(title: text)) }
        if let target = link.environmentID, target != environment.id {
            if let other = saved?.first(where: { $0.id == target }) {
                next.append(Row(title: String(localized: "Switch to \(other.name)"), detail: other.address,
                                icon: "arrow.left.arrow.right", action: .change(other)))
            } else if saved != nil {
                next.append(Row(title: String(localized: "Connect to this environment first, then open the link again."), detail: target))
            } else {
                next.append(Row(title: String(localized: "Loading environments…")))
            }
        } else {
            next.append(contentsOf: destinations())
            if link.environmentID == nil {
                for other in saved ?? [] where other.id != environment.id {
                    next.append(Row(title: String(localized: "Switch to \(other.name)"), detail: other.address,
                                    icon: "arrow.left.arrow.right", action: .change(other)))
                }
            }
        }
        guard next != rows else { return }
        rows = next
        tableView.reloadData()
    }

    private func destinations() -> [Row] {
        var result: [Row] = []
        if let id = thread?.id ?? link.threadID {
            let label = canWrite && link.text != nil ? String(localized: "Add to draft") : String(localized: "Open thread")
            result.append(Row(title: label, detail: environment.name + " · " + (thread?.title ?? id),
                              icon: "bubble.left", action: .open(id)))
        }
        if !canWrite {
            if link.text != nil || result.isEmpty {
                result.append(Row(title: String(localized: "This connection is read-only.")))
            }
            return result
        }
        guard link.threadID == nil else { return result }
        if let url = link.pullRequestURL {
            result.append(Row(title: url, detail: String(localized: "A new draft includes this URL. Check the branch before sending.")))
        }
        let visible = projects.filter { $0.raw["archivedAt"] == .null }
        if visible.count > 8, navigationItem.searchController == nil {
            let search = UISearchController(searchResultsController: nil)
            search.obscuresBackgroundDuringPresentation = false
            search.searchResultsUpdater = self
            search.searchBar.placeholder = String(localized: "Search projects")
            navigationItem.searchController = search
            definesPresentationContext = true
        }
        let matching = visible.filter(link.matches)
        if let repo = link.repository, matching.isEmpty {
            result.append(Row(title: String(localized: "No matching project for \(repo) on \(environment.name).")))
        }
        let sorted = matching + visible.filter { !link.matches($0) }
        let filtered = sorted.filter { query.isEmpty || $0.title.localizedStandardContains(query) || $0.workspaceRoot.localizedStandardContains(query) }
        if filtered.isEmpty {
            result.append(Row(title: String(localized: "No projects found on \(environment.name).")))
        } else {
            result.append(Row(title: String(localized: "New draft on \(environment.name)")))
        }
        for project in filtered {
            let model = link.provider == nil ? nil : link.requestedSelection(in: catalog?.forProject(project)).label
            let detail = [project.workspaceRoot, model].compactMap { $0 }.joined(separator: "\n")
            result.append(Row(title: project.title, detail: detail, icon: link.matches(project) ? "folder.fill" : "folder",
                              action: .draft(project.id)))
        }
        return result
    }

    func updateSearchResults(for searchController: UISearchController) {
        query = searchController.searchBar.text ?? ""
        render()
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let row = rows[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "route") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "route")
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.numberOfLines = 0
        content.secondaryText = row.detail
        content.secondaryTextProperties.numberOfLines = 0
        content.secondaryTextProperties.color = .secondaryLabel
        content.image = row.icon.flatMap { UIImage(systemName: $0) }
        content.imageProperties.tintColor = row.action == nil ? .systemOrange : .secondaryLabel
        cell.contentConfiguration = content
        cell.backgroundColor = .appBackground
        cell.accessoryType = row.action == nil ? .none : .disclosureIndicator
        cell.accessibilityTraits = row.action == nil ? .staticText : .button
        cell.selectionStyle = row.action == nil ? .none : .default
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard let action = rows[indexPath.row].action else { return }
        let apply: () -> Void
        switch action {
        case let .open(id):
            let text = canWrite ? link.text : nil
            apply = { [onThread] in onThread(id, text) }
        case let .draft(id):
            guard let project = projects.first(where: { $0.id == id }) else { return }
            let choice = link.requestedSelection(in: catalog?.forProject(project)).choice
            apply = { [onNew, link] in onNew(project, link.newDraft, choice) }
        case let .change(other):
            apply = { [onSwitch] in onSwitch(other) }
        }
        navigationController?.presentingViewController?.dismiss(animated: true, completion: apply)
    }
}
