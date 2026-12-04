import UIKit

final class ReviewListPicker: UITableViewController, UISearchBarDelegate {
    enum Field: String {
        case labels, authors, assignees

        var title: String {
            switch self {
            case .labels: String(localized: "Labels")
            case .authors: String(localized: "Author")
            case .assignees: String(localized: "Assignee")
            }
        }
    }

    private struct Choice {
        let value: String
        var subtitle: String?
    }

    var onPick: ((Set<String>) -> Void)?
    private let rpc: RPCClient
    private let projectID: String
    private let kind: ReviewKind
    private let field: Field
    private let scopes: [JSON]
    private var selected: Set<String>
    private let suggestions: [Choice]
    private var candidates: [Choice] = []
    private var hosted: [Choice] = []
    private var visible: [Choice] = []
    private var searchScopes: [JSON] = []
    private var task: Task<Void, Never>?
    private var loading = false
    private var failure: String?
    private let search = UISearchBar()

    init(rpc: RPCClient, projectID: String, kind: ReviewKind, field: Field, list: ReviewList, selected: Set<String>) {
        self.rpc = rpc
        self.projectID = projectID
        self.kind = kind
        self.field = field
        self.selected = selected
        scopes = list.issueScopes(for: field.rawValue)
        let viewer = field == .authors ? [Choice(value: "me", subtitle: String(localized: "You"))] : []
        suggestions = viewer + Self.choices(list.suggestions(field.rawValue), field: field)
        super.init(style: .plain)
        title = field.title
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "choice")
        search.searchBarStyle = .minimal
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.placeholder = field.title
        search.delegate = self
        search.sizeToFit()
        tableView.tableHeaderView = search
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        if field == .labels {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
                self?.finish()
            })
        }
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.fetch(initial: true) }, for: .valueChanged)
        fetch(initial: true)
    }

    private static func choices(_ rows: [JSON], field: Field) -> [Choice] {
        rows.compactMap { row in
            guard let value = row[field == .labels ? "name" : "login"].string else { return nil }
            return Choice(value: value, subtitle: row[field == .labels ? "description" : "name"].string)
        }
    }

    private var query: String { (search.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private var limit: Int { field == .assignees ? 320 : 200 }
    private func key(_ value: String) -> String { kind == .pullRequest ? value.lowercased() : value }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        if kind == .pullRequest || !searchScopes.isEmpty { fetch(initial: false) }
        else { render() }
    }

    private func fetch(initial: Bool) {
        task?.cancel()
        hosted = []
        failure = nil
        let query = initial && kind == .issue ? "" : reviewListText(self.query, limit: kind == .issue ? 320 : 100)
        let method = kind == .issue ? "issues.candidates" : "pullRequests.filterOptions"
        let requests: [JSON]
        if kind == .issue {
            requests = initial ? scopes : (query.isEmpty ? [] : searchScopes)
            if initial { searchScopes = [] }
        } else {
            requests = [["projectId": .string(projectID), "kind": .string(field.rawValue)]]
        }
        loading = !requests.isEmpty
        render()
        guard loading else { return }
        task = Task { [weak self, rpc, field, kind] in
            if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            var choices: [Choice] = []
            var searchable: [JSON] = []
            var errorText: String?
            for scope in requests {
                guard !Task.isCancelled else { return }
                var input = scope
                if !query.isEmpty { input["query"] = .string(query) }
                do {
                    let result = try await rpc.call(method, input)
                    choices += Self.choices(result[field.rawValue].array ?? [], field: field)
                    if field == .assignees && result["assigneeSearch"].bool == true { searchable.append(scope) }
                } catch { errorText = error.localizedDescription }
            }
            guard let self, !Task.isCancelled else { return }
            failure = errorText
            loading = false
            if initial && kind == .issue {
                candidates = choices
                searchScopes = searchable
                if !self.query.isEmpty && !searchable.isEmpty { fetch(initial: false); return }
            } else {
                hosted = choices
            }
            render()
        }
    }

    private func render() {
        let text = query
        var seen = Set<String>()
        let local = (candidates + suggestions).filter {
            text.isEmpty || $0.value.localizedStandardContains(text) || $0.subtitle?.localizedStandardContains(text) == true
        }
        var choices = selected.sorted().map { Choice(value: $0) } + local + hosted
        if !text.isEmpty && text.utf16.count <= limit {
            choices.append(Choice(value: text, subtitle: String(localized: "Use this value")))
        }
        visible = choices.filter { $0.value.utf16.count <= limit && seen.insert(key($0.value)).inserted }
        if !loading { refreshControl?.endRefreshing() }
        tableView.reloadData()
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        if loading { return String(localized: "Loading…") }
        if let failure { return String(localized: "\(failure) Pull to retry.") }
        if field == .labels && selected.count >= (kind == .issue ? 20 : 10) {
            return String(localized: "Remove a label to select another.")
        }
        return visible.isEmpty ? String(localized: "No results") : nil
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { visible.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let choice = visible[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "choice", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = choice.value
        config.secondaryText = choice.subtitle
        config.secondaryTextProperties.color = .secondaryLabel
        cell.contentConfiguration = config
        cell.backgroundColor = .black
        let checked = selected.contains { key($0) == key(choice.value) }
        cell.accessoryType = checked ? .checkmark : .none
        cell.accessibilityTraits = checked ? [.button, .selected] : [.button]
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: false)
        let value = visible[indexPath.row].value
        if let old = selected.first(where: { key($0) == key(value) }) {
            selected.remove(old)
        } else if field != .labels {
            selected = [value]
        } else if selected.count < (kind == .issue ? 20 : 10) {
            selected.insert(value)
        }
        if field == .labels { render() } else { finish() }
    }

    private func finish() {
        dismiss(animated: true) { [onPick, selected] in onPick?(selected) }
    }
}
