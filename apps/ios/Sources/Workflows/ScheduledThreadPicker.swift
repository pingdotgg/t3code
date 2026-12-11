import UIKit

final class ScheduledThreadPicker: UITableViewController, UISearchResultsUpdating {
    private let workspace: WorkspaceData
    private let projectID: String
    private let selected: String?
    private let choose: (ThreadSummary?) -> Void
    private let search = UISearchController(searchResultsController: nil)
    private var shell: Task<Void, Never>?
    private var lookup: Task<Void, Never>?
    private var all: [ThreadSummary] = []
    private var matches: [ThreadSummary] = []
    private var visible: [ThreadSummary] = []
    private var hasOlder = false
    private var loadingOlder = false
    private var error: String?

    init(workspace: WorkspaceData, projectID: String, selected: String?, choose: @escaping (ThreadSummary?) -> Void) {
        self.workspace = workspace
        self.projectID = projectID
        self.selected = selected
        self.choose = choose
        super.init(style: .insetGrouped)
        title = String(localized: "Destination")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { shell?.cancel(); lookup?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "thread")
        search.obscuresBackgroundDuringPresentation = false
        search.searchBar.placeholder = String(localized: "Find a thread")
        search.searchResultsUpdater = self
        navigationItem.searchController = search
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
        shell = Task { [weak self, workspace, projectID] in
            do {
                for try await snapshot in await workspace.shell() {
                    guard let self, !Task.isCancelled else { return }
                    all = snapshot.threads.filter { $0.projectId == projectID && $0.archivedAt == nil }
                    hasOlder = snapshot.hasOlderSettled
                    render()
                }
            } catch {
                self?.error = error.localizedDescription
                self?.render()
            }
        }
    }

    private var query: String { (search.searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    func updateSearchResults(for searchController: UISearchController) {
        lookup?.cancel()
        matches = []
        error = nil
        render()
        guard query.count >= 2 else { return }
        lookup = Task { [weak self, workspace, query] in
            do {
                let result = try await workspace.search(query)
                guard let self, !Task.isCancelled else { return }
                matches = result.filter { $0.projectId == self.projectID && $0.archivedAt == nil }
                render()
            } catch {
                guard !Task.isCancelled else { return }
                self?.error = error.localizedDescription
                self?.render()
            }
        }
    }

    private func render() {
        let text = query
        let local = text.isEmpty ? all : all.filter { $0.title.localizedStandardContains(text) }
        var ids = Set(local.map(\.id))
        visible = local + matches.filter { ids.insert($0.id).inserted }
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? 1 : visible.count + (hasOlder && query.isEmpty ? 1 : 0)
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 1 ? error : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "thread", for: path)
        var content = cell.defaultContentConfiguration()
        if path.section == 0 {
            content.text = String(localized: "Start a thread on the first run")
            cell.accessoryType = selected == nil ? .checkmark : .none
        } else if path.row < visible.count {
            let thread = visible[path.row]
            content.text = thread.title
            content.textProperties.numberOfLines = 2
            content.secondaryText = [thread.branch, thread.updatedAt?.formatted(date: .abbreviated, time: .shortened)].compactMap { $0 }.joined(separator: " · ")
            cell.accessoryType = thread.id == selected ? .checkmark : .none
        } else {
            content.text = loadingOlder ? String(localized: "Loading…") : String(localized: "Load older threads")
            content.textProperties.color = .systemBlue
            cell.accessoryType = .none
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        if path.section == 1, path.row == visible.count {
            guard !loadingOlder else { return }
            loadingOlder = true
            error = nil
            render()
            Task {
                do { try await workspace.loadOlderSettled() }
                catch { self.error = error.localizedDescription }
                loadingOlder = false
                render()
            }
            return
        }
        choose(path.section == 0 ? nil : visible[path.row])
        navigationController?.popViewController(animated: true)
    }
}
