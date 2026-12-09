import UIKit

extension UIImage {
    static func workspaceIcon(_ name: String) -> UIImage? {
        name.hasPrefix("t3-") ? UIImage(named: name) : UIImage(systemName: name)
    }
}

enum WorkspaceAction: String, CaseIterable, Sendable {
    case newThread, newProject, search, find, messages, files, changes, terminal, browser, devices, agents, copyLink
    case pulls, issues, triage, workflows, schedules, usage, openLink, sharedItems, sidebar, machines, nextMachine, settings

    var label: (title: String, symbol: String) {
        switch self {
        case .newThread: (String(localized: "New thread"), "t3-square-pen")
        case .newProject: (String(localized: "Add project"), "folder.badge.plus")
        case .search: (String(localized: "Search threads"), "magnifyingglass")
        case .find: (String(localized: "Find in thread"), "text.magnifyingglass")
        case .messages: (String(localized: "Your messages"), "list.bullet")
        case .files: (String(localized: "Files"), "t3-files")
        case .changes: (String(localized: "Changes"), "t3-git-compare-arrows")
        case .terminal: (String(localized: "Terminal"), "t3-terminal")
        case .browser: (String(localized: "Browser"), "t3-globe")
        case .devices: (String(localized: "Devices"), "t3-smartphone")
        case .agents: (String(localized: "Agents"), "person.2")
        case .copyLink: (String(localized: "Copy thread link"), "link")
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
        var search: (@Sendable (String) async throws -> [ThreadSummary])?

        @MainActor static func workspace(_ workspace: WorkspaceController, name: String? = nil, thread: String? = nil) -> Self {
            let sidebar = workspace.sidebar
            let readable = workspace.environment.permissions.contains("orchestration:read")
            var shell = readable ? sidebar.displayedShell : ShellSnapshot()
            if !sidebar.hasTagSettings { shell.threads = [] }
            var source = Self(name: name, shell: shell, tags: sidebar.tagVisibility, canCreate: sidebar.canDraft,
                              current: thread, drafts: sidebar.drafts, scratchRoot: sidebar.scratchWorkspaceRoot)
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
                    title: label.title, detail: nil, symbol: label.symbol))
        }
        for machine in machines {
            let name = sources.first { $0.tags.environmentID == machine.id }?.name ?? machine.name
            let title = name == machine.address ? machine.name : name
            let detail = machine.isCloud || title == machine.address ? nil : machine.address
            add(Row(hostID: machine.id, target: .machine(machine.id), title: title,
                    detail: detail, symbol: "desktopcomputer"), extra: machine.id)
        }
        for source in sources {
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

    // Append each machine's hits as they arrive. A slow machine must not block a
    // working one or move a result the user has already selected.
    @concurrent func searchMessages(_ query: String, local: [Row],
                                    append: @MainActor @Sendable ([Row]) -> Void) async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.utf16.count >= 2, !trimmed.hasPrefix(">") else { return }
        await withTaskGroup(of: [Row].self) { group in
            for (id, host) in hosts {
                guard let search = host.search else { continue }
                group.addTask {
                    guard !Task.isCancelled, let hits = try? await search(trimmed), !Task.isCancelled else { return [] }
                    return messageRows(hits, hostID: id, query: trimmed, local: local)
                }
            }
            for await rows in group where !rows.isEmpty {
                guard !Task.isCancelled else { return }
                await append(rows)
            }
        }
    }
}

final class CommandPalette: UITableViewController {
    private let choosingDraft: Bool
    private let index: Task<PaletteIndex, Never>
    private let run: (PaletteIndex.Row, String) -> Void
    private let search = NavigationSearchField()
    private var rows: [PaletteIndex.Row] = []
    private var lookup: Task<Void, Never>?
    private var selection = 0
    private var resultsReady = false
    private var submitWhenReady = false

    convenience init(active: WorkspaceController, machines: [WorkspaceController], chat: ChatController?,
                     run: @escaping (PaletteIndex.Row, String) -> Void) {
        let all = [active] + machines.filter { $0.environment.id != active.environment.id }
        let environments = all.map(\.environment)
        let sources = all.map { workspace -> PaletteIndex.Source in
            .workspace(workspace, name: all.count > 1 ? MachineInbox.name(workspace.environment, among: environments) : nil,
                       thread: workspace === active ? chat?.threadID : nil)
        }
        self.init(actions: active.availableActions(for: chat).filter { $0 != .nextMachine },
                  machines: Array(environments.dropFirst()),
                  sources: sources, choosingDraft: false, run: run)
    }

    convenience init(data: WorkspaceData?, shell: ShellSnapshot, current: String?, actions: [WorkspaceAction],
                     machines: [SavedEnvironment], tags: SidebarTags, choosingDraft: Bool = false,
                     run: @escaping (PaletteIndex.Target) -> Void) {
        var source = PaletteIndex.Source(shell: shell, tags: tags, canCreate: actions.contains(.newThread), current: current)
        if let data { source.search = { try await data.search($0) } }
        self.init(actions: actions, machines: machines, sources: [source], choosingDraft: choosingDraft) { row, _ in run(row.target) }
    }

    private init(actions: [WorkspaceAction], machines: [SavedEnvironment], sources: [PaletteIndex.Source],
                 choosingDraft: Bool, run: @escaping (PaletteIndex.Row, String) -> Void) {
        self.choosingDraft = choosingDraft
        self.run = run
        index = Task.detached(priority: .userInitiated) {
            PaletteIndex(actions: actions, machines: machines, sources: sources, choosingDraft: choosingDraft)
        }
        super.init(style: .plain)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { lookup?.cancel(); index.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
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
        if let prompt = navigationItem.prompt { UIAccessibility.post(notification: .announcement, argument: prompt) }
    }

    func restore(_ query: String, error: Error) {
        search.text = query
        navigationItem.prompt = error.localizedDescription
    }

    @objc private func searchChanged() {
        navigationItem.prompt = nil
        searchFor(search.text ?? "")
    }

    private func searchFor(_ query: String) {
        lookup?.cancel()
        resultsReady = false
        submitWhenReady = false
        lookup = Task { [weak self, index] in
            let index = await index.value
            guard !Task.isCancelled else { return }
            let local = await Self.match(index, query)
            guard !Task.isCancelled else { return }
            self?.show(local, reset: true)
            do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
            await index.searchMessages(query, local: local) { [weak self] hits in
                guard !Task.isCancelled, let self else { return }
                self.show(self.rows + hits, reset: false)
            }
        }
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
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        } else if result.count > oldCount {
            tableView.insertRows(at: (oldCount..<result.count).map { IndexPath(row: $0, section: 0) }, with: .none)
        }
        contentUnavailableConfiguration = rows.isEmpty ? UIContentUnavailableConfiguration.search() : nil
        highlight()
        if submitWhenReady, !rows.isEmpty { choose(selection) }
    }

    private func highlight() {
        guard rows.indices.contains(selection) else { return }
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
        cell.backgroundColor = .black
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) { choose(path.row) }
    @objc private func submitSearch() {
        if resultsReady && !rows.isEmpty { choose(selection) }
        else { submitWhenReady = true }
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
        guard !rows.isEmpty else { return }
        selection = (selection + (command.input == UIKeyCommand.inputDownArrow ? 1 : -1) + rows.count) % rows.count
        highlight()
        tableView.scrollToRow(at: IndexPath(row: selection, section: 0), at: .none, animated: false)
    }
}
