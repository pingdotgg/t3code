import UIKit

struct ReviewSource: Sendable {
    let rpc: RPCClient
    let environment: SavedEnvironment
    var projectIDs: Set<String>?
    var projectID: String? { projectIDs?.count == 1 ? projectIDs?.first : nil }
    let name: String
    var projects: [String: Project] = [:]
    var id: String { environment.id }

    func label(for reference: JSON) -> String {
        [name, reference["projectId"].string.flatMap { projects[$0]?.title }].compactMap { $0 }.joined(separator: " · ")
    }

    static func matching(_ scope: ReviewScope?, in machines: [Self]) -> [Self] {
        switch scope {
        case nil: return machines
        case .machine(let id): return machines.filter { $0.id == id }
        case .project(let selection):
            // If the saved project disappeared, never fall back to an unfiltered request.
            guard machines.contains(where: { $0.id == selection.machine && $0.projects[selection.id] != nil }) else { return [] }
            let projects = Dictionary(uniqueKeysWithValues: machines.map { ($0.id, Array($0.projects.values)) })
            let matches = selection.projects(in: projects)
            return machines.compactMap { source in
                guard let id = matches[source.id], let rows = projects[source.id] else { return nil }
                var scoped = source
                scoped.projectIDs = SidebarFilter(projectID: id, projectMatch: selection.match).projectIDs(in: rows)
                return scoped
            }
        }
    }

    func scope(_ input: inout JSON, for kind: ReviewKind) {
        guard let projectIDs else { return }
        if let projectID {
            input["projectId"] = .string(projectID)
        } else if kind == .pullRequest {
            if projectIDs.count <= 100 { input["projectIds"] = .array(projectIDs.sorted().map(JSON.string)) }
        } else {
            let excluded = projects.keys.filter { !projectIDs.contains($0) }
            if !excluded.isEmpty, excluded.count <= 1_000 {
                input["excludeProjectIds"] = .array(excluded.sorted().map(JSON.string))
            }
        }
    }

    @concurrent func load(_ kind: ReviewKind, filters: ReviewListFilters, existing: ReviewList,
                          append: Bool, refresh: Bool) async -> ReviewList {
        var list = existing
        do {
            guard await rpc.connectedSocketID != nil else { throw URLError(.notConnectedToInternet) }
            var page = append ? list.next : nil
            if refresh && kind == .pullRequest { _ = try await rpc.call("pullRequests.invalidate", [:]) }
            // Rebuild an open list from the new first page. Old cursors can skip rows after a write.
            let pages = append || kind == .issue ? 1 : max(existing.pagesLoaded, 1)
            for _ in 0..<pages {
                var input = filters.request(kind, projectID: projectID, next: page, refresh: refresh)
                scope(&input, for: kind)
                let result = try await rpc.call(kind.rawValue + ".list", input)
                try Task.checkCancellation()
                list.receive(result, kind: kind, projectIDs: projectIDs, filters: filters, page: page)
                guard let next = list.next, list.notice == nil else { break }
                page = next
            }
        } catch {
            list = existing
            list.notice = error.localizedDescription
        }
        return list
    }
}

final class ReviewViewController: UITableViewController, UISearchResultsUpdating {
    var projects: ((String) -> [Project])?
    private var available: [ReviewSource]
    private let pairedMachines: Set<String>
    private let initialProject: MachineInbox.ProjectSelection?
    private var sources: [ReviewSource]
    private var displayedScope: ReviewScope?
    private(set) var kind: ReviewKind
    private var saved = ReviewSavedViews()
    private var storageKey: String {
        if scoped, let source = available.first, let projectID = source.projectID {
            return ReviewSavedViews.key(environmentID: source.id, projectID: projectID, kind: kind)
        }
        return ReviewSavedViews.inboxKey(kind: kind)
    }

