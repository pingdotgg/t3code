import UIKit

extension UIImage {
    static func workspaceIcon(_ name: String) -> UIImage? {
        name.hasPrefix("t3-") ? UIImage(named: name) : UIImage(systemName: name)
    }
}

enum WorkspaceAction: String, CaseIterable, Sendable {
    case newThread, newProject, search, find, messages, threadSettings, files, changes, terminal, browser, devices, output, agents, copyLink, moveWorkspace
    case pulls, issues, triage, workflows, schedules, usage, openLink, sharedItems, sidebar, machines, nextMachine, settings

    var label: (title: String, symbol: String) {
        switch self {
        case .newThread: (String(localized: "New thread"), "t3-square-pen")
        case .newProject: (String(localized: "Add project"), "folder.badge.plus")
        case .search: (String(localized: "Search threads"), "magnifyingglass")
        case .find: (String(localized: "Find in thread"), "text.magnifyingglass")
        case .messages: (String(localized: "Your messages"), "list.bullet")
        case .threadSettings: (String(localized: "Thread settings"), "slider.horizontal.3")
        case .files: (String(localized: "Files"), "t3-files")
        case .changes: (String(localized: "Changes"), "t3-git-compare-arrows")
        case .terminal: (String(localized: "Terminal"), "t3-terminal")
        case .browser: (String(localized: "Browser"), "t3-globe")
        case .devices: (String(localized: "Devices"), "t3-smartphone")
        case .output: (String(localized: "Output"), "text.alignleft")
        case .agents: (String(localized: "Agents"), "person.2")
        case .copyLink: (String(localized: "Copy thread link"), "link")
        case .moveWorkspace: (String(localized: "Move to project…"), "folder")
        case .pulls: (String(localized: "Pull requests"), "t3-git-pull-request")
        case .issues: (String(localized: "Issues"), "t3-circle-dot")
        case .triage: (String(localized: "Triage an issue"), "stethoscope")
        case .workflows: (String(localized: "Workflows"), "t3-workflow")
        case .schedules: (String(localized: "Scheduled tasks"), "calendar.badge.clock")
        case .usage: (String(localized: "Usage"), "chart.bar")
        case .openLink: (String(localized: "Open T3 Code link"), "link.badge.plus")
        case .sharedItems: (String(localized: "Shared items"), "tray")
        case .sidebar: (String(localized: "Toggle sidebar"), "sidebar.left")
        case .machines: (String(localized: "All machines"), "network")
        case .nextMachine: (String(localized: "Next machine"), "t3-monitor")
        case .settings: (String(localized: "Settings"), "t3-settings")
        }
    }

    var shortcut: (String, UIKeyModifierFlags)? {
        switch self {
        case .newThread: ("n", .command)
        case .search, .find: ("f", .command)
        case .messages: ("j", .command)
        case .files: ("f", [.command, .shift])
        case .terminal: ("t", [.command, .shift])
        case .changes: ("r", [.command, .shift])
        case .copyLink: ("c", [.command, .shift])
        case .sidebar: ("\\", .command)
        case .machines: ("m", [.command, .control])
        case .nextMachine: ("h", [.command, .shift])
        case .settings: (",", .command)
        default: nil
        }
    }
}

struct PaletteIndex: Sendable {
    enum Target: Equatable, Sendable {
        case action(WorkspaceAction), project(String), draft(String), thread(String), machine(String), message(ThreadSummary, String)
    }

    struct Source: Sendable {
        var name: String?
        let shell: ShellSnapshot
        let tags: SidebarTags
        let canCreate: Bool
        var current: String?
        var drafts: [SidebarDraft] = []
        var scratchRoot: String?
        var offline = false
        var search: (@Sendable (String) async throws -> [ThreadSummary])?

        @MainActor static func workspace(_ workspace: WorkspaceController, name: String? = nil, thread: String? = nil) -> Self {
            let sidebar = workspace.sidebar
            let readable = workspace.environment.permissions.contains("orchestration:read")
            var shell = readable ? sidebar.displayedShell : ShellSnapshot()
            if !sidebar.hasTagSettings { shell.threads = [] }
            var source = Self(name: name, shell: shell, tags: sidebar.tagVisibility, canCreate: sidebar.canDraft,
                              current: thread, drafts: sidebar.drafts, scratchRoot: sidebar.scratchWorkspaceRoot)
            source.offline = readable && !workspace.shellReady
            if readable && workspace.shellReady && sidebar.hasTagSettings {
                source.search = { [data = workspace.data] in try await data.search($0, environmentLabel: name) }
            }
            return source
        }
    }

