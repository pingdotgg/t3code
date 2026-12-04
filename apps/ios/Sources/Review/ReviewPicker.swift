import UIKit

enum ReviewField: String {
    case labels, assignees, reviewers

    var title: String {
        switch self {
        case .labels: String(localized: "Labels")
        case .assignees: String(localized: "Assignees")
        case .reviewers: String(localized: "Reviewers")
        }
    }

    func key(_ candidate: JSON) -> String {
        if self == .labels { return candidate["name"].string ?? "" }
        if self == .reviewers { return (candidate["kind"].string ?? "") + "/" + (candidate["id"].string ?? "") }
        return (candidate["login"].string ?? "").lowercased()
    }

    func isSelected(_ candidate: JSON, detail: JSON) -> Bool {
        if self == .reviewers { return candidate["isRequested"].bool == true }
        if let applied = candidate["isApplied"].bool { return applied }
        return detail[rawValue].array?.contains { key($0) == key(candidate) } == true
    }
}

final class ReviewPicker: UITableViewController, UISearchResultsUpdating {
    var onChange: (() -> Void)?
    private let rpc: RPCClient
    private let item: ReviewItem
    private let detail: JSON
    private let field: ReviewField
    private let search = UISearchController(searchResultsController: nil)
    private var task: Task<Void, Never>?
    private var loaded: [JSON] = []
    private var visible: [JSON] = []
    private var edits: [String: (candidate: JSON, selected: Bool)] = [:]
    private var remoteSearch = false
    private var saving = false

    init(rpc: RPCClient, item: ReviewItem, detail: JSON, field: ReviewField) {
        self.rpc = rpc
        self.item = item
        self.detail = detail
        self.field = field
        super.init(style: .plain)
        title = field.title
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "option")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.search.isActive = false
            self?.navigationController?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .save, primaryAction: UIAction { [weak self] _ in
            self?.save()
        })
        navigationItem.rightBarButtonItem?.isEnabled = false
        search.obscuresBackgroundDuringPresentation = false
        search.hidesNavigationBarDuringPresentation = false
        search.searchResultsUpdater = self
        navigationItem.searchController = search
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
        fetch(query: "")
    }

    private var query: String { (search.searchBar.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    func updateSearchResults(for searchController: UISearchController) {
        filter()
        if remoteSearch {
            task?.cancel()
            if !query.isEmpty { fetch(query: String(query.prefix(100))) }
        }
    }

    private func filter(extra: [JSON] = []) {
        let text = query
        var seen = Set<String>()
        visible = (loaded.filter { row in
            text.isEmpty || ["name", "login", "description"].contains { row[$0].string?.localizedCaseInsensitiveContains(text) == true }
        } + extra).filter { seen.insert(field.key($0)).inserted }
        var empty = UIContentUnavailableConfiguration.empty()
        empty.text = String(localized: "No results")
        contentUnavailableConfiguration = visible.isEmpty ? empty : nil
        tableView.reloadData()
    }

    private func fetch(query: String) {
        task?.cancel()
        if visible.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        task = Task { [weak self, rpc, item, field] in
            do {
                let isIssue = item.kind == .issue
                let method = isIssue ? "issues.candidates" :
                    (field == .labels ? "pullRequests.labelCandidates" : "pullRequests.reviewerCandidates")
                var input = item.reference
                if isIssue { input = .object((input.object ?? [:]).filter { $0.key != "key" }) }
                if !query.isEmpty {
                    try await Task.sleep(for: .milliseconds(250))
                    input["query"] = .string(query)
                }
                let response = try await rpc.call(method, input)
                guard let self, !Task.isCancelled else { return }
                let candidates = response[isIssue ? field.rawValue : "candidates"].array ?? []
                if query.isEmpty {
                    loaded = candidates
                    remoteSearch = (field == .assignees && response["assigneeSearch"].bool == true) ||
                        (field == .reviewers && detail["capabilities"]["reviewers"]["searchCandidates"].bool == true)
                    filter()
                    if remoteSearch && !self.query.isEmpty { fetch(query: String(self.query.prefix(100))) }
                } else {
                    filter(extra: candidates)
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                var empty = UIContentUnavailableConfiguration.empty()
                empty.text = error.localizedDescription
                empty.button.title = String(localized: "Try again")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.fetch(query: query) }
                contentUnavailableConfiguration = empty
            }
        }
    }

    private func save() {
        guard !saving, !edits.isEmpty else { return }
        search.isActive = false
        saving = true
        navigationController?.isModalInPresentation = true
        navigationItem.rightBarButtonItem?.isEnabled = false
        navigationItem.leftBarButtonItem?.isEnabled = false
        Task {
            do {
                if item.kind == .issue {
                    var fresh = item.reference
                    fresh["refresh"] = true
                    let latest = try await rpc.call("issues.detail", fresh)
                    var input = item.reference
                    input[field.rawValue] = ReviewAccess.updatedIssueValues(field: field.rawValue,
                        existing: latest[field.rawValue].array ?? [], edits: edits)
                    _ = try await rpc.call("issues.update", input)
                } else {
                    for selected in [false, true] {
                        var remaining = edits.values.filter { $0.selected == selected }.map(\.candidate)[...]
                        while !remaining.isEmpty {
                            let batch = remaining.prefix(25)
                            var input = item.reference
                            if field == .labels {
                                input["labels"] = .array(batch.map { $0["name"] })
                                input["applied"] = .bool(selected)
                                _ = try await rpc.call("pullRequests.setLabels", input)
                            } else {
                                input["reviewers"] = .array(batch.map { ["id": $0["id"], "kind": $0["kind"]] })
                                input["requested"] = .bool(selected)
                                _ = try await rpc.call("pullRequests.requestReviewers", input)
                            }
                            let keys = Set(batch.map(field.key))
                            for key in keys { edits[key] = nil }
                            for index in loaded.indices where keys.contains(field.key(loaded[index])) {
                                loaded[index][field == .labels ? "isApplied" : "isRequested"] = .bool(selected)
                            }
                            remaining.removeFirst(batch.count)
                        }
                    }
                }
                navigationController?.dismiss(animated: true, completion: onChange)
            } catch {
                saving = false
                navigationItem.rightBarButtonItem?.isEnabled = true
                navigationItem.leftBarButtonItem?.isEnabled = true
                navigationController?.isModalInPresentation = false
                onChange?()
                filter()
                let alert = UIAlertController(title: String(localized: "Couldn’t save"), message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                present(alert, animated: true)
            }
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { visible.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let row = visible[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "option", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = row[field == .labels ? "name" : "login"].string
        config.secondaryText = row[field == .labels ? "description" : "name"].string
        config.secondaryTextProperties.color = .secondaryLabel
        cell.contentConfiguration = config
        cell.backgroundColor = .black
        let selected = edits[field.key(row)]?.selected ?? field.isSelected(row, detail: detail)
        cell.accessoryType = selected ? .checkmark : .none
        cell.accessibilityTraits = selected ? [.button, .selected] : [.button]
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: false)
        guard !saving else { return }
        let candidate = visible[indexPath.row]
        let key = field.key(candidate)
        edits[key] = edits[key] == nil ? (candidate, !field.isSelected(candidate, detail: detail)) : nil
        navigationItem.rightBarButtonItem?.isEnabled = !edits.isEmpty
        tableView.reconfigureRows(at: [indexPath])
    }
}
