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
    private let sources: [ReviewSource]
    private typealias Request = (rpc: RPCClient, input: JSON)
    private let kind: ReviewKind
    private let field: Field
    private let scopes: [Request]
    private var selected: Set<String>
    private let suggestions: [Choice]
    private var candidates: [Choice] = []
    private var hosted: [Choice] = []
    private var visible: [Choice] = []
    private var searchScopes: [Request] = []
    private var task: Task<Void, Never>?
    private var loading = false
    private var failure: String?
    private let search = UISearchBar()

    init(sources: [ReviewSource], kind: ReviewKind, field: Field, lists: [String: ReviewList], selected: Set<String>) {
        self.sources = sources
        self.kind = kind
        self.field = field
        self.selected = selected
        scopes = sources.flatMap { source in
            (lists[source.id]?.issueScopes(for: field.rawValue) ?? []).map { (source.rpc, $0) }
        }
        let viewer = field == .authors ? [Choice(value: "me", subtitle: String(localized: "You"))] : []
        suggestions = viewer + Self.choices(lists.values.flatMap { $0.suggestions(field.rawValue) }, field: field)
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
        let requests: [Request]
        if kind == .issue {
            requests = initial ? scopes : (query.isEmpty ? [] : searchScopes)
            if initial { searchScopes = [] }
        } else {
            requests = sources.map { source in
                var input: JSON = ["kind": .string(field.rawValue)]
                if let projectID = source.projectID { input["projectId"] = .string(projectID) }
                return (source.rpc, input)
            }
        }
        loading = !requests.isEmpty
        render()
        guard loading else { return }
        task = Task { [weak self, field, kind] in
            if !query.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            var choices: [Choice] = []
            var searchable: [Request] = []
            var errorText: String?
            // Search independent machines concurrently. Limit requests for trackers with many scopes.
            let queryRequests = requests.enumerated()
            await withTaskGroup(of: (Int, JSON?, String?).self) { group in
                var iterator = queryRequests.makeIterator()
                func enqueue() {
                    guard !Task.isCancelled, let (index, request) = iterator.next() else { return }
                    group.addTask {
                        var input = request.input
                        if !query.isEmpty { input["query"] = .string(query) }
                        do {
                            guard await request.rpc.connectedSocketID != nil else { throw URLError(.notConnectedToInternet) }
                            return (index, try await request.rpc.call(method, input), nil)
                        } catch { return (index, nil, error.localizedDescription) }
                    }
                }
                for _ in 0..<min(requests.count, 4) { enqueue() }
                for await (index, result, error) in group {
                    guard !Task.isCancelled else { return }
                    enqueue()
                    guard let result else { errorText = error; continue }
                    choices += Self.choices(result[field.rawValue].array ?? [], field: field)
                    if field == .assignees && result["assigneeSearch"].bool == true { searchable.append(requests[index]) }
                }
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