    struct Row: Sendable {
        let hostID: String
        let target: Target
        let title: String
        let detail: String?
        let symbol: String

        func matches(_ other: Row) -> Bool {
            guard hostID == other.hostID else { return false }
            if case .message(let lhs, _) = target, case .message(let rhs, _) = other.target {
                return lhs.id == rhs.id && lhs.searchMessageID == rhs.searchMessageID
            }
            return target == other.target
        }
    }

    private struct Entry: Sendable {
        let row: Row
        let name: String
        let terms: String
        let secondary: Bool
        let date: Date
    }

    private struct Host: Sendable {
        let name: String?
        let projects: [String: String]
        let tags: SidebarTags
        let parents: [ThreadSummary]
        let search: (@Sendable (String) async throws -> [ThreadSummary])?

        func row(_ target: Target, _ title: String, _ detail: String?, _ symbol: String) -> Row {
            let subtitle = [name, detail].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            return Row(hostID: tags.environmentID, target: target, title: title, detail: subtitle, symbol: symbol)
        }
    }

    private var entries: [Entry] = []
    private let choosingDraft: Bool
    private var hosts: [String: Host] = [:]
    private var offline: [String] = []

    init(actions: [WorkspaceAction], machines: [SavedEnvironment], sources: [Source], choosingDraft: Bool = false) {
        self.choosingDraft = choosingDraft
        func add(_ row: Row, extra: String = "", secondary: Bool = false, date: Date = .distantFuture) {
            let name = Self.fold(row.title)
            entries.append(Entry(row: row, name: name, terms: name + " " + Self.fold((row.detail ?? "") + " " + extra),
                                 secondary: secondary, date: date))
        }
        for action in actions {
            let label = action.label
            add(Row(hostID: sources.first?.tags.environmentID ?? "", target: .action(action),
                    title: label.title, detail: action == .threadSettings ? String(localized: "Skills & MCP") : nil,
                    symbol: label.symbol))
        }
        for machine in machines {
            let name = sources.first { $0.tags.environmentID == machine.id }?.name ?? machine.name
            let title = name == machine.address ? machine.name : name
            let detail = machine.isCloud || title == machine.address ? nil : machine.address
            add(Row(hostID: machine.id, target: .machine(machine.id), title: title,
                    detail: detail, symbol: "desktopcomputer"), extra: machine.id)
        }
        for source in sources {
            if source.offline {
                offline.append([source.name, String(localized: "Offline")].compactMap { $0 }.joined(separator: " · "))
            }
            let shell = source.shell
            let tags = source.tags
            let projects = Dictionary(shell.projects.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
            let host = Host(name: source.name, projects: projects, tags: tags,
                            parents: tags.isFiltering ? shell.threads : [], search: source.search)
            hosts[tags.environmentID] = host
            if choosingDraft || source.canCreate {
                let offline = !choosingDraft && shell.isCached
                for project in shell.projects where project.allowsDraft(offline: offline, scratchRoot: source.scratchRoot) {
                    let label = String(localized: "New thread")
                    add(host.row(.project(project.id), project.title,
                                 choosingDraft ? label + " · " + project.workspaceRoot : label, "folder.badge.plus"),
                        extra: project.workspaceRoot)
                }
            }
            let hidden = tags.hiddenIDs(in: shell.threads, isCached: shell.isCached)
            var replies: [String: String] = [:]
            for (draft, route) in SidebarDraft.routes(source.drafts, shell: shell, tags: tags, hidden: hidden) {
                if case .reply(let thread) = route {
                    replies[thread.id] = draft.title
                } else if !choosingDraft {
                    let label = draft.label(destination: route.destination(scratchRoot: source.scratchRoot))
                    add(host.row(.draft(draft.id), label.title, label.detail, "square.and.pencil"))
                }
            }
            for thread in shell.threads {
                if Task.isCancelled { return }
                let reply = replies[thread.id]
                guard !hidden.contains(thread.id),
                      !shell.isCached || shell.cachedThreadIDs.contains(thread.id) || reply != nil else { continue }
                if choosingDraft && (thread.archivedAt != nil || thread.isProviderAgent) { continue }
                let date = choosingDraft ? thread.updatedAt?.formatted(date: .abbreviated, time: .shortened) : nil
                let detail = [projects[thread.projectId], thread.branch, date].compactMap { $0 }.joined(separator: " · ")
                var terms = [thread.id] + thread.sidebarTags.map { "#" + $0 }
                if let reply { terms += [String(localized: "Draft"), reply] }
                let symbol = reply != nil ? "pencil" : thread.isRunning ? "waveform" : "bubble.left"
                add(host.row(.thread(thread.id), thread.title, detail, symbol), extra: terms.joined(separator: " "),
                    secondary: thread.id == source.current, date: thread.updatedAt ?? .distantPast)
            }
        }
        entries.sort { $0.date > $1.date }
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: .current)
    }

