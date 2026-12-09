import UIKit

final class ReviewViewController: UITableViewController, UISearchResultsUpdating {
    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private let projectID: String
    private(set) var kind: ReviewKind
    private var saved = ReviewSavedViews()
    private var storageKey: String {
        ReviewSavedViews.key(environmentID: environment.id, projectID: projectID, kind: kind)
    }
    private var list = ReviewList()
    private var loading = false
    private var retryPage = false
    private let bar = ReviewListBar()
    private var loadTask: Task<Void, Never>?
    private let search = UISearchController(searchResultsController: nil)
    private let filter = UIBarButtonItem(image: UIImage(systemName: "line.3.horizontal.decrease.circle"))
    private let more = UIButton(type: .system)
    private let create = UIBarButtonItem(image: UIImage(systemName: "plus"))

    init(rpc: RPCClient, environment: SavedEnvironment, projectID: String, showIssues: Bool = false) {
        self.rpc = rpc
        self.environment = environment
        self.projectID = projectID
        kind = showIssues ? .issue : .pullRequest
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { loadTask?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.tableHeaderView = bar
        saved = .load(storageKey)
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "item")
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        let picker = UISegmentedControl(items: [String(localized: "PRs"), String(localized: "Issues")])
        picker.accessibilityLabel = String(localized: "Pull requests and issues")
        picker.selectedSegmentIndex = kind == .pullRequest ? 0 : 1
        picker.addAction(UIAction { [weak self, weak picker] _ in
            guard let self else { return }
            kind = picker?.selectedSegmentIndex == 1 ? .issue : .pullRequest
            saved = .load(storageKey)
            bar.setContentOffset(.zero, animated: false)
            reload()
        }, for: .valueChanged)
        navigationItem.titleView = picker
        filter.accessibilityLabel = String(localized: "Filter")
        create.accessibilityLabel = String(localized: "New issue")
        search.obscuresBackgroundDuringPresentation = false
        search.hidesNavigationBarDuringPresentation = false
        search.searchBar.text = saved.current.query
        search.searchResultsUpdater = self
        search.searchBar.autocapitalizationType = .none
        search.searchBar.autocorrectionType = .no
        navigationItem.searchController = search
        navigationItem.hidesSearchBarWhenScrolling = false
        definesPresentationContext = true
        more.frame.size.height = 52
        more.addAction(UIAction { [weak self] _ in self?.reload(appending: true) }, for: .touchUpInside)
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.reload(refresh: true) }, for: .valueChanged)
        reload()
    }

    func updateSearchResults(for searchController: UISearchController) {
        let next = searchController.searchBar.text ?? ""
        guard saved.current.query != next else { return }
        saved.current.query = next
        changed(debounce: !next.isEmpty)
    }

    private func changed(debounce: Bool = false) {
        saved.persist(storageKey)
        reload(debounce: debounce)
    }

    private var presenter: UIViewController { search.isActive ? search : self }

    private func viewsMenu() -> UIMenu {
        var actions: [UIMenuElement] = saved.views.map { view in
            let selected = view.id == saved.selected?.id
            return UIAction(title: view.name, subtitle: selected && saved.modified ? String(localized: "Restore saved filters") : nil,
                            state: selected && !saved.modified ? .on : .off) { [weak self] _ in
                self?.saved.apply(view)
                self?.changed()
            }
        }
        var edits = [UIAction(title: String(localized: "Save current view…"), image: UIImage(systemName: "bookmark")) { [weak self] _ in
            self?.nameView(renaming: false)
        }]
        if let view = saved.selected {
            if saved.modified {
                edits.append(UIAction(title: String(localized: "Update saved view")) { [weak self] _ in
                    self?.saved.update()
                    self?.saveViews()
                })
            }
            edits.append(UIAction(title: String(localized: "Rename view…")) { [weak self] _ in self?.nameView(renaming: true) })
            edits.append(UIAction(title: String(localized: "Delete view"), attributes: .destructive) { [weak self] _ in
                guard let self else { return }
                let alert = UIAlertController(title: String(localized: "Delete “\(view.name)”?"), message: nil, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
                alert.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { [weak self] _ in
                    self?.saved.delete()
                    self?.saveViews()
                })
                presenter.present(alert, animated: true)
            })
        }
        actions.append(UIMenu(options: .displayInline, children: edits))
        let name = saved.selected.map { $0.name + (saved.modified ? " *" : "") }
        return UIMenu(title: String(localized: "Views"), subtitle: name, children: actions)
    }

    private func saveViews() {
        saved.persist(storageKey)
        updateFilters()
    }

    private func nameView(renaming: Bool) {
        let title = renaming ? String(localized: "Rename view") : String(localized: "Save current view")
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
        alert.addTextField { [self] field in
            field.placeholder = String(localized: "View name")
            if renaming { field.text = saved.selected?.name }
            else if saved.current.involvement == "reviewing" { field.text = String(localized: "PRs Requesting My Review") }
            else if saved.current.involvement == "assigned" { field.text = String(localized: "Issues Assigned to Me") }
        }
        let save = UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert] _ in
            guard let self, let name = alert?.textFields?.first?.text else { return }
            saved.save(name, renaming: renaming)
            saveViews()
        }
        guard let field = alert.textFields?.first else { return }
        save.isEnabled = saved.nameError(field.text ?? "", renaming: renaming) == nil
        field.addAction(UIAction { [weak self, weak alert, weak field] _ in
            let error = self?.saved.nameError(field?.text ?? "", renaming: renaming)
            alert?.message = error
            save.isEnabled = error == nil
        }, for: .editingChanged)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(save)
        alert.preferredAction = save
        presenter.present(alert, animated: true)
    }

    private func pick(_ field: ReviewListPicker.Field) {
        let selected: Set<String>
        switch field {
        case .labels: selected = saved.current.labels
        case .authors:
            let author = ReviewListQuery(saved.current.query, menu: saved.current).values[.author]
            selected = Set([author.map { ReviewListQuery.isViewer($0) ? "me" : $0 }].compactMap { $0 })
        case .assignees: selected = Set([saved.current.assignee].compactMap { $0 })
        }
        let picker = ReviewListPicker(rpc: rpc, projectID: projectID, kind: kind, field: field, list: list, selected: selected)
        picker.onPick = { [weak self] values in
            guard let self, values != selected else { return }
            switch field {
            case .labels: saved.current.labels = values
            case .authors: saved.current.set(.author, values.first)
            case .assignees: saved.current.assignee = values.first
            }
            changed()
        }
        presenter.present(UINavigationController(rootViewController: picker), animated: true)
    }

    private func choices(_ title: String, _ options: [(String, String)], selected: String,
                         select: @escaping (inout ReviewListFilters, String) -> Void) -> UIMenu {
        let actions = options.map { value, name in
            UIAction(title: name, state: value == selected ? .on : .off) { [weak self] _ in
                guard let self, value != selected else { return }
                select(&saved.current, value)
                changed()
            }
        }
        return UIMenu(title: title, subtitle: options.first { $0.0 == selected }?.1, options: .singleSelection, children: actions)
    }

    private func updateFilters() {
        let current = saved.current
        let issues = kind == .issue
        let parsed = issues ? nil : ReviewListQuery(current.query, menu: current)
        let states = [("open", String(localized: "Open items")), ("closed", String(localized: "Closed"))] +
            (issues ? [] : [("merged", String(localized: "Merged"))]) + [("all", String(localized: "All states"))]
        let involvement = [("all", String(localized: "Everyone")), ("authored", String(localized: "Opened by you"))] +
            (issues ? [("assigned", String(localized: "Assigned to you")), ("mentioned", String(localized: "Mentioning you"))] :
                [("reviewing", String(localized: "Your review"))])
        let sorts = [("updated", String(localized: "Recently updated")), ("created", String(localized: "Newest created"))] +
            (issues ? [] : [("oldest", String(localized: "Oldest updated"))])
        let views = viewsMenu()
        let state = choices(String(localized: "State"), states, selected: current.state) { $0.state = $1 }
        let people = choices(String(localized: "Involvement"), involvement, selected: current.involvement) { $0.involvement = $1 }
        let sort = choices(String(localized: "Sort"), sorts, selected: current.sort) { $0.sort = $1 }
        let selectedLabels = current.labels.isEmpty ? nil : current.labels.sorted().joined(separator: ", ")
        let labels = UIAction(title: String(localized: "Labels"), subtitle: selectedLabels) { [weak self] _ in
            self?.pick(.labels)
        }
        let person = UIAction(title: issues ? String(localized: "Assignee") : String(localized: "Author"),
                              subtitle: issues ? current.assignee : parsed?.values[.author]) { [weak self] _ in
            self?.pick(issues ? .assignees : .authors)
        }
        var menus: [UIMenuElement] = [views, state, people, labels, person, sort]
        if let parsed {
            let fields: [(ReviewListQualifier, String, [(String, String)])] = [
                (.draft, String(localized: "Drafts"), [
                    ("", String(localized: "All drafts")), ("only", String(localized: "Drafts only")),
                    ("hide", String(localized: "Hide drafts")),
                ]),
                (.review, String(localized: "Reviews"), [
                    ("", String(localized: "All reviews")), ("approved", String(localized: "Approved")),
                    ("changes-requested", String(localized: "Changes requested")),
                    ("review-required", String(localized: "Review required")), ("none", String(localized: "No reviews")),
                ]),
                (.checks, String(localized: "Checks"), [
                    ("", String(localized: "All checks")), ("passing", String(localized: "Passing")),
                    ("failing", String(localized: "Failing")),
                ]),
            ]
            for (field, title, values) in fields {
                menus.append(choices(title, values, selected: parsed.values[field] ?? "") {
                    $0.set(field, $1.isEmpty ? nil : $1)
                })
            }
        }
        bar.show(menus)
        let active = current.trimmed != ReviewListFilters()
        menus.append(UIAction(title: String(localized: "Clear search and filters"), attributes: active ? [] : .disabled) { [weak self] _ in
            self?.saved.current = .init()
            self?.changed()
        })
        filter.menu = UIMenu(children: menus)
        filter.image = UIImage(systemName: "line.3.horizontal.decrease.circle" + (active ? ".fill" : ""))
        search.searchBar.placeholder = issues ? String(localized: "Search issues") : String(localized: "Search pull requests")
        if (search.searchBar.text ?? "") != current.query { search.searchBar.text = current.query }
    }

    private func reload(appending: Bool = false, refresh: Bool = false, debounce: Bool = false) {
        loadTask?.cancel()
        if !appending && !refresh {
            list = ReviewList()
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
            updateFilters()
        }
        list.notice = nil
        retryPage = false
        render(loading: true)
        let page = appending ? list.next : nil
        let filters = saved.current
        let payload = filters.request(kind, projectID: projectID, next: page, refresh: refresh)
        loadTask = Task { [weak self, rpc, kind] in
            do {
                if debounce { try await Task.sleep(for: .milliseconds(250)) }
                if refresh && kind == .pullRequest {
                    _ = try await rpc.call("pullRequests.invalidate", [:])
                }
                let result = try await rpc.call(kind.rawValue + ".list", payload)
                guard let self, !Task.isCancelled else { return }
                list.receive(result, kind: kind, projectID: projectID, filters: filters, page: page)
                retryPage = appending && result["errors"].array?.isEmpty == false
                render(loading: false)
            } catch {
                guard let self, !Task.isCancelled else { return }
                list.notice = error.localizedDescription
                retryPage = appending
                render(loading: false)
            }
        }
    }

    private func render(loading: Bool) {
        self.loading = loading
        let destinations = environment.permissions.contains("source-control:write") ? list.issueScopes(for: "create") : []
        create.menu = UIMenu(title: String(localized: "New issue"), children: destinations.map { scope in
            UIAction(title: scope["scope"].string ?? "", subtitle: scope["host"].string) { [weak self] _ in
                self?.createIssue(in: scope)
            }
        })
        navigationItem.rightBarButtonItems = destinations.isEmpty ? [filter] : [filter, create]
        if !loading { refreshControl?.endRefreshing() }
        more.isEnabled = !loading
        let nextTitle = retryPage ? String(localized: "Try again") : String(localized: "Load more")
        more.setTitle(loading ? String(localized: "Loading…") : nextTitle, for: .normal)
        tableView.tableFooterView = list.next == nil ? nil : more
        tableView.reloadData()
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        list.items.isEmpty ? nil : list.notice
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { max(1, list.items.count) }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard !list.items.isEmpty else {
            // Keep filters reachable when a saved view is empty or a local search hides this page.
            let cell = UITableViewCell()
            cell.backgroundColor = .black
            cell.selectionStyle = .none
            var empty = loading ? UIContentUnavailableConfiguration.loading() : .empty()
            let title = list.notice == nil ? String(localized: "No results") : String(localized: "Couldn’t load results")
            empty.text = loading ? String(localized: "Loading…") : title
            empty.secondaryText = list.notice
            if list.notice != nil && list.next == nil {
                empty.button = .plain()
                empty.button.title = String(localized: "Try again")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.reload() }
            }
            cell.contentConfiguration = empty
            return cell
        }
        let item = list.items[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "item", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = item.title
        config.textProperties.numberOfLines = 3
        config.secondaryText = item.subtitle
        config.secondaryTextProperties.color = .secondaryLabel
        config.textToSecondaryTextVerticalPadding = 4
        config.directionalLayoutMargins.top = 12
        config.directionalLayoutMargins.bottom = 12
        let symbol = item.kind == .issue ? "circle.inset.filled" : "arrow.triangle.branch"
        config.image = UIImage(systemName: symbol)
        switch item.category {
        case "merged": config.imageProperties.tintColor = .systemPurple
        case "closed": config.imageProperties.tintColor = .secondaryLabel
        default: config.imageProperties.tintColor = item.isDraft ? .secondaryLabel : .systemGreen
        }
        cell.backgroundColor = .black
        cell.contentConfiguration = config
        cell.accessoryType = .disclosureIndicator
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if !list.items.isEmpty { open(list.items[indexPath.row]) }
    }

    private func open(_ item: ReviewItem) {
        let detail = ReviewDetailViewController(rpc: rpc, environment: environment, item: item)
        detail.onChange = { [weak self] in self?.reload(refresh: true) }
        navigationController?.pushViewController(detail, animated: true)
    }

    private func createIssue(in scope: JSON) {
        let destination = [scope["host"].string, scope["scope"].string].compactMap { $0 }.joined(separator: " · ")
        var created: ReviewItem?
        let editor = ReviewReplyViewController(title: String(localized: "New issue"), context: destination,
                                               action: String(localized: "Create"), subject: "", requiresBody: false) {
            [rpc] title, body in
            var input = scope
            input["title"] = .string(title)
            input["body"] = .string(body)
            input["labels"] = []
            input["assignees"] = []
            let result = try await rpc.call("issues.create", input)
            input["key"] = result["key"]
            input["displayKey"] = result["displayKey"]
            input["url"] = result["url"]
            created = ReviewItem(input, kind: .issue)
        }
        editor.onSaved = { [weak self] in
            self?.reload(refresh: true)
            if let created { self?.open(created) }
        }
        presenter.present(UINavigationController(rootViewController: editor), animated: true)
    }
}