    private var lists: [String: ReviewList] = [:]
    private var entries: [ReviewList.Entry] = []
    private var notice: String?
    private var hasMore: Bool { lists.values.contains { $0.next != nil } }
    private var scoped: Bool { available.count == 1 && available.first?.projectID != nil }
    private var loading = false
    private var retryPage = false
    private var pendingRows = false
    private let bar = ReviewListBar()
    private var loadTask: Task<Void, Never>?
    private var updates: [String: ReviewUpdates] = [:]
    private var changedMachines = Set<String>()
    private var visible = false
    private let search = UISearchController(searchResultsController: nil)
    private let filter = UIBarButtonItem(image: UIImage(systemName: "line.3.horizontal.decrease.circle"))
    private let more = UIButton(type: .system)
    private let create = UIBarButtonItem(image: UIImage(systemName: "plus"))

    convenience init(rpc: RPCClient, environment: SavedEnvironment, projectID: String, showIssues: Bool = false) {
        self.init(sources: [.init(rpc: rpc, environment: environment, projectIDs: [projectID], name: environment.name)],
                  showIssues: showIssues)
    }

    init(sources: [ReviewSource], project: MachineInbox.ProjectSelection? = nil, showIssues: Bool,
         paired: Set<String>? = nil) {
        available = sources
        pairedMachines = paired ?? Set(sources.map(\.id))
        initialProject = project
        self.sources = []
        kind = showIssues ? .issue : .pullRequest
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { loadTask?.cancel() }

    private func restoreViews() {
        saved = scoped ? .load(storageKey) :
            .inbox(kind: kind, machines: Set(available.map(\.id)), paired: pairedMachines)
        saved.enter(initialProject)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        observe()
        refreshChanges()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        visible = false
        for feed in updates.values { feed.stop() }
    }

    private func observe() {
        let active = kind == .pullRequest ? sources : []
        let ids = Set(active.map(\.id))
        updates = updates.filter { ids.contains($0.key) }
        changedMachines.formIntersection(ids)
        guard visible else { return }
        for source in active where source.environment.permissions.contains("orchestration:read") {
            let id = source.id
            let feed = updates[id] ?? ReviewUpdates()
            updates[id] = feed
            feed.start(source.rpc) { [weak self] event in
                guard let current = self?.sources.first(where: { $0.id == id }) else { return false }
                return event.matchesList(current.projectIDs)
            } refresh: { [weak self] in self?.changed(on: id) }
        }
    }

    private func changed(on id: String) {
        guard kind == .pullRequest, sources.contains(where: { $0.id == id }) else { return }
        changedMachines.insert(id)
        refreshChanges()
    }

    private func refreshChanges() {
        guard visible, !changedMachines.isEmpty, !loading, !tableView.isDragging, !tableView.isDecelerating else { return }
        reload(refresh: .afterWrite, machines: changedMachines)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.tableHeaderView = bar
        sizeFilterBar()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (page: ReviewViewController, _) in
            page.sizeFilterBar()
            page.tableView.reloadData()
        }
        restoreViews()
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "item")
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        let picker = UISegmentedControl(items: [String(localized: "PRs"), String(localized: "Issues")])
        picker.accessibilityLabel = String(localized: "Pull requests and issues")
        picker.selectedSegmentIndex = kind == .pullRequest ? 0 : 1
        picker.addAction(UIAction { [weak self, weak picker] _ in
            guard let self else { return }
            kind = picker?.selectedSegmentIndex == 1 ? .issue : .pullRequest
            restoreViews()
            bar.showFirstPage()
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
        // Switching placement while a detail is open moves the filters on Back.
        navigationItem.preferredSearchBarPlacement = .stacked
        if #available(iOS 26, *) {
            navigationItem.searchBarPlacementAllowsToolbarIntegration = false
            tableView.topEdgeEffect.style = .hard
        }
        definesPresentationContext = true
        more.frame.size.height = 52
        more.addAction(UIAction { [weak self] _ in self?.reload(appending: true) }, for: .touchUpInside)
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.reload(refresh: .manual) }, for: .valueChanged)
        reload()
    }

    private func sizeFilterBar() {
        let font = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traitCollection)
        let height = max(48, ceil(font.lineHeight) + 8)
        guard bar.frame.height != height else { return }
        bar.frame.size.height = height
        tableView.tableHeaderView = bar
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

    private func name(of scope: ReviewScope?) -> String {
        switch scope {
        case nil: return String(localized: "All machines")
        case .machine(let id):
            return available.first { $0.id == id }?.name ?? String(localized: "Machine unavailable")
        case .project(let project):
            guard let source = available.first(where: { $0.id == project.machine }),
                  let row = source.projects[project.id] else { return String(localized: "Project unavailable") }
            switch project.match {
            case nil: return row.title + " · " + source.name
            case .repository: return row.title + " · " + String(localized: "Same repository")
            case .repositoryPath: return row.title + " · " + String(localized: "Same repository path")
            }
        }
    }

    private func scopeMenu() -> UIMenu {
        UIMenu(title: String(localized: "Filter by machine"), subtitle: name(of: saved.current.scope), children: [
            UIDeferredMenuElement.uncached { [weak self] done in done(self?.scopeChoices() ?? []) }
        ])
    }

    private func scopeChoices() -> [UIMenuElement] {
        let current = saved.current.scope
        func choice(_ scope: ReviewScope?) -> UIAction {
            UIAction(title: name(of: scope), state: current == scope ? .on : .off) { [weak self] _ in
                guard let self, saved.current.scope != scope else { return }
                saved.current.scope = scope
                changed()
            }
        }
        let hosts = [choice(nil)] + available.map { choice(.machine($0.id)) }
        let projects = available.filter { !$0.projects.isEmpty }.map { source in
            let id = source.id
            let selected: String?
            if case .project(let project) = current, project.machine == id { selected = project.id }
            else { selected = nil }
            return SidebarProjects.filterAction(machine: source.name, projects: Array(source.projects.values),
                                                selectedID: selected) { [weak self] nav in
                self?.presenter.present(nav, animated: true)
            } pick: { [weak self] row in
                guard let self else { return }
                saved.current.scope = row.map { .project(.init(machine: id, id: $0.id)) } ?? .machine(id)
                changed()
            }
        }
        var actions: [UIMenuElement] = [UIMenu(options: .displayInline, children: hosts)]
        if !projects.isEmpty { actions.append(UIMenu(title: String(localized: "Filter by project"), children: projects)) }
        if case .project(let selected) = current,
           let row = available.first(where: { $0.id == selected.machine })?.projects[selected.id],
           case .repository = row.sidebarGroup(.repository).group {
            let matches: [SidebarFilter.ProjectMatch?] = [nil, .repository, .repositoryPath]
            actions.append(UIMenu(options: .displayInline, children: matches.map { match in
                choice(.project(.init(machine: selected.machine, id: selected.id, match: match)))
            }))
        }
        return actions
    }

    private func viewsMenu() -> UIMenu {
        let selection = saved.selected
        let modified = saved.modified
        var actions: [UIMenuElement] = saved.views.map { view in
            let selected = view.id == selection?.id
            let scope = scoped ? nil : name(of: view.filters.scope)
            return UIAction(title: view.name, subtitle: selected && modified ? String(localized: "Restore saved filters") : scope,
                            state: selected && !modified ? .on : .off) { [weak self] _ in
                self?.saved.apply(view)
                self?.changed()
            }
        }
        var edits = [UIAction(title: String(localized: "Save current view…"), image: UIImage(systemName: "bookmark")) { [weak self] _ in
            self?.nameView(renaming: false)
        }]
        if let view = selection {
            if modified {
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
        let name = selection.map { $0.name + (modified ? " *" : "") }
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
        let picker = ReviewListPicker(sources: sources, kind: kind, field: field, lists: lists, selected: selected)
        picker.onPick = { [weak self] values in
            guard let self, values != selected else { return }
            switch field {
            case .labels: saved.current.labels = values
            case .authors: saved.current.set(.author, values.first)
            case .assignees: saved.current.assignee = values.first
            }
            changed()
        }
        presenter.presentWorkspaceSheet(picker)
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
        if !scoped { menus.insert(scopeMenu(), at: 1) }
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

    private enum Refresh { case manual, afterWrite }

    private func reload(appending: Bool = false, refresh reason: Refresh? = nil, debounce: Bool = false,
                        machines: Set<String>? = nil) {
        let refresh = reason != nil
        // A PR write already invalidates the host and routed readers. Keep the rows while fetching the new list.
        let force = reason == .manual || (refresh && kind == .issue)
        loadTask?.cancel()
        if !appending && machines == nil && (refresh || sources.isEmpty || displayedScope != saved.current.scope) {
            if let projects {
                for i in available.indices {
                    let rows = projects(available[i].id)
                    available[i].projects = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
                }
            }
            displayedScope = saved.current.scope
            let next = ReviewSource.matching(displayedScope, in: available)
            if refresh {
                // A repository can gain or lose a project between pages.
                for source in sources where !next.contains(where: { $0.id == source.id && $0.projectIDs == source.projectIDs }) {
                    lists[source.id] = nil
                }
                entries = ReviewList.combined(lists, oldestFirst: saved.current.sort == "oldest")
                updateFilters()
            }
            sources = next
        }
        observe()
        if !appending && !refresh {
            lists.removeAll()
            entries.removeAll()
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
            updateFilters()
        }
        notice = nil
        pendingRows = false
        retryPage = false
        guard !sources.isEmpty else {
            notice = name(of: saved.current.scope)
            render(loading: false)
            return
        }
        let targets = sources.filter { source in
            if let machines { return machines.contains(source.id) }
            return !appending || lists[source.id]?.next != nil
        }
        guard !targets.isEmpty else { render(loading: false); return }
        if !appending {
            for source in targets {
                changedMachines.remove(source.id)
                updates[source.id]?.willRead()
            }
        }
        if machines == nil { render(loading: true) }
        else { loading = true; more.isEnabled = false }
        loadTask = Task { [weak self, lists, kind, filters = saved.current] in
            if debounce { try? await Task.sleep(for: .milliseconds(250)) }
            guard !Task.isCancelled else { return }
            await withTaskGroup(of: (String, ReviewList).self) { group in
                for source in targets {
                    group.addTask {
                        let list = await source.load(kind, filters: filters, existing: lists[source.id] ?? ReviewList(),
                                                     append: appending, refresh: force)
                        return (source.id, list)
                    }
                }
                var waiting = targets.count
                for await (id, list) in group {
                    guard !Task.isCancelled, let self else { return }
                    waiting -= 1
                    self.lists[id] = list
                    let errors = self.sources.compactMap { source -> String? in
                        guard let error = self.lists[source.id]?.notice else { return nil }
                        return self.scoped ? error : source.name + " · " + error
                    }
                    self.notice = errors.isEmpty ? nil : errors.joined(separator: "\n")
                    if appending && list.notice != nil { self.retryPage = true }
                    self.loading = waiting > 0
                    if self.tableView.isDragging || self.tableView.isDecelerating {
                        self.pendingRows = true
                    } else { self.applyRows() }
                    if waiting == 0 { self.refreshChanges() }
                }
            }
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate {
            if pendingRows { applyRows() }
            refreshChanges()
        }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if pendingRows { applyRows() }
        refreshChanges()
    }

    private func applyRows() {
        pendingRows = false
        let anchor = tableView.readingRow.flatMap { index, y -> (ReviewList.Entry, CGFloat)? in
            guard entries.indices.contains(index.row) else { return nil }
            return (entries[index.row], y)
        }
        entries = ReviewList.combined(lists, oldestFirst: saved.current.sort == "oldest")
        render(loading: loading)
        if let (old, y) = anchor, let row = entries.firstIndex(where: {
            $0.machine == old.machine && $0.item.reference == old.item.reference
        }) {
            tableView.restoreReadingRow(IndexPath(row: row, section: 0), at: y)
        }
    }

    private func render(loading: Bool) {
        self.loading = loading
        let destinations = sources.flatMap { source -> [UIAction] in
            guard source.environment.permissions.contains("source-control:write") else { return [] }
            return lists[source.id]?.issueScopes(for: "create").map { scope in
                UIAction(title: scope["scope"].string ?? "", subtitle: scoped ? scope["host"].string : source.label(for: scope)) { [weak self] _ in
                    self?.createIssue(in: scope, source: source)
                }
            } ?? []
        }
        create.menu = UIMenu(title: String(localized: "New issue"), children: destinations)
        navigationItem.rightBarButtonItems = destinations.isEmpty ? [filter] : [filter, create]
        if !loading { refreshControl?.endRefreshing() }
        more.isEnabled = !loading
        let nextTitle = retryPage ? String(localized: "Try again") : String(localized: "Load more")
        more.setTitle(loading ? String(localized: "Loading…") : nextTitle, for: .normal)
        tableView.tableFooterView = hasMore ? more : nil
        tableView.reloadData()
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        entries.isEmpty ? nil : notice
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { max(1, entries.count) }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        guard !entries.isEmpty else {
            // Keep filters reachable when a saved view is empty or a local search hides this page.
            let cell = UITableViewCell()
            cell.backgroundColor = .black
            cell.selectionStyle = .none
            var empty = loading ? UIContentUnavailableConfiguration.loading() : .empty()
            let title = notice == nil ? String(localized: "No results") : String(localized: "Couldn’t load results")
            empty.text = loading ? String(localized: "Loading…") : title
            empty.secondaryText = notice
            if notice != nil && !hasMore {
                empty.button = .plain()
                empty.button.title = String(localized: "Try again")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.reload() }
            }
            cell.contentConfiguration = empty
            return cell
        }
        let entry = entries[indexPath.row]
        let item = entry.item
        let cell = tableView.dequeueReusableCell(withIdentifier: "item", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = item.title
        config.textProperties.numberOfLines = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? 0 : 3
        let origin = scoped ? nil : sources.first { $0.id == entry.machine }?.label(for: item.reference)
        config.secondaryText = [origin, item.subtitle].compactMap { $0 }.joined(separator: " · ")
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
        guard entries.indices.contains(indexPath.row) else { return }
        let entry = entries[indexPath.row]
        if let source = sources.first(where: { $0.id == entry.machine }) { open(entry.item, source: source) }
    }

    private func open(_ item: ReviewItem, source: ReviewSource) {
        let detail = ReviewDetailViewController(rpc: source.rpc, environment: source.environment, item: item)
        if #available(iOS 26.0, *), !scoped { detail.navigationItem.subtitle = source.label(for: item.reference) }
        detail.onChange = { [weak self] in
            if item.kind == .pullRequest { self?.changed(on: source.id) }
            else { self?.reload(refresh: .afterWrite) }
        }
        navigationController?.pushViewController(detail, animated: true)
    }

    private func createIssue(in scope: JSON, source: ReviewSource) {
        let destination = [scoped ? nil : source.label(for: scope), scope["host"].string, scope["scope"].string].compactMap { $0 }.joined(separator: " · ")
        var created: ReviewItem?
        let editor = ReviewReplyViewController(title: String(localized: "New issue"), context: destination,
                                               action: String(localized: "Create"), subject: "", requiresBody: false) {
            [rpc = source.rpc] title, body in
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
            self?.reload(refresh: .afterWrite)
            if let created { self?.open(created, source: source) }
        }
        presenter.presentWorkspaceSheet(editor)
    }
}