    func results(_ query: String) -> [Row] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let actionsOnly = trimmed.hasPrefix(">")
        let search = ThreadSearchQuery(actionsOnly ? String(trimmed.dropFirst()) : trimmed)
        let text = Self.fold(search.findText)
        let words = search.terms.map(Self.fold)
        var ranked: [(Int, Row)] = []
        for entry in entries {
            if Task.isCancelled { return [] }
            let action: Bool
            if case .action = entry.row.target { action = true } else { action = false }
            if actionsOnly && !action { continue }
            if !choosingDraft, text.isEmpty, case .project = entry.row.target { continue }
            guard words.allSatisfy({ search.exact ? search.contains($0, in: entry.terms) : entry.terms.contains($0) }) else { continue }
            let rank: Int
            if text.isEmpty {
                rank = action && ranked.count < 4 ? 0 : (action ? 2 : 1)
            } else if entry.name == text { rank = 0 }
            else if entry.name.hasPrefix(text) { rank = 1 }
            else if entry.name.contains(text) { rank = 2 }
            else if words.allSatisfy({ entry.name.contains($0) }) { rank = 3 }
            else { rank = 4 }
            ranked.append((rank + (entry.secondary ? 5 : 0), entry.row))
        }
        var result: [Row] = []
        var threadCount = 0
        for (_, row) in ranked.sorted(by: { $0.0 < $1.0 }) {
            if case .thread = row.target {
                guard threadCount < 32 else { continue }
                threadCount += 1
            }
            result.append(row)
        }
        return result
    }

    func messageRows(_ messages: [ThreadSummary], hostID: String, query: String, local: [Row]) -> [Row] {
        guard let host = hosts[hostID] else { return [] }
        let hidden = host.tags.hiddenIDs(in: host.parents + messages, isCached: false)
        var seen = Set(local.compactMap { row -> String? in
            guard row.hostID == hostID, case .thread(let id) = row.target else { return nil }
            return id
        })
        var result: [Row] = []
        let findText = ThreadSearchQuery(query).findText
        for thread in messages.prefix(32) where !hidden.contains(thread.id) && seen.insert(thread.id).inserted {
            if choosingDraft && (thread.archivedAt != nil || thread.isProviderAgent) { continue }
            let snippet = thread.searchSnippet?.trimmingCharacters(in: CharacterSet(charactersIn: "# "))
            result.append(host.row(snippet == nil && thread.searchMessageID == nil ? .thread(thread.id) : .message(thread, findText),
                                   thread.title, snippet ?? thread.preview ?? host.projects[thread.projectId], "text.bubble"))
        }
        return result
    }

    private func searchesMessages(_ query: String) -> Bool {
        let trimmed = ThreadSearchQuery.trim(query)
        return trimmed.utf16.count >= 2 && !trimmed.hasPrefix(">")
    }

    func offlineStatus(_ query: String) -> String? {
        guard !offline.isEmpty, searchesMessages(query) else { return nil }
        return offline.joined(separator: "\n")
    }

    func searchHosts(_ query: String) -> Set<String> {
        guard searchesMessages(query) else { return [] }
        return Set(hosts.compactMap { $0.value.search == nil ? nil : $0.key })
    }

    // Deliver each machine's hits as they arrive. A failed lookup is not an empty result.
    @discardableResult
    @concurrent func searchMessages(_ query: String, local: [Row],
                                    on machines: Set<String>? = nil,
                                    append: @MainActor @Sendable ([Row]) -> Void) async -> Set<String> {
        let trimmed = ThreadSearchQuery.trim(query)
        return await withTaskGroup(of: (String, [Row]?).self) { group in
            for id in machines ?? searchHosts(trimmed) {
                guard let search = hosts[id]?.search else { continue }
                group.addTask {
                    guard !Task.isCancelled, let hits = try? await search(trimmed), !Task.isCancelled else { return (id, nil) }
                    return (id, messageRows(hits, hostID: id, query: trimmed, local: local))
                }
            }
            var failures = Set<String>()
            for await (id, rows) in group {
                guard !Task.isCancelled else { break }
                guard let rows else { failures.insert(id); continue }
                if !rows.isEmpty { await append(rows) }
            }
            return failures
        }
    }
}

final class CommandPalette: UITableViewController {
    // Ordinary shell deltas arrive while agents stream. Only changes to search
    // availability, visibility or the shell's search revision invalidate a source.
    private struct SourceState: Equatable {
        let owner: ObjectIdentifier
        let machineName: String?
        let readySocket: Int?
        let receivedShell: Bool
        let loadingPreviews: Bool
        let revision: Int?
        let hidden: Set<String>?
        let revealed: Bool

        @MainActor init(_ workspace: WorkspaceController) {
            owner = ObjectIdentifier(workspace)
            machineName = workspace.machineHeading?.name
            readySocket = workspace.shellReady ? workspace.socketID : nil
            receivedShell = workspace.receivedShell
            loadingPreviews = workspace.sidebar.loadingPreviews
            revision = workspace.snapshot.searchRevision
            hidden = workspace.sidebar.tagVisibility.hidden
            revealed = workspace.sidebar.tagVisibility.revealed
        }
    }

    private let choosingDraft: Bool
    private weak var active: WorkspaceController?
    private weak var chat: ChatController?
    private var states: [String: SourceState] = [:]
    private var index: Task<PaletteIndex, Never>
    private let run: (PaletteIndex.Row, String) -> Void
    private let search = NavigationSearchField()
    private var rows: [PaletteIndex.Row] = []
    private var hits: [PaletteIndex.Row] = []
    private var searched = Set<String>()
    private var lookup: Task<Void, Never>?
    private var selection = 0
    private var restoringSelection: PaletteIndex.Row?
    private var restoreError: Error?
    private var resultsReady = false
    private var submitWhenReady = false
    private var footerWidth: CGFloat = 0

    init(active: WorkspaceController, machines: [WorkspaceController], chat: ChatController?,
         run: @escaping (PaletteIndex.Row, String) -> Void) {
        self.active = active
        self.chat = chat
        choosingDraft = false
        self.run = run
        states = Dictionary(uniqueKeysWithValues: machines.map { ($0.environment.id, SourceState($0)) })
        index = Self.makeIndex(active, machines, chat)
        super.init(style: .plain)
    }

    private static func makeIndex(_ active: WorkspaceController, _ machines: [WorkspaceController],
                                  _ chat: ChatController?) -> Task<PaletteIndex, Never> {
        let all = [active] + machines.filter { $0.environment.id != active.environment.id }
        let environments = all.map(\.environment)
        let sources = all.map { workspace -> PaletteIndex.Source in
            .workspace(workspace, name: workspace.machineHeading?.name,
                       thread: workspace === active ? chat?.threadID : nil)
        }
        let actions = active.availableActions(for: chat).filter { $0 != .nextMachine }
        return Task.detached(priority: .userInitiated) {
            PaletteIndex(actions: actions, machines: Array(environments.dropFirst()), sources: sources)
        }
    }

    func refreshSources(_ machines: [WorkspaceController], changed: WorkspaceController? = nil) {
        guard let active, !isBeingDismissed, navigationController?.isBeingDismissed != true else { return }
        if let changed, states[changed.environment.id] == SourceState(changed) { return }
        guard machines.contains(active) else { cancel(); return }
        let next = Dictionary(uniqueKeysWithValues: machines.map { ($0.environment.id, SourceState($0)) })
        guard states != next else { return }
        // Adding a namesake can also change the machine labels used in search.
        searched = states.keys == next.keys ? searched.filter { states[$0] == next[$0] } : []
        hits.removeAll { !searched.contains($0.hostID) }
        states = next
        index.cancel()
        index = Self.makeIndex(active, machines, chat)
        if isViewLoaded { searchFor(search.text ?? "", refreshing: true) }
    }

    // The Share picker belongs to one machine and must never adopt another source.
    init(data: WorkspaceData?, shell: ShellSnapshot, current: String?, actions: [WorkspaceAction],
         machines: [SavedEnvironment], tags: SidebarTags, choosingDraft: Bool = false,
         run: @escaping (PaletteIndex.Target) -> Void) {
        var source = PaletteIndex.Source(shell: shell, tags: tags, canCreate: actions.contains(.newThread), current: current)
        if let data { source.search = { try await data.search($0) } }
        self.choosingDraft = choosingDraft
        self.run = { row, _ in run(row.target) }
        index = Task.detached(priority: .userInitiated) { [source] in
            PaletteIndex(actions: actions, machines: machines, sources: [source], choosingDraft: choosingDraft)
        }
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { lookup?.cancel(); index.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "result")
        search.placeholder = choosingDraft ? String(localized: "Choose a project or thread") : String(localized: "Commands, threads, projects")
        search.addTarget(self, action: #selector(searchChanged), for: .editingChanged)
        search.addTarget(self, action: #selector(submitSearch), for: .editingDidEndOnExit)
        title = choosingDraft ? search.placeholder : String(localized: "Command palette")
        navigationItem.titleView = search.header { [weak self] in self?.cancel() }
        searchFor(search.text ?? "")
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        search.becomeFirstResponder()
        if let restoreError {
            self.restoreError = nil
            reportFailure(restoreError)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if footerWidth != tableView.bounds.width, let button = tableView.tableFooterView as? UIButton {
            sizeFooter(button)
        }
    }

    func restore(_ query: String, error: Error) {
        search.text = query
        restoreError = error
    }

    @objc private func searchChanged() {
        searchFor(search.text ?? "")
    }

    private func searchFor(_ query: String, refreshing: Bool = false) {
        lookup?.cancel()
        if !refreshing {
            searched.removeAll()
            hits.removeAll()
            restoringSelection = nil
        } else if restoringSelection == nil, resultsReady, rows.indices.contains(selection) {
            restoringSelection = rows[selection]
        }
        resultsReady = false
        if !refreshing { submitWhenReady = false }
        lookup = Task { [weak self, index, searched, hits] in
            defer {
                if !Task.isCancelled {
                    self?.lookup = nil
                    if self?.restoringSelection != nil {
                        if let self, submitWhenReady {
                            let message = String(localized: "That result is no longer available. Choose another.")
                            reportFailure(RPCError(message))
                        }
                        self?.restoringSelection = nil
                        self?.highlight()
                    }
                    self?.submitWhenReady = false
                }
            }
            let index = await index.value
            guard !Task.isCancelled else { return }
            let local = await Self.match(index, query)
            guard !Task.isCancelled else { return }
            let pending = index.searchHosts(query).subtracting(searched)
            let offline = index.offlineStatus(query)
            self?.show(local + hits, reset: true)
            self?.searchStatus(pending: !pending.isEmpty, offline: offline)
            guard !pending.isEmpty, !Task.isCancelled else { return }
            if !refreshing {
                do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
            }
            let failed = await index.searchMessages(query, local: local, on: pending) { [weak self] matches in
                guard !Task.isCancelled, let self else { return }
                self.searched.formUnion(matches.map(\.hostID))
                self.hits += matches
                self.show(self.rows + matches, reset: false)
            }
            guard !Task.isCancelled, let self else { return }
            self.searched.formUnion(pending.subtracting(failed))
            searchStatus(pending: false, failed: !failed.isEmpty, offline: offline)
        }
    }

    private func searchStatus(pending: Bool, failed: Bool = false, offline: String?) {
        if !pending, !failed, rows.isEmpty || offline == nil {
            tableView.tableFooterView = nil
            var empty = UIContentUnavailableConfiguration.search()
            if let offline { empty.secondaryText = offline }
            contentUnavailableConfiguration = rows.isEmpty ? empty : nil
            return
        }
        contentUnavailableConfiguration = nil
        var config = UIButton.Configuration.plain()
        config.title = failed ? String(localized: "Message search failed. Tap to retry.")
            : pending ? String(localized: "Searching messages…") : offline
        if failed || pending { config.subtitle = offline }
        config.titleAlignment = .center
        config.titleLineBreakMode = .byWordWrapping
        config.baseForegroundColor = failed ? .tintColor : .secondaryLabel
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            searchFor(search.text ?? "", refreshing: true)
        })
        button.isUserInteractionEnabled = failed
        button.accessibilityTraits = failed ? .button : .staticText
        sizeFooter(button)
    }

    private func sizeFooter(_ button: UIButton) {
        footerWidth = tableView.bounds.width
        button.frame.size.height = max(44, button.sizeThatFits(tableView.bounds.size).height)
        tableView.tableFooterView = button
    }

    @concurrent private static func match(_ index: PaletteIndex, _ query: String) async -> [PaletteIndex.Row] {
        index.results(query)
    }

    private func show(_ result: [PaletteIndex.Row], reset: Bool) {
        resultsReady = true
        let oldCount = rows.count
        rows = result
        if reset {
            selection = 0
            tableView.reloadData()
            if restoringSelection == nil {
                tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
            }
        } else if result.count > oldCount {
            tableView.insertRows(at: (oldCount..<result.count).map { IndexPath(row: $0, section: 0) }, with: .none)
        }
        if let selected = restoringSelection, let index = rows.firstIndex(where: { $0.matches(selected) }) {
            selection = index
            restoringSelection = nil
        }
        highlight()
        if submitWhenReady, restoringSelection == nil, !rows.isEmpty { choose(selection) }
    }

    private func highlight() {
        guard restoringSelection == nil, rows.indices.contains(selection) else { return }
        tableView.selectRow(at: IndexPath(row: selection, section: 0), animated: false, scrollPosition: .none)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "result", for: path)
        let row = rows[path.row]
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.numberOfLines = 1
        content.secondaryText = row.detail
        if case .message(_, let query) = row.target, let detail = row.detail {
            let snippet = NSMutableAttributedString(string: detail)
            let range = (detail as NSString).range(of: query, options: [.caseInsensitive, .diacriticInsensitive])
            if range.location != NSNotFound { snippet.addAttribute(.foregroundColor, value: UIColor.label, range: range) }
            content.secondaryAttributedText = snippet
            content.secondaryTextProperties.numberOfLines = 2
        } else {
            content.secondaryTextProperties.numberOfLines = 1
        }
        if case .draft = row.target {
            content.textProperties.numberOfLines = 2
            content.secondaryTextProperties.numberOfLines = 2
        }
        content.secondaryTextProperties.color = .secondaryLabel
        content.image = UIImage.workspaceIcon(row.symbol)
        cell.contentConfiguration = content
        cell.backgroundColor = .appBackground
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) { choose(path.row) }
    @objc private func submitSearch() {
        if resultsReady, restoringSelection == nil, !rows.isEmpty { choose(selection) }
        else if lookup != nil { submitWhenReady = true }
    }

    private func choose(_ row: Int) {
        guard resultsReady, rows.indices.contains(row), !isBeingDismissed else { return }
        lookup?.cancel()
        submitWhenReady = false
        resultsReady = false
        let result = rows[row]
        let query = search.text ?? ""
        dismiss(animated: true) { [run] in run(result, query) }
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(cancel)),
         UIKeyCommand(input: "k", modifierFlags: .command, action: #selector(cancel)),
         UIKeyCommand(input: UIKeyCommand.inputDownArrow, modifierFlags: [], action: #selector(moveSelection(_:))),
         UIKeyCommand(input: UIKeyCommand.inputUpArrow, modifierFlags: [], action: #selector(moveSelection(_:)))].map {
            $0.wantsPriorityOverSystemBehavior = true
            return $0
        }
    }

    @objc private func cancel() {
        lookup?.cancel()
        dismiss(animated: true)
    }
    @objc private func moveSelection(_ command: UIKeyCommand) {
        guard resultsReady, !rows.isEmpty else { return }
        restoringSelection = nil
        selection = (selection + (command.input == UIKeyCommand.inputDownArrow ? 1 : -1) + rows.count) % rows.count
        highlight()
        tableView.scrollToRow(at: IndexPath(row: selection, section: 0), at: .none, animated: false)
    }
}
